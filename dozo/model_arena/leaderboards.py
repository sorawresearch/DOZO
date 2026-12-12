"""Model arena: published results with their sources, lab benchmark results, and source pulls.

The registry (configs/model_arena/registry.json) holds families, models, sources and published values.
Exact registry measurements carry versioned publisher evidence. New measurements and
source revisions wait for operator review. Decisions, pulls and versions are kept in var/dozo/arena/state.json on the Simulation
Computer. Lab results are read from completed benchmark runs in var/dozo/vla/runs.
"""
from contextlib import contextmanager
import fcntl
import hashlib
from http.client import HTTPException
import json
import os
import threading
import time
from tempfile import NamedTemporaryFile
from uuid import uuid4
from pathlib import Path

from . import robodojo
from .models import resource_profile

from dozo.core.paths import CONFIG_DIR
from .sources import configuration, fetch_bytes, parameter_evidence_url, read_source, verified_evidence

REGISTRY = CONFIG_DIR / "model_arena/registry.json"


def registry(path=REGISTRY):
    data = json.loads(Path(path).read_text())
    data["revision"] = hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()[:12]
    return data


def catalog_for_workspace(root):
    """Resolve the active official leaderboard entrants without loading experiment runs."""
    return robodojo.catalog(registry(), load_state(root))


def _state_path(root):
    return Path(root) / "var/dozo/arena/state.json"


@contextmanager
def _locked(root):
    directory = _state_path(root).parent
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / "state.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def _pull_lease(root):
    lock = (_state_path(root).parent / "pull.lock").open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock.close()
        return None
    return lock


def load_state(root):
    try:
        state = json.loads(_state_path(root).read_text())
    except FileNotFoundError:
        state = {}
    for key, empty in (("confirmed", {}), ("versions", {}), ("pending", []), ("log", []), ("history", []), ("params", {}), ("observed", {}), ("dismissed", {})):
        state.setdefault(key, empty)
    for change in state["pending"]:
        if "key" not in change and change["kind"] == "version":
            change["key"] = "version:" + change["source"]
        elif "key" not in change and change["kind"] == "value":
            change["key"] = "params:" + change["source"] + ":" + change["model"]
    pull = state.setdefault("pull", None)
    if pull and pull.get("state") in {"running", "stopping"}:
        lease = _pull_lease(root)
        if lease:
            lease.close()
            pull["state"] = "stopped"
            pull["note"] = "The source worker stopped before this pull finished. Refresh to retry."
            _clear_active_source(pull)
    return state


def save_state(root, state):
    path = _state_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf-8") as tmp:
        try:
            json.dump(state, tmp, ensure_ascii=False, allow_nan=False)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def value_key(source, model, benchmark, suite):
    return ":".join((source, model, benchmark, suite))


def _memory(model):
    """Memory to run and fine-tune. Stated figures keep their source; the rest are estimated from parameters:
    bf16 weights plus 20% to run, frozen bf16 weights plus 40% for LoRA, 16 bytes per parameter for full
    fine-tuning with Adam, and about 0.6 GB per billion parameters plus 1 GB at 4 bits."""
    stated = model.get("memory") or {}
    params = (model.get("params") or {}).get("value")
    est = {} if params is None else {
        "inference": params * 2 * 1.2, "lora": params * 2 * 1.4, "full": params * 16, "int4": params * 0.6 + 1}
    out = {}
    for mode in ("inference", "lora", "full", "int4"):
        if mode in stated:
            out[mode] = {**stated[mode], "kind": "stated"}
        elif mode in est:
            out[mode] = {"gb": round(est[mode], 1), "bound": "approx", "kind": "estimated", "source": None}
        else:
            out[mode] = None
    return out


def published_overview(root):
    state = load_state(root)
    reg = robodojo.catalog(registry(), state)
    published = []
    source_records = {s["id"]: s for s in reg["sources"]}
    for entry in reg["results"]:
        for suite, seed in entry["values"].items():
            key = value_key(entry["source"], entry["model"], entry["benchmark"], suite)
            confirmed = state["confirmed"].get(key)
            if (confirmed and source_records[entry["source"]]["kind"] == "robodojo"
                    and confirmed.get("evidence", {}).get("source_sha256") != entry["evidence"]["source_sha256"]):
                confirmed = None
            pending = next((p for p in state["pending"] if p.get("key") == key), None)
            value = confirmed["value"] if confirmed else seed
            evidence = {**entry.get("evidence", {}), **entry.get("counts", {}).get(suite, {}),
                        "checked_at": entry.get("snapshot_at")} if value == seed else {}
            if confirmed and confirmed.get("evidence"):
                evidence = confirmed["evidence"]
            observed = state["observed"].get(key, {})
            reviewed_revision = state["versions"].get(entry["source"], {}).get("version")
            matching_revision = observed.get("source_revision") in {evidence.get("source_revision"), reviewed_revision}
            # A re-render of an already pinned revision must not replace its registered
            # document merely because a table contains the same number.
            same_document = (observed.get("source_revision") != evidence.get("source_revision")
                             or observed.get("source_sha256") == evidence.get("source_sha256"))
            if observed.get("value") == value and matching_revision and same_document and _counts(observed) == _counts(evidence):
                evidence = observed
            valid = verified_evidence(source_records[entry["source"]], evidence)
            reviewed = bool(confirmed and valid)
            protocol = entry.get("protocol", "reference")
            deviation = entry.get("deviation")
            protocol_note = entry.get("protocol_note")
            registered = entry.get("evidence") or {}
            if valid and protocol == "reference" and (
                evidence["source_sha256"] != registered.get("source_sha256")
                or evidence["source_revision"] != registered.get("source_revision")
                or evidence.get("episodes") != entry.get("counts", {}).get(suite, {}).get("episodes")
            ):
                # Reviewing a score attests that number. Its task set and trial design
                # must still be matched to the benchmark in the protocol registry.
                protocol = "deviation"
                deviation = "The revised source or trial count needs a reference-protocol review."
                protocol_note = None
            published.append({
                "key": key, "model": entry["model"], "benchmark": entry["benchmark"], "suite": suite,
                **evidence, "value": value, "source": entry["source"],
                "verification": "operator" if reviewed else "publisher_snapshot" if valid else None,
                "protocol_note": protocol_note,
                "protocol": protocol, "deviation": deviation, "third_party": bool(entry.get("third_party")),
                "status": "changed" if pending else "confirmed" if reviewed else "unconfirmed",
                "confirmed_by": confirmed and confirmed.get("by"), "confirmed_at": confirmed and confirmed.get("at")})

    sources = []
    score_sources = {spec["source"] for spec in configuration()["tables"]}
    for src in reg["sources"]:
        seen = (state["pull"] or {}).get("sources", {}).get(src["id"], {})
        version = state["versions"].get(src["id"], {})
        unconfirmed = sum(1 for p in published if p["source"] == src["id"] and p["status"] == "unconfirmed")
        current_state = seen.get("state") or ("unconfirmed" if unconfirmed else "current" if version else "waiting")
        note = seen.get("note")
        if current_state == "changed" and not any(p["source"] == src["id"] for p in state["pending"]):
            current_state, note = "current", "Review complete"
        sources.append({**src, "extracts_scores": src["kind"] == "robodojo" or src["id"] in score_sources, "version": version.get("version"), "checked_at": version.get("at"),
                        "state": current_state,
                        "note": note, "took": seen.get("took"), "unconfirmed": unconfirmed})
    computers = {key: {**item, "gb": item["capacity_gib"] * (2**30 / 10**9)} for key, item in reg["computers"].items()}
    capacities = {key: item["gb"] for key, item in computers.items()}
    models = []
    for m in reg["models"]:
        accepted = state["params"].get(m["id"])
        if accepted:
            m = {**m, "params": {**m["params"], "value": accepted["value"], "kind": "stated", "source": accepted["source"],
                                 "source_revision": accepted.get("source_revision"), "evidence_url": accepted.get("evidence_url")}}
        models.append({**m, "memory": _memory(m), "resource_profile": resource_profile(m), "hardware_capacity_gb": capacities})
    return {"revision": reg["revision"], "computers": computers, "protocols": reg["protocols"], "families": reg["families"],
            "models": models, "sources": sources, "published": published,
            "breakdowns": {e["benchmark"] + ":" + e["model"]: e["breakdown"] for e in reg["results"] if e.get("breakdown")},
            "pending": state["pending"], "pull": state["pull"], "log": state["log"][-50:][::-1], "history": state["history"][-12:]}


def overview(root, operator=False, *, include=None):
    from . import lab
    data = published_overview(root)
    return dict(data, operator=operator, **lab.overview(root, data["models"], include))


def start_pull(root, by, fetch=fetch_bytes, background=True, sources=None):
    """Read every registered source, or only the listed source ids. A partial pull keeps the
    last readings of the sources it skips, so the board still shows all of them."""
    reg = registry()
    known = [s["id"] for s in reg["sources"]]
    if sources is not None and (not isinstance(sources, list) or not sources
                                or any(not isinstance(i, str) or i not in known for i in sources)):
        raise ValueError("Choose one or more registered sources to pull.")
    with _locked(root):
        state = load_state(root)
        lease = _pull_lease(root)
        if lease is None:
            raise RuntimeError("A source pull is already running or stopping.")
        previous = (state["pull"] or {}).get("sources", {}) if sources else {}
        pull = {"id": "pull-" + uuid4().hex, "started_at": time.time(), "by": by, "state": "running",
                "sources": {i: {"state": "waiting"} if sources is None or i in sources else previous.get(i, {"state": "waiting"})
                            for i in known}}
        if sources:
            pull["only"] = [i for i in known if i in sources]
        try:
            state["pull"] = pull
            save_state(root, state)
        except BaseException:
            lease.close()
            raise
    def work():
        with lease:
            _run_pull(root, reg, pull["id"], fetch, pull.get("only"))
    if background:
        threading.Thread(target=work, daemon=True, name="arena-source-pull").start()
    else:
        work()
    return pull


def stop_pull(root, *, expected_id=None):
    with _locked(root):
        state = load_state(root)
        if expected_id is not None and (state["pull"] or {}).get("id") != expected_id:
            raise RuntimeError("The selected source refresh has changed. Reload before stopping it.")
        if state["pull"] and state["pull"].get("state") == "running":
            state["pull"]["state"] = "stopping"
            save_state(root, state)
        return state["pull"]


def _counts(data):
    return {k: data[k] for k in ("successes", "episodes") if k in data}


def _proposal(state, src, key, change):
    prior = next((p for p in state["pending"] if p.get("key") == key), None)
    fingerprint = hashlib.sha256(json.dumps(change, sort_keys=True).encode()).hexdigest() if change else None
    if prior and prior.get("fingerprint") == fingerprint:
        return True
    if prior:
        state["pending"].remove(prior)
    if not change or state["dismissed"].get(key) == fingerprint:
        return False
    state["pending"].append({**change, "key": key, "source": src, "id": uuid4().hex,
                             "found_at": time.time(), "fingerprint": fingerprint})
    return True


def _observe(state, reg, src, found, now):
    sid = src["id"]
    version = found["version"]
    if src["kind"] == "robodojo":
        # Ranks are relative to every other current entrant. Publish all tracks in
        # the same state transaction after the entire source has passed validation.
        board = found["board"]
        state.setdefault("official_boards", {})[sid] = {**board, "checked_at": now}
        state["versions"][sid] = {"version": version, "at": now}
        counts = board["tracks"]
        return {"state": "current", "version": version,
                "note": f"Ranked entries refreshed: {len(counts['sim'])} simulation, {len(counts['real'])} physical, {len(counts['agent'])} agent"}
    entries = {(e["model"], e["benchmark"]): e for e in reg["results"] if e["source"] == sid}
    expected = {(m, b, suite) for (m, b), entry in entries.items() for suite in entry["values"]}
    cells = [(r["model"], r["benchmark"], r["suite"]) for r in found["scores"]]
    if set(cells) != expected or len(cells) != len(expected):
        raise ValueError("Mapped cells are missing, duplicated or unregistered")
    seed_revision = next((e["evidence"]["source_revision"] for e in entries.values() if e.get("evidence")), version)
    known = state["versions"].setdefault(sid, {"version": seed_revision})
    known["at"] = now
    version_change = None
    # Older installations retained shortened Git hashes. Expand a matching revision in place.
    legacy = known["version"]
    if version.startswith(legacy) and legacy.startswith(("rev ", "commit ", "sha256 ")):
        known["version"] = version
    if version != known["version"] and version != known.get("dismissed"):
        version_change = {"kind": "version", "label": "Source version", "was": known["version"], "now": version}
    _proposal(state, sid, "version:" + sid, version_change)
    for m in reg["models"]:
        stated = m.get("params") or {}
        if stated.get("source") != sid:
            continue
        model = m["id"]
        prior = state["params"].get(model, stated).get("value")
        latest = found["values"].get("params")
        change = None if latest is None or prior == latest else {"kind": "value", "model": model, "label": m["name"] + " · parameters (B)",
                   "was": prior, "now": latest, "source_revision": version, "evidence_url": parameter_evidence_url(src, version)}
        _proposal(state, sid, "params:" + sid + ":" + model, change)
    for result in found["scores"]:
        model, bench, suite = result["model"], result["benchmark"], result["suite"]
        entry = entries[(model, bench)]
        key = value_key(sid, model, bench, suite)
        reviewed = state["confirmed"].get(key, {})
        was = reviewed.get("value", entry["values"][suite])
        counts = _counts(reviewed.get("evidence", entry.get("counts", {}).get(suite, {})))
        # Papers can state counts in prose separately from tables. Keep those documented
        # counts only for the exact published revision that established them.
        if not _counts(result) and version == entry.get("evidence", {}).get("source_revision"):
            result = {**entry.get("counts", {}).get(suite, {}), **result}
        changed = was != result["value"] or counts != _counts(result)
        evidence = {k: v for k, v in result.items() if k not in {"model", "benchmark", "suite", "value"}}
        change = None if not changed else {**evidence, "kind": "score", "model": model, "benchmark": bench,
                 "suite": suite, "label": f"{model} · {bench} / {suite}", "was": was, "now": result["value"],
                 "previous_counts": counts}
        state["observed"][key] = {**evidence, "checked_at": now, "value": result["value"]}
        _proposal(state, sid, key, change)
    count = sum(p["source"] == sid for p in state["pending"])
    note = f"{len(found['scores'])} benchmark values read" if found["scores"] else "Metadata checked"
    return {"state": "changed" if count else "current", "version": version,
            "note": note + (f" · {count} awaiting review" if count else "")}


def _archive_source(root, digest, body):
    directory = _state_path(root).parent / "snapshots"
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / digest
    if target.is_file() and target.read_bytes() == body:
        return
    with NamedTemporaryFile("wb", dir=directory, delete=False) as tmp:
        try:
            tmp.write(body)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, target)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def _clear_active_source(pull):
    for sid, reading in pull.get("sources", {}).items():
        if reading["state"] == "reading":
            pull["sources"][sid] = {"state": "waiting", "note": "Stopped before this source finished."}


def _run_pull(root, reg, pull_id, fetch, only=None):
    for src in reg["sources"]:
        if only is not None and src["id"] not in only:
            continue
        with _locked(root):
            state = load_state(root)
            pull = state["pull"]
            if not pull or pull["id"] != pull_id or pull["state"] != "running":
                break
            pull["sources"][src["id"]] = {"state": "reading"}
            save_state(root, state)
        began = time.monotonic()
        try:
            found, error = read_source(src, fetch, archive=lambda digest, body: _archive_source(root, digest, body)), None
        except (OSError, HTTPException, ValueError, KeyError, TypeError) as exc:
            found, error = None, str(exc)[:220] or "Unreadable publisher document"
        with _locked(root):
            state = load_state(root)
            pull = state["pull"]
            if not pull or pull["id"] != pull_id or pull["state"] != "running":
                break
            if found is None:
                reading = {"state": "unreachable", "note": error}
            else:
                try:
                    reading = _observe(state, reg, src, found, time.time())
                except (KeyError, ValueError, TypeError) as exc:
                    # Discard the complete in-memory transaction if the registry and table diverge.
                    state = load_state(root)
                    pull = state["pull"]
                    reading = {"state": "unreachable", "note": f"Registry and publisher table differ: {exc}"[:220]}
            pull["sources"][src["id"]] = {**reading, "took": round(time.monotonic() - began, 2)}
            save_state(root, state)
    with _locked(root):
        state = load_state(root)
        pull = state["pull"]
        if pull and pull["id"] == pull_id:
            pull["state"] = "stopped" if pull["state"] == "stopping" else "done"
            if pull["state"] == "stopped":
                _clear_active_source(pull)
            pull["finished_at"] = time.time()
            counts = {}
            for reading in pull["sources"].values():
                counts[reading["state"]] = counts.get(reading["state"], 0) + 1
            state["history"].append({"at": pull["finished_at"], "id": pull_id, "state": pull["state"], "counts": counts})
            state["history"] = state["history"][-52:]
            save_state(root, state)


def review(root, decisions, by, *, operator=False, include=None):
    """Apply operator decisions: confirm seed values of a source, accept or keep pending changes."""
    if not isinstance(decisions, list) or not decisions:
        raise ValueError("Send at least one decision.")
    with _locked(root):
        state = load_state(root)
        reg = robodojo.catalog(registry(), state)
        now = time.time()
        for d in decisions:
            if not isinstance(d, dict) or not isinstance(d.get("accept"), bool) or not isinstance(d.get("id"), str):
                raise ValueError("Each decision needs an id and accept: true or false.")
            if d["id"].startswith("seed:"):
                source = d["id"][5:]
                source_record = next((s for s in reg["sources"] if s["id"] == source), None)
                if not source_record:
                    raise KeyError(source)
                if not any(e["source"] == source for e in reg["results"]):
                    raise ValueError("This source has no benchmark values to confirm.")
                count = 0
                for entry in reg["results"]:
                    if entry["source"] != source:
                        continue
                    if not verified_evidence(source_record, entry.get("evidence")):
                        raise ValueError("This benchmark needs a verified, versioned source before confirmation.")
                    for suite, value in entry["values"].items():
                        key = value_key(source, entry["model"], entry["benchmark"], suite)
                        previous = state["confirmed"].get(key)
                        outdated_board = source_record["kind"] == "robodojo" and previous and previous.get("evidence", {}).get("source_sha256") != entry["evidence"]["source_sha256"]
                        if d["accept"] and (not previous or outdated_board):
                            state["confirmed"][key] = {"value": value, "by": by, "at": now,
                                "evidence": {**entry.get("evidence", {}), **entry.get("counts", {}).get(suite, {}),
                                             "checked_at": entry.get("snapshot_at")}}
                            count += 1
                if count:
                    state["log"].append({"at": now, "source": source, "what": f"{count} published values confirmed", "decision": "Accepted", "by": by})
                continue
            change = next((p for p in state["pending"] if p["id"] == d["id"]), None)
            if change is None:
                raise KeyError(d["id"])
            state["pending"].remove(change)
            if change["kind"] == "version":
                if d["accept"]:
                    state["versions"][change["source"]] = {"version": change["now"], "at": now}
                else:
                    state["versions"][change["source"]]["dismissed"] = change["now"]
            elif change["kind"] == "score" and d["accept"]:
                evidence = {k:change[k] for k in ("evidence_url", "source_revision", "source_sha256", "locator", "reported_model", "successes", "episodes") if k in change}
                source_record = next(s for s in reg["sources"] if s["id"] == change["source"])
                if not verified_evidence(source_record, evidence):
                    raise ValueError("This benchmark needs a verified, versioned source before confirmation.")
                state["confirmed"][change["key"]] = {"value": change["now"], "source": change["source"],
                    "by": by, "at": now, "evidence": {**evidence, "checked_at": change["found_at"]}}
            elif change["kind"] == "value" and d["accept"]:
                source_record = next(s for s in reg["sources"] if s["id"] == change["source"])
                # Upgrade pending proposals saved by versions that linked to the moving model card.
                change["evidence_url"] = parameter_evidence_url(source_record, change.get("source_revision"))
                state["params"][change["model"]] = {"value": change["now"], "source": change["source"], "by": by, "at": now,
                    "source_revision": change.get("source_revision"), "evidence_url": change.get("evidence_url")}
            if not d["accept"] and change.get("fingerprint"):
                state["dismissed"][change["key"]] = change["fingerprint"]
            details = {"was": change["was"], "now": change["now"]}
            if change["kind"] == "score":
                details.update(previous_counts=change["previous_counts"], counts=_counts(change))
            state["log"].append({**details, "at": now, "source_revision": change.get("source_revision"),
                                 "source_sha256": change.get("source_sha256"), "key": change.get("key"),
                                 "evidence_url": change.get("evidence_url"), "source": change["source"], "what": f"{change['label']}: {change['was']} → {change['now']}",
                                 "decision": "Accepted" if d["accept"] else "Kept", "by": by})
        state["log"] = state["log"][-500:]
        save_state(root, state)
    return overview(root, operator=operator, include=include)
