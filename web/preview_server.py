"""Serve preview files and optional fixed simulation presets on the lab 3090."""
from contextlib import ExitStack
import argparse
import fcntl
import gzip
import json
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from functools import partial
from http.server import BaseHTTPRequestHandler, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from workbench_http import (PRIVATE_REVALIDATE, PUBLIC_GUIDE, VENDOR_MODEL, WorkbenchHTTPServer,
                            is_document_navigation, send_http_error, wants_error_page)
import access_gateway
from workbench_project import load_project

load_project()

from dozo.core.service_logging import configure, http_log, request_id

# Only fixed route families enter the service journal. Never copy user-supplied path segments.
ROUTES = frozenset((
    "admin", "auth", "compute", "data", "hardware", "home", "hub", "integrations", "notifications",
    "ra", "research", "rsi", "runs", "scenes", "sim", "studies", "training", "workcell", "workspaces",
))


def request_route(path):
    path = path.partition("?")[0]
    if path in ("/api/sim/telemetry", "/api/studies/catalog", "/api/compute/state"):
        return path
    parts = path.split("/", 3)
    if len(parts) > 2 and parts[1] == "api":
        return "/api/" + (parts[2] if parts[2] in ROUTES else "other")
    return "/" + parts[1] if len(parts) > 1 and parts[1] in ("workbench", "docs") else "/"

HARDWARE_PACKAGE_MEDIA = re.compile(r"/api/hardware/library/(?:packages/[a-f0-9]{64}/files/.+|sources/[a-z0-9][a-z0-9-]{0,63}/image)\Z")
SCENE_PREVIEW_MEDIA = re.compile(r"/api/scenes/(?:asset-(?:material|mesh|thumbnail)|(?:scene-[0-9a-f]{64}/)?assets/[a-z][a-z0-9_-]{0,63}/thumbnail)\Z")

def json_encoding(header, size):
    weights = {}
    for offer in header.lower().split(","):
        coding, *params = offer.strip().split(";")
        quality = 1.0
        for param in params:
            name, sep, value = param.strip().partition("=")
            if name == "q" and sep:
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        weights[coding.strip()] = quality if 0 <= quality <= 1 else 0
    gzip_weight = weights.get("gzip", weights.get("*", 0))
    identity_weight = weights.get("identity", 0 if weights.get("*") == 0 else 1)
    if gzip_weight and (not identity_weight or size >= 4096 and gzip_weight >= weights.get("identity", 0)):
        return "gzip"
    return "identity" if identity_weight else None


def publish_submission(logs, run):
    """Keep each accepted run's chosen task even if its child never starts."""
    from dozo.core.records import write_json
    for path in (logs / (run['id'] + '.json'), logs / 'web-simulation.json'):
        write_json(path, run)


def arena_view_access(handler):
    scope = getattr(handler, "resource_scope", None)
    return {"operator": access_gateway.research_can_edit(handler),
            "include": partial(scope.visible, "vla") if scope else None}


class RequestTrace:
    """Share request correlation and safe diagnostics with the sealed release entry."""

    def log_error(self, fmt, *args):
        # BaseHTTPRequestHandler catches socket timeouts internally.
        if any(isinstance(arg, TimeoutError) for arg in args):
            self.response_outcome = "timeout"
        else:
            http_log.warning("HTTP protocol error")

    def end_headers(self):
        if identity := request_id.get():
            self.send_header("X-Request-ID", identity)
        self.response_started = True
        super().end_headers()

    def parse_request(self):
        parsed = super().parse_request()
        if parsed:
            self.dispatch_started = time.monotonic()
        return parsed

    def log_request(self, code="-", size="-"):
        self.response_status = int(code)
        self.response_ready = time.monotonic()

    def handle_one_request(self):
        token = request_id.set(uuid.uuid4().hex)
        started = time.monotonic()
        self.response_status = None
        self.dispatch_started = self.response_ready = None
        self.response_outcome = "complete"
        self.response_started = False
        self.workbench_error_document = False
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError):
            self.response_outcome = "disconnected"
            self.close_connection = True
        except Exception:
            self.response_outcome = "failed"
            http_log.exception("Request failed")
            self.close_connection = True
            if not self.response_started and getattr(self, "headers", None) is not None:
                self._headers_buffer = []
                self.cache_header_set = False
                self.send_error(500)
        finally:
            try:
                if self.response_status is not None or self.response_outcome != "complete":
                    method = getattr(self, "command", None)
                    finished = time.monotonic()
                    # Browsers may preconnect seconds before sending the request headers.
                    dispatched = self.dispatch_started or started
                    http_log.info("HTTP request", extra={
                        "method": method if method in ("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS") else "other",
                        "route": request_route(getattr(self, "path", "")), "status": self.response_status,
                        "wait_ms": round((dispatched - started) * 1000, 3),
                        "handler_ms": round(((self.response_ready or finished) - dispatched) * 1000, 3),
                        "duration_ms": round((finished - dispatched) * 1000, 3), "outcome": self.response_outcome,
                    })
            finally:
                request_id.reset(token)


class Handler(RequestTrace, SimpleHTTPRequestHandler):
    def send_error(self, code, message=None, explain=None):
        self.close_connection = True
        send_http_error(self, code)

    def do_GET(self):
        if not access_gateway.allow(self):
            return
        url = urlsplit(self.path).path
        if self.server.launch_root is not None:
            if url == "/api/scenes" or url.startswith("/api/scenes/"):
                from scene_api import serve_scenes
                return serve_scenes(self, url)
            if url.startswith(("/api/research/", "/api/data/", "/api/training/")):
                from research_api import serve_research
                return serve_research(self, url)
            if url.startswith("/api/studies/"):
                from study_api import serve_studies
                return serve_studies(self, url)
            if url.startswith("/api/rsi/"):
                from rsi_api import serve_rsi
                return serve_rsi(self, url)
            if url == "/api/arena":
                return self.arena_overview()
            if url.startswith("/api/ra/"):
                from ra_api import serve as serve_assistant
                return serve_assistant(self, url)
            if url.startswith("/api/arena/imports/"):
                from arena_exchange import READ, browser
                if READ.fullmatch(url):
                    return browser(self,url)
                from arena_api import SNAPSHOT, download
                if match := SNAPSHOT.fullmatch(url):
                    return download(self, match)
                return self.json_reply(404, {"error": "Unknown leaderboard resource."})
            if url == "/api/sim/telemetry":
                if not hasattr(self.server, "telemetry"):
                    return self.json_reply(503, {"error": "Telemetry recorder unavailable."})
                return self.server.telemetry.serve(self)
            if url == "/api/runs/insights":
                from workbench_runs import current_job, library
                from workbench_insights import run_insights
                root = self.server.launch_root
                try:
                    rows = library(root, current_job(root), operator=False)
                    if hasattr(self, "actor"):
                        from workspace_scope import visible_rows
                        rows = visible_rows(self, "run", rows)
                    return self.json_reply(200, run_insights(root, rows))
                except OSError:
                    return self.json_reply(503, {"error": "Run archive unavailable"})
            stream = re.fullmatch(r"/api/runs/(web-(mujoco|isaac-grasp)-[a-f0-9]{12})/events", url)
            if stream:
                return self.grasp_events(stream[2], run_id=stream[1])
            from workbench_http import serve_build
            from workbench_runs import serve_run
            if serve_build(self, url, self.server.launch_root / "workbench") or serve_run(self, url):
                return
        if self.path in ('/api/mujoco/events', '/api/isaac-grasp/events') and self.server.launch_root is not None:
            return self.grasp_events(self.path.split('/')[2])
        if self.path == '/api/sim/catalog' and self.server.launch_root is not None:
            from simulation_catalog import get_catalog
            return self.json_reply(200, get_catalog())
        if self.path == '/api/launch':
            if self.server.launch_root is None:
                return self.send_error(404)
            return self.json_reply(200, self.launch_status())
        if url not in access_gateway.LEGACY_PREVIEW_PATHS:
            self.send_error(404)
            return
        if self.command == "HEAD":
            return super().do_HEAD()
        return super().do_GET()

    def do_HEAD(self):
        # Capability checks and resource metadata must match a GET for the same URL.
        return self.do_GET()

    def grasp_events(self, preset, run_id=None):
        root = Path(self.directory)
        event = root / f'{preset}-event.json'
        legacy = root / f'{preset}-status.json'
        self.connection.settimeout(8)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('X-Accel-Buffering', 'no')
        self.end_headers()
        if self.command == 'HEAD':
            return
        last = None
        heartbeat = 0
        checked = time.monotonic()
        try:
            while True:
                if hasattr(self, "actor") and time.monotonic() - checked >= 2:
                    current = access_gateway.principal(self)
                    if not current or self.actor.get("workspace") != current.get("workspace"):
                        return
                    if current["admin"] != self.actor["admin"]:
                        return
                    if run_id and not self.resource_scope.allowed("run", run_id):
                        return
                    if run_id is None and not current["admin"]:
                        return
                    checked = time.monotonic()
                path = event if event.exists() else legacy
                try:
                    stamp = path.stat().st_mtime_ns
                except FileNotFoundError:
                    stamp = None
                now = time.monotonic()
                if (path, stamp) != last:
                    if stamp is None:
                        payload = b'null'
                    else:
                        with path.open('rb') as src:
                            stamp = os.fstat(src.fileno()).st_mtime_ns
                            # Old status files contain pretty-printed JSON.
                            payload = src.read().replace(b'\n', b' ')
                    # The publisher reuses a file across runs. A new run may belong to another workspace.
                    if stamp is not None and (run_id or getattr(self, "resource_scope", None)):
                        try:
                            row = json.loads(payload)
                        except (ValueError, UnicodeDecodeError):
                            row = None
                        source = row.get("run") if isinstance(row, dict) else None
                        if (not isinstance(source, str) or (run_id is not None and source != run_id)
                                or (run_id is None and not self.resource_scope.allowed("run", source))):
                            payload = b'null'
                    self.wfile.write(b'data: ' + payload + b'\n\n')
                    self.wfile.flush()
                    last = (path, stamp)
                    heartbeat = now
                elif now - heartbeat >= 2:
                    self.wfile.write(b'event: heartbeat\ndata: {}\n\n')
                    self.wfile.flush()
                    heartbeat = now
                time.sleep(0.025)
        except (ConnectionError, TimeoutError) as exc:
            self.response_outcome = "timeout" if isinstance(exc, TimeoutError) else "disconnected"
            self.close_connection = True

    def json_reply(self, status, data, *, etag=None):
        if status >= 400 and wants_error_page(self):
            return send_http_error(self, status)
        if hasattr(self, "actor") and not self.path.startswith(("/api/auth/", "/api/admin/", "/api/access/")):
            from workspace_scope import response
            data = response(self, status, data)
        payload = None
        tag = etag
        path = urlsplit(self.path).path
        cacheable = path.startswith(("/api/arena", "/api/data/", "/api/scenes", "/api/training/",
                                     "/api/runs", "/api/sim/catalog", "/api/research/", "/api/admin/directory",
                                     "/api/access/resources", "/api/access/audit", "/api/hub/imports",
                                     "/api/integrations/adapters", "/api/studies/", "/api/rsi/")) or path in ("/api/ra/sessions", "/api/hardware/library")
        if tag is None and status == 200 and self.command in ("GET", "HEAD") and cacheable:
            import hashlib
            payload = json.dumps(data).encode()
            tag = '"' + hashlib.sha256(payload).hexdigest() + '"'
        if path == "/api/sim/telemetry":
            payload = json.dumps(data, allow_nan=False, separators=(",", ":")).encode()
        negotiates = (path in ("/api/arena", "/api/studies/catalog", "/api/sim/telemetry")
                      and status == 200 and self.command in ("GET", "HEAD"))
        encoding = None
        if negotiates:
            if payload is None:
                payload = json.dumps(data).encode()
            encoding = json_encoding(self.headers.get("Accept-Encoding", ""), len(payload))
            if not encoding:
                self.send_response(406)
                self.send_header("Vary", "Accept-Encoding")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
        if negotiates and tag:
            # Both encodings represent the same authorized document. Weak validation avoids
            # compressing a body on conditional reads and permits byte differences between encoders.
            tag = "W/" + tag if not tag.startswith("W/") else tag
        validators = self.headers.get("If-None-Match", "")
        matches = validators == tag
        if negotiates and tag:
            matches = any(v.strip().removeprefix("W/") in ("*", tag.removeprefix("W/"))
                          for v in validators.split(","))
        if tag and matches:
            self.send_response(304)
            if negotiates:
                self.send_header("Vary", "Accept-Encoding")
            self.send_header("ETag", tag)
            self.end_headers()
            return
        if payload is None:
            payload = json.dumps(data).encode()
        compressed = encoding == "gzip"
        if compressed:
            payload = gzip.compress(payload, compresslevel=4, mtime=0)
        self.send_response(status)
        if negotiates:
            self.send_header("Vary", "Accept-Encoding")
        if compressed:
            self.send_header("Content-Encoding", "gzip")
        if tag:
            self.send_header('ETag', tag)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                # Domain handlers must not retry a response after its headers are sent.
                self.response_outcome = "disconnected"
                self.close_connection = True

    def gpu_status(self, refresh=False):
        server = self.server
        with server.gpu_mutex:
            if not refresh and time.monotonic() < server.gpu_expires:
                return server.gpu_state
            from dozo.training.numerical_cuda import device_status
            from simulation_catalog import EXECUTION
            state = device_status(EXECUTION['gpu_index'])
            server.gpu_state, server.gpu_expires = state, time.monotonic() + 4
            return state

    def launch_status(self):
        from workbench_runs import current_job
        data, _, _ = current_job(self.server.launch_root)
        from workspace_scope import can_publish_observations, workcell_capture_enabled
        edit = access_gateway.research_can_edit(self)
        may_record = edit and can_publish_observations(self)
        # Scene runs reserve the GPU unless MuJoCo renders on the CPU (dozo.scenes.runtime).
        cpu_mujoco = os.environ.get("MUJOCO_GL", "egl").lower() == "osmesa"
        return dict(run=data, gpu=self.gpu_status(), operator=edit, can_record_workcell=may_record,
                    workcell_capture_enabled=workcell_capture_enabled(self) if may_record else None,
                    mujoco_cpu_render=cpu_mujoco)

    def arena_overview(self):
        """Published results are lab-wide; lab results show only runs the active workspace may read."""
        from dozo.model_arena import overview
        snap = getattr(self.server, "arena_snapshot", None)
        access = arena_view_access(self)
        data = snap.view(**access) if snap else overview(self.server.launch_root, **access)
        from arena_api import personalize
        data["can_review"] = access_gateway.research_can_edit(self, admin_only=True)
        part = parse_qs(urlsplit(self.path).query).get("part", [""])[0]
        try:
            return self.json_reply(200, personalize(self, data, part))
        except ValueError as exc:
            return self.json_reply(400, {"error": str(exc)})

    def arena_write(self):
        """Pull sources again (editors) or decide on changed values (administrators)."""
        if not self.operator_request("arena"):
            return self.json_reply(403, {'error': 'This change requires an authorized workspace role and a same-origin request.'})
        reviewing = self.path == "/api/arena/review"
        if reviewing and not access_gateway.research_can_edit(self, admin_only=True):
            return self.json_reply(403, {'error': 'Confirming published values requires administrator access.'})
        from dozo.model_arena import leaderboards as arena
        length = self.headers.get('Content-Length', '0')
        if not re.fullmatch(r'[0-9]{1,5}', length) or int(length) > 65536:
            return self.json_reply(400, {'error': 'Invalid request size'})
        who = (getattr(self, "actor", None) or {}).get("user") or "Operator"
        try:
            body = json.loads(self.rfile.read(int(length)) or b'{}')
            if not isinstance(body, dict):
                raise ValueError("Expected a JSON object.")
            root = self.server.launch_root
            if self.path == "/api/arena/pull":
                return self.json_reply(202, arena.start_pull(root, who, sources=body.get("sources")))
            if self.path == "/api/arena/stop":
                pull_id = body.get("pull_id")
                if not isinstance(pull_id, str) or not pull_id:
                    raise ValueError("Select the source refresh to stop.")
                return self.json_reply(200, arena.stop_pull(root, expected_id=pull_id))
            data = arena.review(root, body.get("decisions"), who, **arena_view_access(self))
            from arena_api import personalize
            data["can_review"] = True
            return self.json_reply(200, personalize(self, data))
        except RuntimeError as exc:
            return self.json_reply(409, {'error': str(exc)})
        except KeyError:
            return self.json_reply(404, {'error': 'That change or source is no longer pending. Reload the sources.'})
        except (ValueError, TypeError, AttributeError) as exc:
            return self.json_reply(400, {'error': str(exc) or 'Invalid decision'})

    def do_POST(self):
        if not access_gateway.allow(self):
            return
        root = self.server.launch_root
        if root is None:
            return self.send_error(404)
        if self.path == "/api/scenes" or self.path.startswith("/api/scenes/"):
            from scene_api import serve_scenes
            return serve_scenes(self, self.path, writing=True)
        if self.path in ("/api/arena/pull", "/api/arena/stop", "/api/arena/review"):
            return self.arena_write()
        if self.path.startswith("/api/studies/"):
            from study_api import serve_studies
            return serve_studies(self, self.path, writing=True)
        if self.path.startswith("/api/rsi/"):
            from rsi_api import serve_rsi
            return serve_rsi(self, urlsplit(self.path).path, writing=True)
        if self.path.startswith("/api/ra/"):
            from ra_api import manage as manage_assistant
            return manage_assistant(self, self.path)
        if self.path == "/api/arena/preferences" or self.path.startswith("/api/arena/imports/"):
            from arena_exchange import WRITE, browser
            if self.path in WRITE:
                return browser(self,self.path)
            from arena_api import IMPORT_ACTIONS, PREFERENCES, manage
            if self.path in IMPORT_ACTIONS or self.path == PREFERENCES:
                return manage(self, self.path)
            return self.json_reply(404, {"error": "Unknown leaderboard action."})
        from workbench_runs import RECORD_ID, index_lock, manage_run
        record_action = re.fullmatch(rf'/api/runs/(?P<run_id>{RECORD_ID})/(?P<action>trash|restore)', self.path)
        research_action = None
        if self.path.startswith(('/api/data/', '/api/training/')):
            from research_api import write_action
            research_action = write_action(self.path)
        if self.path != '/api/launch' and not record_action and not research_action:
            return self.send_error(404)
        action = record_action['action'] if record_action else (research_action or 'launch')
        if not self.operator_request(action):
            return self.json_reply(403, {'error': 'This change requires an authorized workspace role and a same-origin request.'})
        if research_action:
            from research_api import serve_research
            return serve_research(self, self.path, writing=True)
        if record_action:
            if self.headers.get('Content-Length', '0') != '0' or self.headers.get('Transfer-Encoding'):
                return self.json_reply(400, {'error': 'This action takes no request body.'})
            return manage_run(self, record_action['run_id'], action)
        length = self.headers.get('Content-Length', '')
        if not length.isdigit() or not 0 < int(length) <= 512:
            return self.json_reply(400, {'error': 'Invalid request size'})
        try:
            from simulation_catalog import ModelConfigurationError, get_catalog, launch_plan, resolve_task, digest
            revision = self.headers.get("X-Dozo-Sim-Config")
            if revision != get_catalog()["revision"]:
                return self.json_reply(409 if revision else 428, {"error": "Reload the simulation catalog and review the current settings."})
            body = json.loads(self.rfile.read(int(length)))
            if isinstance(body, dict) and set(body) == {"template_revision"}:
                from dozo.core.workspace_settings import WorkspaceSettings
                from dozo.data.integrity import IntegrityError
                from simulation_catalog import saved_example_plan
                ctx = getattr(self, "resource_scope", None)
                versions = WorkspaceSettings(root, ctx.workspace if ctx else "legacy")
                template_revision = body["template_revision"]
                if not isinstance(template_revision, str) or not re.fullmatch("[0-9a-f]{64}", template_revision):
                    raise ValueError("Invalid example revision")
                try:
                    saved = versions.get("simulation", template_revision)
                except KeyError:
                    return self.json_reply(404, {"error":"Unknown workspace template."})
                except IntegrityError as exc:
                    return self.json_reply(409, {"error":str(exc)})
                plan = saved_example_plan(saved, template_revision)
                preset, task, model = plan["preset"], plan["task"], plan["requested_model"]
            else:
                if not isinstance(body, dict) or body.keys() - {"preset", "task", "method", "model"}:
                    raise ValueError("Unknown launch parameter")
                preset = body['preset']
                task = resolve_task(preset, body.get('task'))
                model = body.get('model')
                plan = launch_plan(preset, task, body.get('method'), model)
            method = plan['method']
        except ModelConfigurationError as exc:
            return self.json_reply(400, {'error': str(exc)})
        except (KeyError, TypeError, ValueError):
            return self.json_reply(400, {'error': 'Unsupported simulation task, method or model.'})
        if hasattr(self, "actor"):
            from workspace_scope import check_launch
            if not check_launch(self, preset):
                return
        logs = root / 'logs'
        with ExitStack() as stack:
            locks = []
            try:
                for name in ('web-simulation', 'simulation-gpu', 'simulation-preview'):
                    lock = stack.enter_context((logs / (name + '.lock')).open('a'))
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    locks.append(lock.fileno())
            except BlockingIOError:
                return self.json_reply(409, {'error': 'A simulation or camera publisher is already running.'})
            gpu = self.gpu_status(refresh=True)
            if not gpu['ready']:
                return self.json_reply(409, {'error': gpu['message']})
            from workspace_scope import native_publication
            with index_lock(logs), native_publication(self, "run") as reserve:
                run_id = 'web-' + preset + '-' + uuid.uuid4().hex[:12]
                try:
                    reserve(run_id)
                except PermissionError:
                    return self.json_reply(403, {"error": "Workspace access changed before launch."})
                log_path = logs / (run_id + '.log')
                log = stack.enter_context(log_path.open('x'))
                run = dict(id=run_id, preset=preset, task=task, method_id=method['id'],
                           method=method['label'], requested_model=model, model=plan['protocol']['model'], state='starting', log=str(log_path))
                run.update(catalog_revision=plan["catalog_revision"], launch_digest=digest(plan))
                if "template_revision" in plan:
                    run["template_revision"] = plan["template_revision"]
                with (logs / (run_id + '.launch.json')).open('x') as pin:
                    json.dump(plan, pin, allow_nan=False)
                    pin.flush()
                    os.fsync(pin.fileno())
                publish_submission(logs, run)
            try:
                child = subprocess.Popen([sys.executable, root / 'deploy/web_run.py', preset, run_id],
                    stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True,
                    pass_fds=tuple(locks), env={**os.environ, 'DOZO_SIM_RESERVED':'1',
                    'DOZO_SIM_LOCK_FDS':','.join(map(str,locks)), 'DOZO_SIM_TASK':task,
                    'DOZO_SIM_METHOD':method['id'], 'DOZO_SIM_MODEL':model or '', 'DOZO_LAUNCH_DIGEST':run['launch_digest']})
            except OSError as exc:
                from dozo.simulation.recording import seal
                run.update(state='failed', finished_at=time.time(), error=str(exc))
                seal(run, root / 'var/runs' / run_id)
                publish_submission(logs, run)
                return self.json_reply(503, {'error': str(exc)})
            threading.Thread(target=child.wait, daemon=True).start()
        return self.json_reply(202, run)

    def do_OPTIONS(self):
        self.send_error(405)

    def operator_request(self, action):
        origin = self.headers.get('Origin', '')
        role = 'research' if getattr(self.server, 'gateway_role', None) == 'research' else None
        trusted_origin = origin == access_gateway.browser_origin(self)
        authorized = access_gateway.research_can_edit(self, admin_only=action == "settings")
        if action == "arena-preferences":
            authorized = authorized or getattr(self, "resource_scope", None) is not None
            action = "arena"
        if action == "assistant":
            # Every workspace member talks to RA; its tools check the member's role themselves.
            authorized = authorized or getattr(self, "resource_scope", None) is not None
        return (authorized and trusted_origin
                and access_gateway.valid_host(self, role) and self.headers.get('X-Workcell-Action') == action)

    def do_PUT(self):
        if not access_gateway.allow(self):
            return
        """Replace one editable research record: an episode's labels or a version's augmentation recipe."""
        if self.server.launch_root is None:
            return self.send_error(404)
        from research_api import serve_research, write_action
        action = write_action(self.path, 'PUT')
        if not action:
            return self.send_error(404)
        if not self.operator_request(action):
            return self.json_reply(403, {'error': 'This change requires an authorized workspace role and a same-origin request.'})
        return serve_research(self, self.path, writing=True)

    def send_header(self, keyword, value):
        if keyword.lower() == "cache-control":
            self.cache_header_set = True
            if getattr(self.server, "gateway_role", None):
                path = urlsplit(self.path).path
                # Model geometry stays behind normal account checks, including on a 304.
                model_validation = value == PRIVATE_REVALIDATE and (VENDOR_MODEL.fullmatch(path) or SCENE_PREVIEW_MEDIA.fullmatch(path) or HARDWARE_PACKAGE_MEDIA.fullmatch(path))
                if not (access_gateway.is_public_build_file(path) or PUBLIC_GUIDE.fullmatch(path) or model_validation):
                    value = "private, no-store"
        super().send_header(keyword, value)

    def end_headers(self):
        if getattr(self.server, "gateway_role", None):
            access_gateway.headers(self)
        if not getattr(self, "cache_header_set", False):
            self.send_header("Cache-Control", "no-store")
        self.cache_header_set = False
        super().end_headers()


def wait_for_release_acceptance(server, launch_root):
    """Expose the sealed entry while the deployer checks the actual bound TLS socket."""
    marker = launch_root / "var/dozo/releases/.https-acceptance"
    if not marker.exists():
        return
    from workbench_http import send_file, serve_build
    release = json.loads(marker.read_bytes())
    directory = launch_root / "workbench"
    try:
        sealed_files = set(json.loads((directory / "bundle.json").read_bytes())["files"])
    except FileNotFoundError:
        sealed_files = set()

    class AcceptanceHandler(RequestTrace, BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path).path
            if self.path == "/workbench/" and not is_document_navigation(self):
                return serve_build(self, path, directory)
            if (path.startswith(("/workbench/assets/", "/workbench/model/", "/workbench/errors/"))
                    and access_gateway.is_public_build_file(path)
                    and path.removeprefix("/workbench/") in sealed_files):
                return send_file(self, directory / path.removeprefix("/workbench/"))
            self.send_error(503)

        do_HEAD = do_GET

        def end_headers(self):
            self.send_header("X-DOZO-Acceptance", release)
            access_gateway.headers(self)
            super().end_headers()

        def send_error(self, code, message=None, explain=None):
            # All other verbs and paths are unavailable until the real release is accepted.
            self.close_connection = True
            send_http_error(self, 503, "Release acceptance in progress.", updating=True)

    regular = server.RequestHandlerClass
    server.RequestHandlerClass = AcceptanceHandler
    server.timeout = 0.1
    try:
        while marker.exists():
            server.handle_request()
    finally:
        server.RequestHandlerClass = regular
        server.timeout = None


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--site-service', choices=('research','camera-preview'))
    parser.add_argument('--bind')
    parser.add_argument('--port', type=int)
    parser.add_argument('--launch-root', type=Path)
    parser.add_argument('--operator', action='append', default=[])
    args = parser.parse_args()
    if args.site_service:
        from site_config import site
        net = site()["network"]
        if args.bind or args.port or args.operator:
            parser.error("Choose the site service or explicit connection settings")
        research = args.site_service == "research"
        node = net["research" if research else "workcell"]
        args.bind = node["listen_host"] if research else node["host"]
        if research and args.launch_root:
            from listener_settings import configured_host
            args.bind = configured_host(args.launch_root)
        args.port = node["port"] if research else net["camera_preview_port"]
        args.operator = [*net["operator_clients"], node["host"]] if research else []
    if not args.bind or not args.port:
        parser.error("Supply a site service or both --bind and --port")
    configure('gateway')
    root = args.root.resolve(strict=True)
    server = WorkbenchHTTPServer((args.bind, args.port), partial(Handler, directory=str(root)))
    from lab_tls import setup_listener
    scheme = setup_listener(server, research_root=args.launch_root)
    server.launch_root = args.launch_root
    server.active_listen_host = args.bind
    server.gateway_role = "research" if args.launch_root else "preview"
    # The installed gateway serves browser requests on one origin.
    server.operators = set(args.operator)
    if args.launch_root:
        wait_for_release_acceptance(server, args.launch_root)
        from accounts import Accounts
        server.accounts = Accounts(args.launch_root)
        from hardware_library import start_package_maintenance
        server.package_maintenance = start_package_maintenance(server.accounts, args.launch_root)
        from dozo.model_arena.snapshot import ArenaSnapshot
        server.arena_snapshot = ArenaSnapshot(args.launch_root)
        server.arena_snapshot.start()
        from dozo.training.checkpoints import warm_registry
        threading.Thread(target=warm_registry, args=(args.launch_root,), daemon=True, name="checkpoint-index").start()
        if (args.launch_root / "var/dozo/arena/leaderboards.sqlite3").is_file():
            from dozo.model_arena.jobs import kick
            kick(args.launch_root)
        if (args.launch_root / "var/dozo/hub/imports.sqlite3").is_file():
            from hub_api import ensure_worker
            ensure_worker(server)
    server.gpu_mutex = threading.Lock()
    server.gpu_expires = 0
    stop_telemetry = None
    stop_catalogs = None
    if args.launch_root:
        from dozo.assistant.store import start_catalog_maintenance
        stop_catalogs = start_catalog_maintenance(args.launch_root)
        from simulation_telemetry import research_sampler
        from telemetry_archive import TelemetryArchive
        server.telemetry = TelemetryArchive(args.launch_root, 'research')
        stop_telemetry = server.telemetry.start(research_sampler(args.launch_root))
        from hardware_instances import InstanceCollector
        server.instance_collector = InstanceCollector(server)
        server.instance_collector.thread.start()
        from notification_api import ensure_watcher
        ensure_watcher(server)
        from study_api import start_dispatcher, stop_dispatcher
        start_dispatcher(server)
        from rsi_api import start_driver, stop_driver
        start_driver(server)
    serve = server.serve_forever
    if args.site_service == "research" and args.launch_root:
        from listener_settings import ListenerControl
        server.listener_control = ListenerControl(server, args.bind)
        serve = server.listener_control.serve_forever
    http_log.info("%s listener on port %s", scheme.upper(), server.server_port)
    try:
        serve()
    except KeyboardInterrupt:
        pass
    finally:
        if args.launch_root:
            stop_driver(server)
            stop_dispatcher(server)
        if getattr(server, "package_maintenance", None):
            server.package_maintenance.set()
        if getattr(server, "arena_snapshot", None):
            server.arena_snapshot.stop.set()
        if stop_catalogs is not None:
            stop_catalogs.set()
        if getattr(server, "instance_collector", None):
            server.instance_collector.stop()
        if stop_telemetry is not None:
            stop_telemetry.set()
        if getattr(server, "hub_worker", None):
            server.hub_worker.stop()
        server.server_close()
