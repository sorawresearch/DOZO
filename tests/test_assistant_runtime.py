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

from dozo.assistant import config, conversations, runner, store, tools


class AssistantPersistenceTest(unittest.TestCase):
    def setUp(self):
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
        return runner.Turn(caller, sid, team["workspace"]["values"], team["personal"]["values"], "chat", "Hello", None, None)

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
        turn = runner.Turn(caller, sid, team, personal, "chat", "save", None, None)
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
            first = runner.start(caller, sid, team, personal, "chat", "a", None, None)
            try:
                with self.assertRaisesRegex(RuntimeError, "tasks running"):
                    runner.start(caller, "another-conversation", team, personal, "chat", "b", None, None)
            finally:
                finished.set()
                first.join(3)


@contextmanager
def completion_server(*, tool=False, reject_key=False, finish_text=None):
    calls = []

    class Completion(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            authorization = self.headers.get("Authorization")
            calls.append((self.path, authorization, body))
            if reject_key:
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"message": f"private diagnostic: {authorization}"}}).encode())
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
                    data = {"choices": [], "usage": {"prompt_tokens": 9, "completion_tokens": 2, "total_tokens": 11,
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


class AssistantAdapterTest(unittest.TestCase):
    def setUp(self):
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

    def start_turn(self, provider, port, key="test-workspace-key"):
        profile = deepcopy(store.profile())
        endpoint = f"http://127.0.0.1:{port}/v1"
        profile["providers"]["flock"]["base_url"] = endpoint
        setting = patch.object(store, "profile", return_value=profile)
        setting.start()
        self.addCleanup(setting.stop)
        values = store.settings(self.root, "user", "lab")
        team, personal = values["workspace"]["values"], values["personal"]["values"]
        team["providers"][provider]["enabled"] = True
        if provider == "flock":
            # Even a stale or malformed saved setting cannot redirect the hosted credential.
            team["providers"]["flock"]["base_url"] = endpoint + "/workspace-override"
            team["providers"]["local"]["base_url"] = endpoint + "/local-override"
        else:
            team["providers"]["local"]["base_url"] = endpoint
        personal["models"]["chat"] = {"provider": provider, "model": "lab-test"}
        personal["max_output_tokens"] = 384
        return runner.start(tools.Caller(self.root, "user", "lab", True), self.sid, team, personal,
                            "chat", "Hello", None, key)

    def finish_turn(self, turn):
        turn.join(15)
        if turn.is_alive():
            turn.stop()
            turn.join(7)
            self.fail("The streaming adapter did not finish.")
        return conversations.read(self.root, "user", "lab", self.sid)[1]

    def test_hosted_sdk_factories_reach_their_transport_with_only_the_workspace_key(self):
        bundle = self.root / "runtime/dozo/assistant/runtime/dist/ra-worker.mjs"
        probe = self.root / "fetch-probe.mjs"
        probe.write_text("""
import { writeFileSync } from "node:fs";
globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const key = request.headers.get("x-api-key") ?? request.headers.get("x-goog-api-key")
        ?? request.headers.get("authorization");
    writeFileSync("request.json", JSON.stringify([new URL(request.url).hostname, key]));
    return new Response('{"error":{"message":"offline fixture"}}', {
        status: 401, headers: {"content-type": "application/json"}
    });
};
""" + f"await import({json.dumps(bundle.as_uri())});\n")
        request = self.root / "request.json"
        hosts = {"anthropic": "api.anthropic.com", "openai": "api.openai.com",
                 "google": "generativelanguage.googleapis.com", "openrouter": "openrouter.ai"}
        with patch.dict(os.environ, DOZO_RA_WORKER=str(probe)):
            for provider, host in hosts.items():
                with self.subTest(provider=provider):
                    # Exercise a catalog-enabled ID that the pinned SDK does not yet list.
                    request.unlink(missing_ok=True)
                    events = self.finish_turn(self.start_turn(provider, 0))
                    self.assertEqual(events[-1]["state"], "failed")
                    self.assertTrue(request.is_file(), events[-1])
                    hostname, key = json.loads(request.read_bytes())
                    self.assertEqual(hostname, host)
                    self.assertEqual(key.removeprefix("Bearer "), "test-workspace-key")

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
        for path, authorization, body in calls:
            self.assertEqual((path, authorization), ("/v1/chat/completions", "Bearer test-workspace-key"))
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
        with completion_server() as (port, calls):
            events = self.finish_turn(self.start_turn("flock", port, key=None))
        self.assertEqual(calls, [])
        self.assertEqual(events[-1]["state"], "failed")
        self.assertIn("No FLock key", events[-1]["error"])

    def test_flock_error_hides_upstream_body_in_transcript(self):
        with completion_server(reject_key=True) as (port, calls):
            events = self.finish_turn(self.start_turn("flock", port))
        self.assertEqual(len(calls), 1)
        self.assertEqual(events[-1]["state"], "failed")
        self.assertIn("401", events[-1]["error"])
        self.assertNotIn("private diagnostic", json.dumps(events))
        self.assertNotIn("test-workspace-key", json.dumps(events))


if __name__ == "__main__":
    unittest.main()
