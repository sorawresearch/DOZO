"""Notifications of the signed-in account, and the watcher for transitions that have no single writer.

GET  /api/notifications[?filter=all|runs|compute|reviews&after=<id>|cursor=<page>&limit=<n>&dismissed=1]
                                       events this account may read, newest first, with counts, unread counts,
                                       the latest event ID and the account's preferences. Each item says whether
                                       its record still exists (`available`); dismissed=1 lists dismissed events.
POST /api/notifications/read           {"ids": [...]} or {"filter": "all" | "runs" | "compute" | "reviews"};
                                       {"ids": [...], "read": false} marks them unread again
POST /api/notifications/dismiss        {"ids": [...], "dismissed": true | false}
GET  /api/notifications/preferences    {"preferences", "revision"}
POST /api/notifications/preferences    {"preferences", "revision"}; 409 when another window saved first
Every POST needs a same-origin request and X-Workcell-Action: notifications.

An account reads the events of every workspace it holds a grant for. Platform events, about registered
machines, reach platform administrators, who manage the machines. Study runs, sweeps and review requests are
announced by their writers. This watcher announces training runs, whose writers are separate workers and whose
workspace is held by the resource catalog, and machines, whose silence is the absence of a report.
"""
import logging
from pathlib import Path
import re
import sqlite3
import threading
import time
from urllib.parse import parse_qs, urlsplit

from json_request import request_body
from dozo.core import notifications

ACTION = "notifications"
RECENT_S = 86400  # The watcher announces transitions of the last day; older ones are history.
_lock = threading.Lock()
_log = logging.getLogger(__name__)


def _scope(actor):
    return actor["user"], [w["id"] for w in actor.get("workspaces") or []], bool(actor.get("admin"))


def _store(server):
    """One store per gateway: opening it creates the schema, which a read should not repeat."""
    with _lock:
        if getattr(server, "notification_store", None) is None:
            server.notification_store = notifications.Notifications(server.launch_root)
        return server.notification_store


def serve(h, path, actor):
    ensure_watcher(h.server)
    try:
        store = _store(h.server)
        user, workspaces, admin = _scope(actor)
        if h.command in ("GET", "HEAD"):
            if path == "/api/notifications":
                query = parse_qs(urlsplit(h.path).query)
                number = lambda name: int(text) if re.fullmatch(r"[0-9]{1,12}", text := query.get(name, ["0"])[0]) else None
                after, limit = number("after"), number("limit")
                if after is None or limit is None:
                    raise ValueError("after and limit are whole numbers.")
                dismissed = query.get("dismissed", ["0"])[0]
                if dismissed not in ("0", "1"):
                    raise ValueError("dismissed is 0 or 1.")
                data = store.listing(user, workspaces, admin, query.get("filter", ["all"])[0],
                                     after if "after" in query else None, limit or None, query.get("cursor", [None])[0],
                                     dismissed == "1")
                names = {w["id"]: w["name"] for w in actor.get("workspaces") or []}
                for item in data["items"]:
                    item["workspace_name"] = names.get(item["workspace"]) if item["workspace"] else "Platform"
                    # The listing only holds events of workspaces this account reads, so this reveals nothing new.
                    item["available"] = _available(h.server, item["resource"])
                return h.json_reply(200, {**data, **store.preferences(user)})
            if path == "/api/notifications/preferences":
                return h.json_reply(200, store.preferences(user))
            return h.json_reply(404, {"error": "Unknown notification route."})
        if h.command != "POST":
            return h.json_reply(405, {"error": "Use GET or POST."})
        if h.headers.get("X-Workcell-Action") != ACTION:
            return h.json_reply(403, {"error": "Use the Notifications page to change notifications."})
        body = request_body(h, 65536)
        if path in ("/api/notifications/read", "/api/notifications/dismiss"):
            if path.endswith("/read"):
                if set(body) not in ({"ids"}, {"filter"}, {"ids", "read"}):
                    raise ValueError("Send the notification IDs or a filter.")
                marked = store.mark_read(user, workspaces, admin, ids=body.get("ids"), filter_=body.get("filter"),
                                         read=body.get("read", True))
            else:
                if set(body) != {"ids", "dismissed"}:
                    raise ValueError("Send the notification IDs and dismissed true or false.")
                marked = store.dismiss(user, workspaces, admin, body["ids"], body["dismissed"])
            return h.json_reply(200, {"marked": marked, **{k: v for k, v in store.listing(user, workspaces, admin, limit=1).items()
                                                            if k in ("unread", "counts", "latest")}})
        if path == "/api/notifications/preferences":
            if set(body) != {"preferences", "revision"}:
                raise ValueError("Send the preferences and the revision you edited.")
            return h.json_reply(200, store.save_preferences(user, body["preferences"], body["revision"]))
        return h.json_reply(404, {"error": "Unknown notification route."})
    except notifications.Conflict as error:
        return h.json_reply(409, {"error": str(error)})
    except (ValueError, TypeError) as error:
        return h.json_reply(400, {"error": str(error)})
    except (OSError, sqlite3.Error):
        return h.json_reply(503, {"error": "Notifications are unavailable."})


def _available(server, resource):
    """False only when the record a notification links to is known to be gone. Review requests link to the review
    list, which always exists; unknown types also keep their link."""
    root = Path(server.launch_root)
    kind, identity = resource.get("type"), resource.get("id")
    try:
        if kind == "study-run":
            from dozo.robot_learning.evaluation.study_runs import run_folder
            return (run_folder(root, identity) / "job.json").is_file()
        if kind == "study-sweep":
            from dozo.robot_learning.evaluation.study_runs import _sweep_path
            return _sweep_path(root, identity).is_file()
        if kind == "vla":
            return isinstance(identity, str) and "/" not in identity and (root / "var/dozo/vla/runs" / identity / "job.json").is_file()
        if kind == "training":
            from dozo.training.queue import TrainingQueue
            return TrainingQueue(root).get(identity) is not None
        if kind == "machine":
            from dozo.compute.registry import Registry
            reg = getattr(server, "compute_registry", None) or Registry(root)  # A plain read; no sampler starts.
            return any(m["id"] == identity for m in reg.machines())
    except KeyError:
        return False  # The ID cannot name a record.
    except Exception as exc:  # A store that cannot answer now is not evidence of deletion.
        _log.warning("Notification record check failed for %s (%s)", kind, type(exc).__name__)
    return True


# The watcher ---------------------------------------------------------------------------------------------

def _training(root, store, since, now):
    from resource_catalog import ResourceCatalog
    pending = {}
    since = max(since, now - RECENT_S)
    try:
        from dozo.training.queue import TrainingQueue
        for job in TrainingQueue(root).terminal_events(since):
            state, identity = job["state"], job["id"]
            detail = (f"{job['epochs']} epochs · checkpoint saved" if state == "completed"
                      else job["detail"] or "The job failed.")
            key = f"training:{identity}:{state}"
            if state == "failed" and job["attempt"] > 1:
                key += f":{job['attempt']}"
            pending[key] = ("training", identity, state, job["at"], job["recipe"] or "model", detail, "Training")
    except Exception as exc:
        _log.warning("Notification queue read failed (%s)", type(exc).__name__)
    folder = root / "var/dozo/vla/runs"
    if folder.is_dir():
        from dozo.training import vla_runs
        for run in folder.iterdir():
            try:
                if now - (run / "job.json").stat().st_mtime > RECENT_S:
                    continue
                item = vla_runs.read(run / "job.json")
                if item["state"] in vla_runs.ACTIVE:
                    item = vla_runs.record(run)  # A worker that died is read as interrupted.
                if not isinstance(item.get("id"), str):
                    raise ValueError("Missing run ID")
            except FileNotFoundError:
                continue
            except Exception as exc:
                _log.warning("Notification VLA record unreadable (%s)", type(exc).__name__)
                continue
            if item["state"] in ("completed", "failed", "interrupted"):
                benchmark = item.get("kind") == "benchmark"
                detail = (("Results saved" if benchmark else "Checkpoint saved") if item["state"] == "completed"
                          else item.get("error") or "The run did not finish.")
                at = item.get("updated_at")
                if isinstance(at, (int, float)) and at >= since:
                    pending[f"vla:{item['id']}:{item['state']}"] = (
                        "vla", item["id"], item["state"], at, item.get("label") or item["id"],
                        detail, "Benchmark" if benchmark else "Training")
    if not pending or not (unseen := store.unseen(pending)):
        return
    if any(key.startswith("training:") and ":failed:" in key for key in unseen):
        recorded = store.recorded_failures(since)
        unseen = {key for key in unseen if (pending[key][1], pending[key][3]) not in recorded}
    grants = ResourceCatalog(root).job_grants({pending[key][:2] for key in unseen})
    for key in sorted(unseen, key=lambda k: (pending[k][3], k)):
        kind, identity, state, at, label, detail, noun = pending[key]
        grant = grants.get((kind, identity))
        if grant and grant["archived"]:
            continue
        workspace = grant["workspace"] if grant else "legacy"
        done = state == "completed"
        store.add(key, "finished" if done else "failed", "success" if done else "danger",
                  f"{noun} {'finished' if done else state} · {label}", str(detail)[:300], workspace,
                  f"?view=runs&job={identity}#training", {"type": kind, "id": identity}, at)


def _machines(server, store, state, now):
    import compute_api
    # The registry opens when a machine first reports or Compute is opened; before that no machine answers.
    reg = getattr(server, "compute_registry", None)
    if reg is None:
        return
    config = reg.config
    if now - state["started"] < config["offline_after_s"]:
        return  # Registered machines report again within this time after the gateway starts.
    seen = state["machines"]
    rows = None
    for machine in reg.machines():
        sample = reg.latest(machine["id"])
        silent = compute_api._status(sample, config) == "offline"
        before = seen.get(machine["id"])
        if before is None or before == silent:
            seen[machine["id"]] = silent
            continue
        last = int(sample["time"] if sample else machine["last_seen"] or now)
        if silent:
            rows = compute_api.jobs(server.launch_root, config) if rows is None else rows
            held = [j for j in rows if j["machine"] == machine["id"] and j["state"] in ("running", "starting")]
            detail = (f"{len(held)} run{'s' if len(held) != 1 else ''} affected: {', '.join(j['title'] for j in held[:2])}. "
                      f"A run is marked lost after {config['job_silence_s']} s without a report." if held
                      else f"No report for {config['offline_after_s']} s. No run was placed on it.")
            store.add(f"machine:{machine['id']}:silent:{last}", "machine", "danger", f"{machine['name']} stopped answering", detail,
                      None, f"?machine={machine['id']}#compute", {"type": "machine", "id": machine["id"]})
        else:
            store.add(f"machine:{machine['id']}:back:{last}", "machine", "success", f"{machine['name']} is answering again",
                      "Reports resumed. It takes new work under its rules.", None, f"?machine={machine['id']}#compute",
                      {"type": "machine", "id": machine["id"]})
        seen[machine["id"]] = silent


def watch(server, state, now=None):
    """One pass: announce ended training runs and machines that went silent or came back."""
    now = time.time() if now is None else now
    root = Path(server.launch_root)
    try:
        store = _store(server)
    except (OSError, sqlite3.Error, ValueError) as exc:
        _log.warning("Notification store unavailable (%s)", type(exc).__name__)
        return
    for source, check in (("training", lambda: _training(root, store, store.since, now)),
                          ("machines", lambda: _machines(server, store, state, now))):
        try:
            check()
        except Exception as exc:  # Retry this source independently on the next pass.
            _log.warning("Notification check failed for %s (%s)", source, type(exc).__name__)


def ensure_watcher(server):
    """One watcher thread per listening research gateway."""
    with _lock:
        if getattr(server, "notification_watcher", None) is not None or getattr(server, "launch_root", None) is None:
            return

        if not hasattr(server, "start_poller"):
            server.notification_watcher = False
            return
        state = {"started": time.time(), "machines": {}}
        interval = notifications.settings()["watch_s"]
        server.notification_watcher = server.start_poller(
            "notification-watcher", lambda: watch(server, state), lambda: interval)
