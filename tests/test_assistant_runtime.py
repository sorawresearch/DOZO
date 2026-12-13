"""Regression contracts for durable policies and the bundled worker's actual HTTP adapter."""
from contextlib import contextmanager
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
import unittest
from unittest.mock import patch

from dozo.assistant import config, conversations, registry, relay, routes, runner, store, tools


def start_with_providers_on(test):
    """Start from a workspace that turned on the providers these tests use. Providers now ship off."""
    defaults = store.profile()["workspace_defaults"]["providers"]
    for name in ("anthropic", "openai", "flock", "claude-code", "codex"):
        patcher = patch.dict(defaults[name], {"enabled": True})
        patcher.start()
        test.addCleanup(patcher.stop)


class AssistantPersistenceTest(unittest.TestCase):
    def setUp(self):
        start_with_providers_on(self)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_incompatible_node_fails_before_accepting_a_turn(self):
        with patch("dozo.assistant.runner._node_version", return_value="v18.19.1"):
            status = runner.status()
            self.assertFalse(status["ready"])
            self.assertEqual(status["node_version"], "v18.19.1")
            self.assertEqual(status["minimum_node_version"], "22.19.0")
            self.assertIn("DOZO_RA_NODE", status["message"])
            self.assertIsNone(runner.worker_command()[0])

    def test_schema_and_node_minor_floor(self):
        (self.root / "assistant").mkdir()
        with patch.object(config, "CONFIG_DIR", self.root):
            try:
                for value in (None, True, 1.0, 2):
                    with self.subTest(value=value):
                        (self.root / "assistant/assistant.json").write_text(json.dumps({"schema_version": value}))
                        config.profile.cache_clear()
                        with self.assertRaisesRegex(ValueError, "schema_version"):
                            config.profile()
            finally:
                config.profile.cache_clear()
        profile = deepcopy(store.profile())
        profile["worker"]["minimum_node_version"] = "22.19.0"
        with patch.object(store, "profile", return_value=profile), patch.object(runner, "_node_version", return_value="v22.18.9"):
            self.assertFalse(runner.status()["ready"])
        with patch.object(store, "profile", return_value=profile), patch.object(runner, "_node_version", return_value="v22.19.0"):
            self.assertEqual(runner.status()["minimum_node_version"], "22.19.0")
        del profile["worker"]["minimum_node_version"]
        with self.assertRaisesRegex(ValueError, "minimum_node_version"):
            runner.minimum_node(profile["worker"])
        profile["worker"]["minimum_node_version"] = "24.0.0"
        with patch.object(store, "profile", return_value=profile), patch.object(runner, "_node_version", return_value="v22.19.0"):
            self.assertIsNone(runner.worker_command()[0])
            self.assertEqual(runner.status()["minimum_node_version"], "24.0.0")

    def turn(self):
        team = store.settings(self.root, "alice", "lab")
        caller = tools.Caller(self.root, "alice", "lab", True)
        sid = conversations.create(self.root, "alice", "lab", None, "page")["id"]
        route = routes.turn(self.root, "alice", "lab", "chat", scripted=True)[2]
        return runner.Turn(caller, sid, team["workspace"]["values"], team["personal"]["values"], "chat", "Hello", None, route)

    def test_expired_approval_and_tool_exception_reply(self):
        turn = self.turn()
        request = {"id": "read", "name": "web_fetch", "args": {"url": "https://example.org"}}
        with patch.dict(store.profile()["worker"], approval_timeout_s=0.01), patch.object(turn, "send") as send, \
                patch.object(tools, "call", side_effect=RuntimeError("private diagnostic")) as call:
            turn._tool(request)
            call.assert_not_called()
            self.assertTrue(send.call_args.args[0]["isError"])
            turn.team["tools"]["web_fetch"] = "allow"
            turn._tool(request)
            self.assertEqual(send.call_args.args[0]["text"], "The tool failed: RuntimeError")
        events = conversations.read(self.root, "alice", "lab", turn.sid)[1]
        self.assertEqual([e["state"] for e in events if e["type"] == "approval"], ["waiting", "denied"])

    def test_switched_workspace_aborts_dispatch(self):
        turn = self.turn()
        turn.caller.refresh = lambda: tools.Caller(self.root, "alice", "other", True)
        with patch.object(turn, "send"), patch.object(tools, "call") as call:
            turn._tool({"id": "test", "name": "runs_list", "args": {}})
            call.assert_not_called()
            self.assertTrue(turn.stopping.is_set())

    def test_burst_delivers_a_trailing_wake_and_approval_wakes_immediately(self):
        turn = self.turn()
        other = self.turn()
        with patch.object(runner.time, "monotonic", return_value=10), patch.object(runner.threading, "Timer") as timer:
            for _ in range(40):
                turn.updates.notify(delta=True)
            self.assertEqual(turn.updates.revision, 1)
            timer.return_value.start.assert_called_once()
            turn.record({"type": "approval", "state": "waiting"})
            self.assertEqual(turn.updates.revision, 2)
            timer.call_args.args[1]()
            self.assertEqual(turn.updates.revision, 3)
            self.assertEqual(other.updates.revision, 0)

    @unittest.skipUnless(shutil.which("node"), "Node is required for worker lifecycle tests")
    def test_worker_eof_and_turn_deadline(self):
        source = self.root / "worker.mjs"
        for mode, state in (("eof", "failed"), ("timeout", "stopped")):
            with self.subTest(mode=mode):
                source.write_text('process.stdin.on("data", line => { if ('
                                  + ('true' if mode == "eof" else 'line.toString().includes("abort")')
                                  + ') process.exit(0); });')
                turn = self.turn()
                with patch.dict(os.environ, DOZO_RA_WORKER=str(source)), patch.dict(store.profile()["worker"], turn_timeout_s=0.5):
                    turn.start()
                    turn.join(7)
                self.assertFalse(turn.is_alive())
                event = conversations.read(self.root, "alice", "lab", turn.sid)[1][-1]
                self.assertEqual(event["state"], state)
                self.assertIn("unexpectedly" if mode == "eof" else "time limit", event["error"])

    def test_policy_validation_and_atomic_conflict(self):
        before = store.settings(self.root, "alice", "lab")
        team = before["workspace"]["values"]
        team["tools"]["arena_refresh"] = "off"
        saved = store.save_batch(self.root, "alice", "lab", {"workspace": {"values": team, "revision": 0}})["workspace"]
        with self.assertRaises(RuntimeError):
            store.save_batch(self.root, "alice", "lab", {"workspace": {"revision": 1, "values": saved["values"]},
                             "account": {"revision": 8, "values": before["personal"]["values"]}})
        self.assertEqual(store.settings(self.root, "alice", "lab")["workspace"]["revision"], 1)
        with self.assertRaises(ValueError):
            store.validate("workspace", {**saved["values"], "tools": {**saved["values"]["tools"], "workspace_write_text": "allow"}})
        self.assertEqual(tools.present(None, "report.custom", {"units": ["mm"]})["parts"][0]["kind"], "report.custom")

    def test_interrupted_tail_is_preserved_and_recovered(self):
        sid = conversations.create(self.root, "user", "lab", None, "page")["id"]
        conversations.append(self.root, "user", "lab", sid, [{"type": "user", "text": "x" * 40000}])
        path = conversations._file(self.root, "user", "lab", sid)
        broken = b'{"type":"part","title":"partial'
        with path.open("ab") as f:
            f.write(broken)
        self.assertEqual(len(conversations.read(self.root, "user", "lab", sid)[1]), 1)
        before = path.read_bytes().split(b"\n", 1)[1]
        item = conversations.rename(self.root, "user", "lab", sid, "Recovered", pinned=True)
        self.assertEqual((item["title"], item["pinned"], item["cursor"]), ("Recovered", True, 1))
        self.assertEqual(path.read_bytes().split(b"\n", 1)[1], before)
        saved = conversations.append(self.root, "user", "lab", sid, [{"type": "turn", "state": "failed"}])
        self.assertEqual(saved[0]["seq"], 2)
        self.assertEqual(conversations.read(self.root, "user", "lab", sid)[1][0]["text"], "x" * 40000)
        self.assertEqual(next(path.parent.glob("*.partial-*")).read_bytes(), broken)

    def test_web_tool_extracts_page_cited_pdf_text(self):
        import pymupdf
        with pymupdf.open() as example:
            example.new_page().insert_text((72, 72), "Recorded success rate: 4 of 5.")
            raw = example.tobytes()
        with patch("dozo.model_arena.imports._fetch", return_value=raw):
            result = tools.web_fetch(None, "https://papers.example.org/results.pdf")
        self.assertIn("[Page 1]", result["text"])
        self.assertIn("4 of 5", result["text"])

    def test_recheck_after_approval_and_simultaneous_task_limit(self):
        team = store.settings(self.root, "alice", "lab")["workspace"]["values"]
        personal = store.settings(self.root, "alice", "lab")["personal"]["values"]
        editor = True
        resource_calls = []
        def current():
            return tools.Caller(self.root, "alice", "lab", editor, resource=lambda *args, **kw: resource_calls.append(args))
        caller = current()
        caller.refresh = current
        sid = conversations.create(self.root, "alice", "lab", None, "page")["id"]
        route = routes.turn(self.root, "alice", "lab", "chat", scripted=True)[2]
        turn = runner.Turn(caller, sid, team, personal, "chat", "save", None, route)
        waiting = threading.Event()
        def record(*rows):
            conversations.append(self.root, "alice", "lab", sid, rows)
            if rows[0].get("state") == "waiting":
                waiting.set()
        turn.record = record
        turn.send = lambda reply: None
        request = {"id": "call-one", "name": "workspace_write_text", "args": {"name": "notes.txt", "content": "record"}}
        thread = threading.Thread(target=turn._tool, args=(request,))
        thread.start()
        self.assertTrue(waiting.wait(3))
        editor = False
        turn.decide("ap-call-one", "approve")
        thread.join(4)
        self.assertFalse(thread.is_alive())
        self.assertEqual(resource_calls, [])
        self.assertEqual(conversations.read(self.root, "alice", "lab", sid)[1][-1]["state"], "blocked")
        finished = threading.Event()
        with patch.object(runner.Turn, "_run", lambda _: finished.wait(3)):
            team = {**team, "limits": {**team["limits"], "tasks_at_once": 1}}
            first = runner.start(caller, sid, team, personal, "chat", "a", None, route)
            try:
                with self.assertRaisesRegex(RuntimeError, "tasks running"):
                    runner.start(caller, "another-conversation", team, personal, "chat", "b", None, route)
            finally:
                finished.set()
                first.join(3)


@contextmanager
def completion_server(*, tool=False, reject_key=False, finish_text=None, input_tokens=9):
    calls = []

    class Completion(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            key = self.headers.get("x-litellm-api-key") or self.headers.get("Authorization")
            calls.append((self.path, key, body))
            if reject_key:
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"message": f"private diagnostic: {key}"}}).encode())
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()

            def chunk(delta, finish=None):
                data = {"id": "chat-test", "object": "chat.completion.chunk", "created": 1, "model": body["model"],
                        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                self.wfile.write(("data: " + json.dumps(data) + "\n\n").encode())
                self.wfile.flush()

            if tool and len(calls) == 1:
                chunk({"tool_calls": [{"index": 0, "id": "fixture-call", "type": "function",
                                       "function": {"name": "present", "arguments": '{"kind":"json",'}}]})
                chunk({"tool_calls": [{"index": 0, "function": {"arguments": '"data":{"value":42}}'}}]}, "tool_calls")
            else:
                chunk({"role": "assistant", "content": "Adapter "})
                if finish_text:
                    finish_text.wait(12)
                chunk({"content": "connected."}, "stop")
                if body.get("stream_options", {}).get("include_usage"):
                    data = {"choices": [], "usage": {"prompt_tokens": input_tokens, "completion_tokens": 2,
                                                     "total_tokens": input_tokens + 2,
                                                     "prompt_tokens_details": {"cached_tokens": 7}}}
                    self.wfile.write(("data: " + json.dumps(data) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")

    with ThreadingHTTPServer(("127.0.0.1", 0), Completion) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port, calls
        finally:
            if finish_text:
                finish_text.set()
            server.shutdown()
            thread.join(2)


@contextmanager
def rejecting_server():
    """A stub provider that records each request and answers 401 with a body that echoes the key."""
    calls = []

    class Rejecting(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"message": "private diagnostic " + json.dumps(dict(self.headers))}}).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Rejecting) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port, calls
        finally:
            server.shutdown()
            thread.join(2)


class AssistantAdapterTest(unittest.TestCase):
    def setUp(self):
        start_with_providers_on(self)
        bundle = Path(__file__).resolve().parents[1] / "dozo/assistant/runtime/dist/ra-worker.mjs"
        if not bundle.is_file() or not shutil.which("node"):
            self.skipTest("Build the release worker with npm --prefix dozo/assistant/runtime run build first.")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        deployed = self.root / "runtime/dozo/assistant/runtime/dist/ra-worker.mjs"
        deployed.parent.mkdir(parents=True)
        shutil.copyfile(bundle, deployed)
        for setting in (patch.object(runner, "CONFIG_DIR", self.root / "configs"),
                        patch.object(runner, "PACKAGE_ROOT", self.root / "runtime"),
                        patch.dict(os.environ, {"DOZO_RA_WORKER": "", "DOZO_RA_FAUX": "",
                                                "OPENAI_API_KEY": "host-test-key", "FLOCK_API_KEY": "host-test-key"})):
            setting.start()
            self.addCleanup(setting.stop)
        self.sid = conversations.create(self.root, "user", "lab", None, "page")["id"]
        self.inits = []
        send = runner.Turn.send

        def recording(turn, message):
            if message.get("t") == "init":
                self.inits.append(message)
            send(turn, message)

        setting = patch.object(runner.Turn, "send", recording)
        setting.start()
        self.addCleanup(setting.stop)

    def start_turn(self, provider, port, key="test-workspace-key", model="lab-test", effort=None, efforts=(),
                   window=None, upstream=None, context_window=None, prompt="Hello", input_max=None):
        """Start a turn on a route to a stub upstream, as ``routes.turn`` would admit it."""
        spec = store.profile()["providers"][provider]
        values = store.settings(self.root, "user", "lab")
        team, personal = values["workspace"]["values"], values["personal"]["values"]
        personal["models"]["chat"] = {"provider": provider, "model": model}
        if context_window is not None:
            personal["models"]["chat"]["context_window"] = context_window
        personal["max_output_tokens"] = 384
        route = routes.ModelRoute(
            provider=provider, label=spec["label"], kind=spec["kind"], api=spec.get("run_api", registry.COMPLETIONS),
            model=model, effort=effort, efforts=list(efforts), window=window, input_max=input_max,
            upstream=upstream or f"http://127.0.0.1:{port}/v1", key=key)
        return runner.start(tools.Caller(self.root, "user", "lab", True), self.sid, team, personal,
                            "chat", prompt, None, route)

    def finish_turn(self, turn):
        turn.join(15)
        if turn.is_alive():
            turn.stop()
            turn.join(7)
            self.fail("The streaming adapter did not finish.")
        return conversations.read(self.root, "user", "lab", self.sid)[1]

    def test_hosted_apis_reach_their_profile_operation_through_the_relay_with_only_the_key(self):
        cases = {
            "anthropic": ("claude-opus-5-5", "/v1/messages", "x-api-key", "test-workspace-key", "max"),
            "openai": ("gpt-5.2", "/v1/responses", "authorization", "Bearer test-workspace-key", "xhigh"),
            "google": ("gemini-4-neon", "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
                       "x-goog-api-key", "test-workspace-key", "xhigh"),
            "openrouter": ("vendor/model", "/v1/chat/completions", "authorization", "Bearer test-workspace-key", "high"),
            "flock": ("kimi-k3", "/v1/chat/completions", "x-litellm-api-key", "test-workspace-key", None),
        }
        for provider, (model, path, header, value, effort) in cases.items():
            with self.subTest(provider=provider), rejecting_server() as (port, calls):
                self.inits.clear()
                base = f"http://127.0.0.1:{port}" + ("/v1beta" if provider == "google" else "/v1")
                events = self.finish_turn(self.start_turn(provider, port, model=model, effort=effort,
                                                          efforts=[effort] if effort else [], upstream=base))
                self.assertEqual(events[-1]["state"], "failed")
                label = store.profile()["providers"][provider]["label"]
                self.assertEqual(events[-1]["error"], f"{label} returned HTTP 401.")
                self.assertEqual(len(calls), 1, events[-1])
                sent = calls[0]
                self.assertEqual(sent["path"], path)
                self.assertEqual(sent["headers"][header], value)
                self.assertEqual(sum("test-workspace-key" in v for v in sent["headers"].values()), 1)
                if provider == "anthropic":
                    self.assertIn('"effort": "max"', json.dumps(sent["body"]))
                elif provider == "openai":
                    self.assertEqual(sent["body"]["reasoning"]["effort"], "xhigh")
                elif provider == "google":
                    self.assertEqual(sent["body"]["generationConfig"]["thinkingConfig"]["thinkingLevel"], "XHIGH")
                elif provider == "openrouter":
                    self.assertEqual(sent["body"]["reasoning"], {"effort": "high"})
                else:
                    self.assertFalse(sent["body"].keys() & {"reasoning", "reasoning_effort"})
                init = self.inits[-1]
                self.assertNotIn("test-workspace-key", json.dumps(init))
                self.assertTrue(init["model"]["base_url"].startswith("http://127.0.0.1:"))
                self.assertNotIn(str(port), init["model"]["base_url"])
                self.assertNotIn("test-workspace-key", json.dumps(events))
                self.assertNotIn("private diagnostic", json.dumps(events))

    def test_unset_effort_sends_no_effort_field(self):
        with rejecting_server() as (port, calls):
            self.finish_turn(self.start_turn("openai", port, model="gpt-5.2"))
            self.finish_turn(self.start_turn("openai", port, model="gpt-5.2", effort="none", efforts=["none"]))
        self.assertNotIn("reasoning", calls[0]["body"])
        self.assertEqual(calls[1]["body"]["reasoning"], {"effort": "none"})

    def test_personal_context_keeps_recent_complete_turns_and_the_full_record(self):
        with completion_server(input_tokens=15_000) as (port, calls):
            original = "Archived material. " * 4000
            for prompt in (original, "Recent question"):
                self.finish_turn(self.start_turn("local", port, prompt=prompt))
            events = self.finish_turn(self.start_turn("local", port, prompt="Next question",
                                                      context_window=32_000, window=16_000))
            self.assertEqual(events[-1]["state"], "done", events[-1])
            self.assertEqual(self.inits[-1]["contextLimit"], 16_000)
            payload = calls[-1][2]
            self.assertEqual([m["role"] for m in payload["messages"]], ["system", "user", "assistant", "user"])
            self.assertIn("Recent question", json.dumps(payload["messages"]))
            self.assertEqual(payload.get("max_tokens", payload.get("max_completion_tokens")), 384)
            self.assertTrue(any(e.get("usage", {}).get("input") == 15_000 for e in events if e.get("usage")))
            self.assertNotIn("Archived material", json.dumps(payload))
            self.assertIn(original, [e.get("text") for e in events])
            self.finish_turn(self.start_turn("local", port, prompt="Back to automatic"))
            self.assertIn("Archived material", json.dumps(calls[-1][2]["messages"]))
            self.assertNotIn("contextLimit", self.inits[-1])
            events = self.finish_turn(self.start_turn("local", port, prompt=original, context_window=8_000))
            self.assertEqual(len(calls), 4)
            self.assertEqual(events[-1]["state"], "failed")
            self.assertIn("larger context window", events[-1]["error"])

    def test_personal_budget_honors_separate_input_limit(self):
        with completion_server() as (port, calls):
            events = self.finish_turn(self.start_turn("local", port, prompt="Long input " * 4000,
                                                      context_window=32_000, input_max=8_000))
            self.assertEqual(self.inits[-1]["inputLimit"], 8_000)
            self.assertEqual(events[-1]["state"], "failed")
            self.assertEqual(calls, [])

    def test_compiled_worker_sends_workspace_key_and_output_limit(self):
        with completion_server() as (port, calls):
            for _ in range(2):
                events = self.finish_turn(self.start_turn("local", port))
                self.assertEqual(events[-1]["state"], "done", events[-1])
            self.assertEqual(len(calls), 2)
            path, key, body = calls[1]
            self.assertEqual((path, key, body["model"]), ("/v1/chat/completions", "Bearer test-workspace-key", "lab-test"))
            self.assertEqual(body.get("max_tokens", body.get("max_completion_tokens")), 384)
            self.assertEqual([m["role"] for m in body["messages"]], ["system", "user", "assistant", "user"])
            self.assertIn("Hello", json.dumps(body["messages"][1]))
            self.assertIn("Adapter connected.", json.dumps(body["messages"][2]))
            self.assertIn("Adapter connected.", [e.get("text") for e in events])
            self.assertNotIn("test-workspace-key", json.dumps(events))

    def test_keyless_local_server_receives_no_credential(self):
        with completion_server() as (port, calls):
            events = self.finish_turn(self.start_turn("local", port, key=None))
        self.assertEqual(events[-1]["state"], "done", events[-1])
        self.assertIsNone(calls[0][1])

    def test_flock_streams_tool_and_text_with_workspace_key(self):
        finish_text = threading.Event()
        with completion_server(tool=True, finish_text=finish_text) as (port, calls):
            turn = self.start_turn("flock", port)
            try:
                for _ in range(160):
                    if turn.partial["text"] or not turn.is_alive():
                        break
                    turn.join(0.05)
                self.assertEqual(turn.partial["text"], "Adapter ")
            finally:
                finish_text.set()
                events = self.finish_turn(turn)
        self.assertEqual(events[-1]["state"], "done", events[-1])
        self.assertEqual(len(calls), 2)
        for path, key, body in calls:
            self.assertEqual((path, key), ("/v1/chat/completions", "test-workspace-key"))
            self.assertEqual((body["model"], body["stream"], body["max_tokens"]), ("lab-test", True, 384))
            self.assertEqual(body["stream_options"], {"include_usage": True})
            self.assertEqual(body["messages"][0]["role"], "system")
            self.assertFalse(body.keys() & {"max_completion_tokens", "reasoning_effort", "store"})
        self.assertIn("present", [tool["function"]["name"] for tool in calls[0][2]["tools"]])
        self.assertEqual(calls[1][2]["messages"][-1]["tool_call_id"], "fixture-call")
        self.assertEqual(next(e["data"] for e in events if e["type"] == "part"), {"value": 42})
        answer = [e for e in events if e["type"] == "assistant"][-1]
        self.assertEqual((answer["provider"], answer["text"]), ("flock", "Adapter connected."))
        self.assertEqual(answer["usage"], {"input": 9, "output": 2, "usd": None})
        self.assertNotIn("test-workspace-key", json.dumps(events))

    def test_flock_requires_workspace_key(self):
        current = store.settings(self.root, "user", "lab")
        personal = current["personal"]["values"]
        personal["models"]["chat"] = {"provider": "flock", "model": "kimi-k3"}
        with patch.object(store, "settings", return_value=current):
            with self.assertRaisesRegex(ValueError, "No FLock key"):
                routes.turn(self.root, "user", "lab", "chat")

    def test_flock_error_hides_upstream_body_in_transcript(self):
        with completion_server(reject_key=True) as (port, calls):
            events = self.finish_turn(self.start_turn("flock", port))
        self.assertEqual(len(calls), 1)
        self.assertEqual(events[-1]["state"], "failed")
        self.assertEqual(events[-1]["error"], "FLock returned HTTP 401.")
        self.assertNotIn("private diagnostic", json.dumps(events))
        self.assertNotIn("test-workspace-key", json.dumps(events))

    def test_claude_code_plan_answers_through_the_relay_and_runs_ra_tools(self):
        import sys
        tool_bin = self.root / "bin"
        tool_bin.mkdir()
        fake = tool_bin / "claude"
        # Asks for RA's present tool first, and replies once the transcript holds that tool's result.
        fake.write_text(f"""#!{sys.executable}
import json, os, sys
stdin = sys.stdin.read()
with open(os.path.join(os.path.dirname(__file__), "calls.jsonl"), "a") as log:
    log.write(json.dumps({{"argv": sys.argv[1:], "cwd": os.getcwd(), "stdin": stdin,
                          "env": sorted(k for k in os.environ if "API_KEY" in k or k.startswith("DOZO"))}}) + "\\n")
done = "## Result of present" in stdin
decision = {{"reply": "Plan connected.", "tool_calls": []}} if done else {{"reply": "", "tool_calls": [
    {{"name": "present", "arguments": json.dumps({{"kind": "json", "data": {{"value": 7}}}})}}]}}
print(json.dumps({{"type": "result", "is_error": False, "structured_output": decision,
                  "usage": {{"input_tokens": 12, "output_tokens": 3}}}}))
""")
        fake.chmod(0o755)
        profile = deepcopy(store.profile())
        profile["worker"]["plans"]["claude-code"]["accounts"] = ["user"]
        for setting in (patch.dict(os.environ, {"DOZO_RA_TOOL_PATH": str(tool_bin), "ANTHROPIC_API_KEY": "sk-host"}),
                        patch.object(store, "profile", return_value=profile)):
            setting.start()
            self.addCleanup(setting.stop)
        workdir = routes.plan_workdir(self.root, "claude-code")
        values = store.settings(self.root, "user", "lab")
        team, personal = values["workspace"]["values"], values["personal"]["values"]
        personal["models"]["chat"] = {"provider": "claude-code", "model": "claude-opus-5-5", "effort": "ultracode"}
        route = routes.ModelRoute(provider="claude-code", label="Claude Code", kind="plan", api=registry.COMPLETIONS,
                                  model="claude-opus-5-5", effort="ultracode", efforts=[], window=1000000,
                                  plan="claude-code", workdir=workdir)
        events = self.finish_turn(runner.start(tools.Caller(self.root, "user", "lab", True), self.sid, team, personal,
                                               "chat", "Hello", None, route))
        self.assertEqual(events[-1]["state"], "done", events[-1])
        self.assertEqual(next(e["data"] for e in events if e["type"] == "part"), {"value": 7})
        answer = [e for e in events if e["type"] == "assistant"][-1]
        self.assertEqual((answer["provider"], answer["text"]), ("claude-code", "Plan connected."))
        calls = [json.loads(line) for line in (tool_bin / "calls.jsonl").read_text().splitlines()]
        self.assertEqual(len(calls), 2)
        for call in calls:
            argv = call["argv"]
            self.assertEqual(argv[argv.index("--model") + 1], "claude-opus-5-5")
            self.assertEqual(argv[argv.index("--effort") + 1], "ultracode")
            self.assertEqual(argv[argv.index("--tools") + 1], "")
            self.assertEqual(call["env"], [])
            self.assertEqual(Path(call["cwd"]).resolve(), workdir.resolve())
        self.assertIn("Hello", calls[0]["stdin"])
        self.assertRegex(calls[1]["stdin"], r'"value":\s?7')
        self.assertIsNone(self.inits[-1]["model"]["effort"])

    def test_stopping_a_turn_closes_its_relay_route(self):
        finish_text = threading.Event()
        with completion_server(finish_text=finish_text) as (port, calls):
            turn = self.start_turn("flock", port)
            for _ in range(160):
                if turn.partial["text"] or not turn.is_alive():
                    break
                turn.join(0.05)
            token = turn.token
            self.assertTrue(token)
            turn.stop()
            events = self.finish_turn(turn)
        self.assertEqual(events[-1]["state"], "stopped")
        self.assertNotIn(token, relay._routes)


if __name__ == "__main__":
    unittest.main()
