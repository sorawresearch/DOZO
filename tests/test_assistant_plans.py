"""The plan bridge must drive Claude Code and Codex as one structured decision, with only RA's tools and levels.

Fake ``claude`` and ``codex`` scripts on ``DOZO_RA_TOOL_PATH`` stand in for the operator's tools; the real ones are
never found or run.
"""
from copy import deepcopy
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import threading
import time
import unittest
from unittest.mock import patch

from dozo.assistant import plans, store
from dozo.assistant.plans import claude_code, protocol

FAKE_CLAUDE = r'''#!@PYTHON@
import json, os, sys, time
here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
keys = ("CLAUDE_CODE_EFFORT_LEVEL", "ANTHROPIC_API_KEY", "DOZO_SECRET", "CLAUDECODE", "HOME", "PATH")
record = {"argv": args, "cwd": os.getcwd(), "pid": os.getpid(),
          "env": {key: os.environ[key] for key in keys if key in os.environ}}
if args == ["--version"]:
    print("9.9.9 (Claude Code)")
elif args[:2] == ["auth", "status"]:
    signed_out = os.path.exists(os.path.join(here, "signed-out"))
    print(json.dumps({"loggedIn": False} if signed_out else {"loggedIn": True, "authMethod": "claude.ai"}))
else:
    record["stdin"] = sys.stdin.read()
with open(os.path.join(here, "claude-calls.jsonl"), "a") as log:
    log.write(json.dumps(record) + "\n")
if "stdin" in record:
    if os.path.exists(os.path.join(here, "sleep")):
        time.sleep(30)
    with open(os.path.join(here, "claude-result.json")) as result:
        sys.stdout.write(result.read())
'''

FAKE_CODEX = r'''#!@PYTHON@
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]

def log(entry):
    with open(os.path.join(here, "codex-log.jsonl"), "a") as out:
        out.write(json.dumps(entry) + "\n")

if args == ["--version"]:
    print("codex-cli 9.9.9")
    sys.exit(0)
if args[:2] == ["login", "status"]:
    print("Logged in using ChatGPT", file=sys.stderr)
    sys.exit(0)
if not args or args[-1] != "app-server":
    sys.exit(2)
log({"argv": args, "cwd": os.getcwd(),
     "env": {key: os.environ[key] for key in ("OPENAI_API_KEY", "HOME") if key in os.environ}})

def efforts(*levels):
    return [{"reasoningEffort": level} for level in levels]

MODELS = [
    {"id": "gpt-6.2-sol", "displayName": "GPT-6.2 Sol", "isDefault": True, "hidden": False,
     "supportedReasoningEfforts": efforts("low", "medium", "high", "xhigh", "ultra"), "defaultReasoningEffort": "medium"},
    {"id": "gpt-5.5", "displayName": "GPT-5.5", "isDefault": False,
     "supportedReasoningEfforts": efforts("low", "medium", "high"), "defaultReasoningEffort": "persistent"},
    {"id": "gpt-hidden", "displayName": "Hidden", "hidden": True, "supportedReasoningEfforts": efforts("low")},
    {"id": "gpt-next", "displayName": "", "supportedReasoningEfforts": ["low", "ultracode", "persistent"],
     "defaultReasoningEffort": "low"},
]

def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()

threads = turns = 0
for line in sys.stdin:
    message = json.loads(line)
    log(message)
    method, ident = message.get("method"), message.get("id")
    if method is None or ident is None:
        continue
    if method == "initialize":
        send({"id": ident, "result": {"userAgent": "fake"}})
    elif method == "config/read":
        send({"id": ident, "result": {"config": {"mcp_servers": {"docs": {"command": "docs-mcp"}},
                                                 "plugins": {"github@openai-curated": {"enabled": True}}}}})
    elif method == "model/list":
        send({"id": ident, "result": {"data": MODELS}})
    elif method == "thread/start":
        threads += 1
        send({"id": ident, "result": {"thread": {"id": "thread-%d" % threads}}})
    elif method == "turn/start":
        turns += 1
        turn, thread = "turn-%d" % turns, message["params"]["threadId"]
        if os.path.exists(os.path.join(here, "crash")):
            print("fatal: the fake app-server crashed", file=sys.stderr)
            sys.exit(3)
        if os.path.exists(os.path.join(here, "hang")):
            send({"id": ident, "result": {"turn": {"id": turn}}})
            continue
        with open(os.path.join(here, "codex-answer.json")) as answer:
            text = answer.read()
        # An event before the response that names the turn, and a request DOZO must refuse.
        send({"method": "item/completed", "params": {"threadId": thread, "turnId": turn,
              "item": {"type": "agentMessage", "text": text, "phase": "final_answer"}}})
        send({"id": "approval-1", "method": "item/commandExecution/requestApproval", "params": {"threadId": thread}})
        send({"id": ident, "result": {"turn": {"id": turn}}})
        send({"method": "thread/tokenUsage/updated", "params": {"threadId": thread, "turnId": turn,
              "tokenUsage": {"last": {"inputTokens": 120, "outputTokens": 30}}}})
        send({"method": "turn/completed", "params": {"threadId": thread, "turn": {"id": turn, "status": "completed"}}})
    elif method == "turn/interrupt":
        send({"id": ident, "result": {}})
    else:
        send({"id": ident, "error": {"code": -32601, "message": "unknown method"}})
'''

TOOLS = [
    {"type": "function", "function": {"name": "runs_list", "description": "List runs.",
                                      "parameters": {"type": "object", "properties": {"limit": {"type": "integer"}}}}},
    {"type": "function", "function": {"name": "run_detail", "description": "One run.", "parameters": {"type": "object"}}},
]
FIRST = [{"role": "system", "content": "Name the split."}, {"role": "user", "content": "Which runs finished?"}]
CLAUDE_RESULT = {
    "type": "result", "subtype": "success", "is_error": False, "result": "",
    "structured_output": {"reply": "Checking.", "tool_calls": [
        {"name": "runs_list", "arguments": "{\"limit\": 5}"},
        {"name": "rm_rf", "arguments": "{}"},
        {"name": "run_detail", "arguments": "not json"}]},
    "usage": {"input_tokens": 10, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 5,
              "output_tokens": 7},
}


def body(model, messages=FIRST):
    return {"model": model, "messages": deepcopy(messages), "tools": deepcopy(TOOLS)}


def wait_for(predicate, timeout=3):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


class PlansTest(unittest.TestCase):
    def setUp(self):
        self.bin = Path(self.enterContext(TemporaryDirectory()))
        self.home = Path(self.enterContext(TemporaryDirectory()))
        self.work = Path(self.enterContext(TemporaryDirectory()))
        for name, source in (("claude", FAKE_CLAUDE), ("codex", FAKE_CODEX)):
            path = self.bin / name
            path.write_text(source.replace("@PYTHON@", sys.executable))
            path.chmod(0o755)
        self.claude_result(CLAUDE_RESULT)
        self.enterContext(patch.dict(os.environ, {
            "DOZO_RA_TOOL_PATH": str(self.bin), "HOME": str(self.home), "ANTHROPIC_API_KEY": "sk-ant-secret",
            "OPENAI_API_KEY": "sk-openai-secret", "DOZO_SECRET": "s3cret", "CLAUDE_CODE_EFFORT_LEVEL": "low",
            "CLAUDECODE": "1"}))
        self.profile = deepcopy(store.profile())
        self.enterContext(patch.object(store, "profile", return_value=self.profile))
        plans.clear_cache()
        self.addCleanup(plans.clear_cache)
        self.addCleanup(plans.close)

    # ----- helpers -----

    def claude_result(self, value):
        (self.bin / "claude-result.json").write_text(value if isinstance(value, str) else json.dumps(value))

    def codex_answer(self, value):
        (self.bin / "codex-answer.json").write_text(json.dumps(value))

    def claude_calls(self):
        path = self.bin / "claude-calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def codex_log(self):
        path = self.bin / "codex-log.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def codex_requests(self, method):
        return [entry["params"] for entry in self.codex_log() if entry.get("method") == method]

    # ----- finding the tools -----

    def test_find_searches_only_the_tool_path(self):
        self.assertEqual(plans.find("claude-code"), str(self.bin / "claude"))
        self.assertEqual(plans.find("codex"), str(self.bin / "codex"))
        with patch.dict(os.environ, {"DOZO_RA_TOOL_PATH": ""}):
            self.assertIsNone(plans.find("claude-code"))
            self.assertIsNone(plans.find("codex"))
            self.assertEqual(plans.status("codex"), {"installed": False, "version": None, "sign_in": None})
            with self.assertRaisesRegex(plans.PlanError, "isn't installed"):
                plans.models("codex")
            # The operator may name the command by its absolute path.
            self.profile["worker"]["plans"]["codex"]["command"] = str(self.bin / "codex")
            self.assertEqual(plans.find("codex"), str(self.bin / "codex"))
        with self.assertRaises(plans.PlanError):
            plans.find("gemini")

    def test_status_reports_version_and_sign_in(self):
        self.assertEqual(plans.status("claude-code"),
                         {"installed": True, "version": "9.9.9 (Claude Code)", "sign_in": "claude"})
        self.assertEqual(plans.status("codex"), {"installed": True, "version": "codex-cli 9.9.9", "sign_in": "chatgpt"})
        calls = self.claude_calls()
        self.assertEqual(sorted(call["argv"] for call in calls), [["--version"], ["auth", "status"]])
        for call in calls:
            self.assertNotEqual(os.path.realpath(call["cwd"]), os.path.realpath(os.getcwd()))
            self.assertEqual(call["env"]["HOME"], str(self.home))
            self.assertTrue(call["env"]["PATH"].startswith(str(self.bin) + os.pathsep))
            for secret in ("ANTHROPIC_API_KEY", "DOZO_SECRET", "CLAUDE_CODE_EFFORT_LEVEL", "CLAUDECODE"):
                self.assertNotIn(secret, call["env"])
        # A sign-in counts for a minute; a signed-out answer is asked again on the next call.
        (self.bin / "signed-out").touch()
        self.assertEqual(plans.status("claude-code")["sign_in"], "claude")
        plans.clear_cache()
        self.assertEqual(plans.status("claude-code")["sign_in"], "signed-out")
        (self.bin / "signed-out").unlink()
        self.assertEqual(plans.status("claude-code")["sign_in"], "claude")

    def test_allowed_needs_an_exact_listed_account(self):
        root = self.work
        self.assertFalse(plans.allowed(root, "claude-code", "researcher"))
        self.profile["worker"]["plans"]["codex"]["accounts"] = ["researcher"]
        self.assertTrue(plans.allowed(root, "codex", "researcher"))
        for user in ("Researcher", "researcher ", "", None):
            self.assertFalse(plans.allowed(root, "codex", user))
        self.assertFalse(plans.allowed(root, "claude-code", "researcher"))
        self.assertFalse(plans.allowed(root, "gemini", "researcher"))
        store.save_plan_access(root, store.plan_access(root)["revision"], "claude-code", ["researcher"])
        self.assertTrue(plans.allowed(root, "claude-code", "researcher"))

    # ----- Claude Code -----

    def test_claude_code_models_come_from_the_registry(self):
        listed = plans.models("claude-code")
        known = self.profile["providers"]["claude-code"]["known"]
        self.assertEqual([m["id"] for m in listed], [m["id"] for m in known])
        self.assertEqual([m["id"] for m in listed if m["default"]], ["claude-opus-5-5"])
        by_id = {m["id"]: m for m in listed}
        self.assertEqual(by_id["claude-opus-5-5"]["efforts"], ["low", "medium", "high", "xhigh", "max", "ultracode"])
        self.assertEqual(by_id["claude-opus-4-6"]["efforts"], ["low", "medium", "high", "max"])
        self.assertIn("usage credits", by_id["claude-fable-5-2"]["note"])
        self.assertEqual(set(listed[0]), {"id", "name", "window", "efforts", "effort_default", "status", "note",
                                          "default"})

    def test_claude_code_runs_print_mode_with_the_listed_effort(self):
        decision, usage = plans.decide("claude-code", body("claude-opus-5-5"), "ultracode", threading.Event(),
                                       self.work)
        call = self.claude_calls()[-1]
        argv = call["argv"]
        self.assertEqual(argv[:4], ["-p", "--output-format", "json", "--json-schema"])
        schema = json.loads(argv[4])
        self.assertEqual(schema["properties"]["tool_calls"]["items"]["properties"]["name"]["enum"],
                         ["runs_list", "run_detail"])
        self.assertEqual(argv[5:12], ["--tools", "", "--strict-mcp-config", "--setting-sources", "",
                                      "--no-session-persistence", "--system-prompt"])
        self.assertIn("DOZO runs the tools; you only decide.", argv[12])
        self.assertIn("# RA tools\n", argv[12])
        self.assertIn("# RA's instructions\nName the split.", argv[12])
        self.assertEqual(argv[13:], ["--model", "claude-opus-5-5", "--effort", "ultracode"])
        self.assertTrue(call["stdin"].startswith("## Researcher\nWhich runs finished?"))
        self.assertTrue(call["stdin"].endswith(protocol.REMINDER))
        self.assertEqual(os.path.realpath(call["cwd"]), os.path.realpath(self.work))
        for secret in ("CLAUDE_CODE_EFFORT_LEVEL", "ANTHROPIC_API_KEY", "DOZO_SECRET", "CLAUDECODE"):
            self.assertNotIn(secret, call["env"])
        self.assertEqual(decision, protocol.Decision("Checking.", [{"name": "runs_list", "arguments": '{"limit":5}'},
                                                                   {"name": "run_detail", "arguments": "{}"}]))
        self.assertEqual(usage, {"input": 115, "output": 7})

    def test_claude_code_drops_an_effort_the_model_does_not_list(self):
        for effort in ("ultracode", "xhigh", "ultra"):
            plans.decide("claude-code", body("claude-opus-4-6"), effort, threading.Event(), self.work)
            self.assertNotIn("--effort", self.claude_calls()[-1]["argv"])
        plans.decide("claude-code", body("claude-opus-4-6"), "max", threading.Event(), self.work)
        self.assertEqual(self.claude_calls()[-1]["argv"][-4:], ["--model", "claude-opus-4-6", "--effort", "max"])
        self.assertEqual(plans.effort_for("claude-code", "claude-opus-5-5", "ultracode"), "ultracode")
        self.assertIsNone(plans.effort_for("claude-code", "claude-unlisted", "high"))
        self.assertIsNone(plans.effort_for("claude-code", "claude-opus-5-5", None))
        self.assertIsNone(plans.effort_for("claude-code", "claude-opus-5-5", "extreme"))

    def test_env_for_drops_an_inherited_effort_only_when_one_is_passed(self):
        env = {"CLAUDE_CODE_EFFORT_LEVEL": "low", "HOME": "/home/researcher"}
        self.assertEqual(claude_code.env_for(env, "high"), {"HOME": "/home/researcher"})
        self.assertIs(claude_code.env_for(env, None), env)

    def test_claude_code_errors_are_plan_errors(self):
        self.claude_result({"type": "result", "is_error": True, "result": "Invalid API key · Please run /login"})
        with self.assertRaisesRegex(plans.PlanError, "isn't signed in: .*Sign in again .*`claude auth login`"):
            plans.decide("claude-code", body("claude-opus-5-5"), None, threading.Event(), self.work)
        self.claude_result("Starting\nError: the session broke\n")
        with self.assertRaisesRegex(plans.PlanError, "^Error: the session broke$"):
            plans.decide("claude-code", body("claude-opus-5-5"), None, threading.Event(), self.work)
        for model in ("", "../etc/passwd", "claude opus", "x" * 161):
            with self.assertRaisesRegex(plans.PlanError, "^Choose one of Claude Code's models\\.$"):
                plans.decide("claude-code", body(model), None, threading.Event(), self.work)
        with patch.dict(os.environ, {"DOZO_RA_TOOL_PATH": ""}):
            with self.assertRaisesRegex(plans.PlanError, "Claude Code isn't installed"):
                plans.decide("claude-code", body("claude-opus-5-5"), None, threading.Event(), self.work)

    def test_cancel_stops_claude_code(self):
        (self.bin / "sleep").touch()
        cancelled = threading.Event()

        def cancel_once_running():
            wait_for(lambda: any("stdin" in call for call in self.claude_calls()), timeout=10)
            cancelled.set()

        threading.Thread(target=cancel_once_running, daemon=True).start()
        with self.assertRaisesRegex(plans.PlanError, "^The run was stopped\\.$"):
            plans.decide("claude-code", body("claude-opus-5-5"), None, cancelled, self.work)
        stopped = time.monotonic()
        with self.assertRaisesRegex(plans.PlanError, "^The run was stopped\\.$"):
            plans.decide("claude-code", body("claude-opus-5-5"), None, cancelled, self.work)
        self.assertLess(time.monotonic() - stopped, 1)
        with self.assertRaises(ProcessLookupError):
            os.kill(self.claude_calls()[-1]["pid"], 0)

    def test_cancel_returns_promptly(self):
        (self.bin / "sleep").touch()
        cancelled = threading.Event()
        threading.Timer(0.5, cancelled.set).start()
        started = time.monotonic()
        with self.assertRaisesRegex(plans.PlanError, "^The run was stopped\\.$"):
            plans.decide("claude-code", body("claude-opus-5-5"), None, cancelled, self.work)
        self.assertLess(time.monotonic() - started, 2.5)

    # ----- Codex -----

    def test_codex_models_come_from_the_live_list(self):
        listed = plans.models("codex")
        self.assertEqual([m["id"] for m in listed], ["gpt-6.2-sol", "gpt-5.5", "gpt-next"])
        self.assertEqual(listed[0], {"id": "gpt-6.2-sol", "name": "GPT-6.2 Sol", "window": 500000,
                                     "efforts": ["low", "medium", "high", "xhigh", "ultra"], "effort_default": "medium",
                                     "status": None, "note": None, "default": True})
        self.assertEqual((listed[1]["window"], listed[1]["effort_default"], listed[1]["default"]), (272000, None, False))
        self.assertEqual((listed[2]["name"], listed[2]["window"], listed[2]["efforts"]), ("gpt-next", None, ["low"]))
        plans.models("codex")
        self.assertEqual(len(self.codex_requests("model/list")), 1)
        start = self.codex_log()[0]
        self.assertEqual(start["argv"][-1], "app-server")
        settings = [start["argv"][i + 1] for i, arg in enumerate(start["argv"]) if arg == "-c"]
        for setting in ('web_search="disabled"', "project_doc_max_bytes=0", "notify=[]", "features.shell_tool=false",
                        "features.unified_exec=false", "features.plugins=false", "features.computer_use=false"):
            self.assertIn(setting, settings)
        self.assertEqual(start["env"], {"HOME": str(self.home)})
        initialize = self.codex_requests("initialize")[0]
        self.assertEqual(initialize["clientInfo"]["name"], "dozo")

    def test_codex_decides_and_continues_its_thread(self):
        self.codex_answer({"reply": "", "tool_calls": [{"name": "runs_list", "arguments": "{\"limit\": 5}"},
                                                       {"name": "shell", "arguments": "{}"}]})
        decision, usage = plans.decide("codex", body("gpt-6.2-sol"), "ultra", threading.Event(), self.work)
        self.assertEqual(decision, protocol.Decision("", [{"name": "runs_list", "arguments": '{"limit":5}'}]))
        self.assertEqual(usage, {"input": 120, "output": 30})
        [thread] = self.codex_requests("thread/start")
        self.assertEqual((thread["sandbox"], thread["approvalPolicy"], thread["ephemeral"], thread["serviceName"]),
                         ("read-only", "never", True, "dozo"))
        self.assertEqual(thread["cwd"], str(self.work))
        self.assertIs(thread["config"]["mcp_servers.docs.enabled"], False)
        self.assertIs(thread["config"]["features.shell_tool"], False)
        self.assertIn("# RA's instructions\nName the split.", thread["baseInstructions"])
        [turn] = self.codex_requests("turn/start")
        self.assertEqual((turn["threadId"], turn["model"], turn["effort"]), ("thread-1", "gpt-6.2-sol", "ultra"))
        self.assertEqual(turn["outputSchema"]["properties"]["tool_calls"]["items"]["properties"]["name"]["enum"],
                         ["runs_list", "run_detail"])
        self.assertEqual(turn["disabledPluginIds"], ["github@openai-curated"])
        self.assertIn("## Researcher\nWhich runs finished?", turn["input"][0]["text"])
        self.assertTrue(wait_for(lambda: any(e.get("id") == "approval-1" for e in self.codex_log())))
        [refusal] = [e for e in self.codex_log() if e.get("id") == "approval-1"]
        self.assertEqual(refusal["error"], {"code": -32601, "message": "DOZO does not grant this from the assistant."})

        # The worker sends the conversation back with the tool result: the same thread continues.
        self.codex_answer({"reply": "Two runs finished.", "tool_calls": []})
        second = FIRST + [
            {"role": "assistant", "content": None, "tool_calls": [
                {"id": "call_abc", "type": "function", "function": {"name": "runs_list", "arguments": '{"limit": 5}'}}]},
            {"role": "tool", "tool_call_id": "call_abc", "content": "run-1, run-2"}]
        decision, _ = plans.decide("codex", body("gpt-6.2-sol", second), "ultra", threading.Event(), self.work)
        self.assertEqual(decision, protocol.Decision("Two runs finished.", []))
        self.assertEqual(len(self.codex_requests("thread/start")), 1)
        turns = self.codex_requests("turn/start")
        self.assertEqual([t["threadId"] for t in turns], ["thread-1", "thread-1"])
        self.assertIn("## Result of runs_list (call call_abc)\nrun-1, run-2", turns[1]["input"][0]["text"])
        self.assertNotIn("Which runs finished?", turns[1]["input"][0]["text"])

        # A new conversation starts a new thread.
        plans.decide("codex", body("gpt-6.2-sol", [{"role": "user", "content": "Hello"}]), None, threading.Event(),
                     self.work)
        self.assertEqual(len(self.codex_requests("thread/start")), 2)

    def test_codex_sends_only_an_effort_the_model_lists(self):
        self.codex_answer({"reply": "Hi.", "tool_calls": []})
        plans.decide("codex", body("gpt-5.5"), "xhigh", threading.Event(), self.work)
        self.assertNotIn("effort", self.codex_requests("turn/start")[-1])
        plans.decide("codex", body("gpt-5.5"), "high", threading.Event(), self.work)
        self.assertEqual(self.codex_requests("turn/start")[-1]["effort"], "high")
        self.assertIsNone(plans.effort_for("codex", "gpt-6.2-sol", "ultracode"))
        self.assertEqual(plans.effort_for("codex", "gpt-unlisted", "high"), "high")

    def test_cancel_interrupts_the_codex_turn(self):
        (self.bin / "hang").touch()
        cancelled = threading.Event()

        def cancel_once_running():
            wait_for(lambda: self.codex_requests("turn/start"), timeout=10)
            time.sleep(0.2)
            cancelled.set()

        threading.Thread(target=cancel_once_running, daemon=True).start()
        with self.assertRaisesRegex(plans.PlanError, "^The run was stopped\\.$"):
            plans.decide("codex", body("gpt-6.2-sol"), None, cancelled, self.work)
        self.assertTrue(wait_for(lambda: self.codex_requests("turn/interrupt")))
        self.assertEqual(self.codex_requests("turn/interrupt"), [{"threadId": "thread-1", "turnId": "turn-1"}])

    def test_codex_restarts_after_it_stops(self):
        (self.bin / "crash").touch()
        with self.assertRaisesRegex(plans.PlanError, "^Codex stopped\\. fatal: the fake app-server crashed$"):
            plans.decide("codex", body("gpt-6.2-sol"), None, threading.Event(), self.work)
        (self.bin / "crash").unlink()
        self.codex_answer({"reply": "Back.", "tool_calls": []})
        decision, _ = plans.decide("codex", body("gpt-6.2-sol"), None, threading.Event(), self.work)
        self.assertEqual(decision.reply, "Back.")
        self.assertEqual(len([entry for entry in self.codex_log() if "argv" in entry]), 2)


class ProtocolTest(unittest.TestCase):
    def test_completion_stream_carries_tool_calls_and_usage(self):
        decision = protocol.Decision("Looking.", [{"name": "runs_list", "arguments": '{"limit":5}'}])
        text = protocol.completion_stream(decision, "gpt-6.2-sol", {"input": 120, "output": 30})
        self.assertTrue(text.endswith("\n\ndata: [DONE]\n\n"))
        events = [event for event in text.split("\n\n") if event]
        self.assertTrue(all(event.startswith("data: ") for event in events))
        chunks = [json.loads(event[len("data: "):]) for event in events[:-1]]
        self.assertEqual({(c["object"], c["model"], c["id"]) for c in chunks},
                         {("chat.completion.chunk", "gpt-6.2-sol", chunks[0]["id"])})
        self.assertEqual(chunks[0]["choices"][0]["delta"], {"role": "assistant", "content": ""})
        self.assertEqual(chunks[1]["choices"][0]["delta"], {"content": "Looking."})
        [call] = chunks[2]["choices"][0]["delta"]["tool_calls"]
        self.assertEqual((call["index"], call["type"], call["function"]),
                         (0, "function", {"name": "runs_list", "arguments": '{"limit":5}'}))
        self.assertTrue(call["id"].startswith("call_"))
        self.assertEqual(chunks[3]["choices"], [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}])
        self.assertEqual((chunks[4]["choices"], chunks[4]["usage"]),
                         ([], {"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150}))
        plain = protocol.completion_stream(protocol.Decision("Done.", []), "m", None)
        self.assertIn('"finish_reason":"stop"', plain)
        self.assertNotIn("usage", plain)

    def test_error_event_shape(self):
        self.assertEqual(protocol.error_event("Codex stopped."),
                         'data: {"error":{"message":"Codex stopped.","type":"plan_error"}}\n\ndata: [DONE]\n\n')

    def test_transcript_names_tools_from_earlier_turns(self):
        earlier = [{"role": "assistant", "tool_calls": [{"id": "c1", "function": {"name": "runs_list",
                                                                                 "arguments": "{}"}}]}]
        result = {"role": "tool", "tool_call_id": "c1",
                  "content": [{"type": "text", "text": "ok"}, {"type": "image_url", "image_url": {"url": "data:"}}]}
        self.assertEqual(protocol.transcript([result], earlier), "## Result of runs_list (call c1)\nok\n" + protocol.IMAGE)
        self.assertEqual(protocol.transcript([{"role": "tool", "tool_call_id": "c9", "content": "x"}]),
                         "## Result of a tool (call c9)\nx")

    def test_prefix_keys_ignore_call_ids_and_spelling(self):
        def turn(ident, arguments, content):
            return [{"role": "assistant", "content": content,
                     "tool_calls": [{"id": ident, "function": {"name": "f", "arguments": arguments}}]}]
        keys = protocol.prefix_keys("seed", turn("a", '{"n": 1.0}', ""))
        self.assertEqual(keys, protocol.prefix_keys("seed", turn("b", '{"n":1}', None)))
        self.assertNotEqual(keys, protocol.prefix_keys("other", turn("a", '{"n": 1.0}', "")))
        self.assertNotEqual(keys, protocol.prefix_keys("seed", turn("a", '{"n": 2}', "")))

    def test_parse_decision_reads_fenced_json_and_plain_text(self):
        tools = protocol.tool_specs(TOOLS)
        fenced = '```json\n{"reply": "", "tool_calls": [{"name": "run_detail", "arguments": "[1]"}]}\n```'
        self.assertEqual(protocol.parse_decision(fenced, tools),
                         protocol.Decision("", [{"name": "run_detail", "arguments": "{}"}]))
        self.assertEqual(protocol.parse_decision("  Just words. ", tools), protocol.Decision("Just words.", []))
        self.assertEqual(protocol.tool_specs([{"function": {"name": "bad name"}}, {"function": {"name": "ok"}}]),
                         [{"name": "ok", "description": "", "parameters": {"type": "object"}}])
        self.assertIn("None in this conversation", protocol.instructions("", []))
        self.assertIn("Help the researcher with their DOZO workspace.", protocol.instructions(" ", []))


if __name__ == "__main__":
    unittest.main()
