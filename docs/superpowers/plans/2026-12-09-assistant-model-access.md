# Research assistant model access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** RA reaches models with a workspace API key, the operator's Claude Code or Codex plan, or an approved local server, with official efforts and windows, and the worker never holds a key.

**Architecture:** The gateway resolves each turn to a route (registry + live details), opens a one-turn route on a loopback relay, and hands the worker the relay base URL and a token. The relay forwards to the provider's fixed base URL with the key, to an approved local server, or to an in-process plan bridge that drives `claude -p` or `codex app-server`.

**Tech Stack:** Python 3 stdlib (`http.server`, `http.client`, `subprocess`, `threading`), pi 1.7.0 worker (Node 22.19+), React workbench.

**Spec:** `docs/superpowers/specs/2026-12-09-assistant-model-access-design.md`

## Global Constraints

- Official values only: a window, effort list or default the provider does not document is `null` / empty and shows "Unknown".
- Effort vocabulary, lowest first: `none, minimal, low, medium, high, xhigh, max, ultra, ultracode`. `ultracode` only on Claude Code models listing `xhigh`; `ultra` only from Codex's live list.
- No real keys in code or tests. Tests use loopback stub servers and fake CLIs on `DOZO_RA_TOOL_PATH`; never the owner's real Claude Code or Codex configuration.
- Nothing is committed unless Ray asks. Code, identifiers and UI text in English; both manual editions updated.
- A saved setting from an earlier version never fails to load or to start a turn.
- Run Python checks with `PYTHONPATH=$PWD python3 -m unittest …` from the worktree root.

## Review Focus

- Old personal row `{"thinking": "off", models: {...}}` with no `effort`: loads, saves again, and a turn on a model without `none` sends the official default.
- A worker request to the relay with a valid token but another model, another path, a query-only variant or `stream: false`: refused before any upstream connection.
- Upstream answers 302 to another host, or 401 with a body echoing the key: relay never follows, the transcript shows only "<Provider> returned HTTP 401.".
- An account not listed in `worker.plans.<engine>.accounts` choosing a plan (save or turn): refused, even as a workspace editor.
- A local server that is down, or answers `/models` but not `/api/tags`: settings still load; the model can still be typed.

---

### Task 1: Provider registry in the profile

**Files:** Create `dozo/assistant/registry.py`; modify `configs/assistant/assistant.json`; test `tests/test_assistant_registry.py`.

**Interfaces — Produces:**
- `EFFORTS: tuple[str, ...]`, `PLAN_MODES = ("ultra", "ultracode")`, `APIS`, `KINDS = ("hosted", "local", "plan")`.
- `providers() -> dict[str, dict]` (checked profile entries), `kind(provider: str) -> str`.
- `known(provider: str, model: str) -> dict | None` (`{id, name, window, input_max, efforts, effort_default, status, note}`).
- `options(provider: str, model: str, details: dict | None = None) -> dict` (live details over known; unknowns `None`/`[]`).
- `resolved_effort(choice: dict, opts: dict) -> str | None`.
- `key_headers(provider: str, key: str) -> dict[str, str]`.

- [ ] Test: profile check rejects an unordered effort list, a default not in its list, an unknown `run_api`/`key_header`; `known("anthropic","claude-opus-5-5")["window"] == 1000000`; `options` prefers details; `resolved_effort` keeps a listed level, falls back to the default, returns `None` when nothing is documented; `ultracode` appears only on Claude Code models with `xhigh`; `key_headers("flock","k") == {"x-litellm-api-key": "k"}`.
- [ ] Add `kind`, `base_url`, `run_api`, `key_header`, `known` (from SovBase `providers.json` and `claudeCode.ts`), `codex_windows`, providers `claude-code`/`codex`, `worker.plans`, LM Studio endpoint.
- [ ] Implement `registry.py`; run the test.

### Task 2: Settings shape and upgrade

**Files:** Modify `dozo/assistant/store.py`, `configs/assistant/assistant.json` (`personal_defaults` loses `thinking`; `workspace_defaults.providers` gains plans); test `tests/test_assistant_registry.py`.

**Interfaces — Produces:** `store.upgrade(scope: str, body: dict) -> dict`; personal choice `{provider, model, effort?, endpoint?}`; `store.plan_allowed(engine: str, user: str) -> bool`.

- [ ] Test: an old personal row with `thinking: "medium"` reads as `models.chat.effort == "medium"`; `"off"` reads as `"none"`; an old workspace row without plan providers reads with defaults; save refuses `endpoint` on a hosted provider, an endpoint outside `local_endpoints`, an unknown effort, a plan for an unlisted account.
- [ ] Implement `upgrade` (called from `_view`), the new `_model`, plan access in `save_batch`.

### Task 3: Catalog details and key headers

**Files:** Modify `dozo/assistant/model_catalog.py`, `store.refresh_catalog`/`provider_catalogs`; test `tests/test_assistant_catalog.py`.

**Interfaces — Produces:** `model_catalog.fetch(provider, key, profile, details: dict | None = None) -> list[str]` filling `details[id]` with `{name?, window?, efforts?, effort_default?, status?}` for Anthropic and OpenRouter; catalogs expose `details`.

- [ ] Test: Anthropic page with `max_input_tokens` and `capabilities.effort.high.supported` yields details; FLock request carries `x-litellm-api-key`; OpenRouter `reasoning.supported_efforts`.
- [ ] Implement; keep `fetch(provider, *_)` patches working.

### Task 4: Loopback relay

**Files:** Create `dozo/assistant/relay.py`; test `tests/test_assistant_relay.py`.

**Interfaces — Produces:** `Route(provider, label, api, model, upstream, headers, plan=None, effort=None)`; `open(route: Route) -> tuple[str, str]` (worker base URL for the API, token); `close(token: str) -> None`. Worker bases: Anthropic `http://127.0.0.1:P`, Google `http://127.0.0.1:P/v1beta`, others `http://127.0.0.1:P/v1`.

- [ ] Tests (stub upstream): forwards body and only allowed headers plus the key; refuses bad token, path, model, non-stream; does not follow 302; sanitizes 401 body; closed route refuses; streams chunks as they arrive.
- [ ] Implement with `ThreadingHTTPServer` on `127.0.0.1:0`, `http.client` upstream, no redirects.

### Task 5: Plan bridge

**Files:** Create `dozo/assistant/plans/{__init__,protocol,cli,claude_code,codex}.py`; test `tests/test_assistant_plans.py` with fake `claude`/`codex` scripts.

**Interfaces — Produces:** `plans.ENGINES`; `plans.status(engine) -> {installed, version, sign_in}`; `plans.models(engine) -> list[dict]`; `plans.decide(engine, body: dict, effort: str | None, cancelled: threading.Event, workdir: Path) -> tuple[Decision, dict | None]`; `protocol.completion_stream(decision, model, usage) -> str`; `protocol.error_event(message) -> str`.

- [ ] Tests: Claude Code args carry `--model` and `--effort ultracode`, drop `CLAUDE_CODE_EFFORT_LEVEL`, refuse `ultracode` on a model without `xhigh`; JSON result parsed into reply and tool calls; signed-out detection; Codex fake app-server: `model/list` efforts, `turn/start` effort, decision, thread reuse; unknown tool names dropped.
- [ ] Port SovBase `protocol.ts`, `claude.ts`, `codex.ts` (no computer use).

### Task 6: Local server detection

**Files:** Create `dozo/assistant/local_servers.py`; test `tests/test_assistant_local.py`.

**Interfaces — Produces:** `scan(endpoints: list[str], key_for) -> list[dict]` (`{endpoint, kind, running, models: [{id, window, efforts, effort_default}], error}`); `describe(endpoint, model, key) -> dict | None`.

- [ ] Tests with stub Ollama, LM Studio and plain servers: kinds, `/api/ps` window over `num_ctx`, Ollama `thinking.values`, LM Studio loaded context, down server reported, key sent only to its endpoint.

### Task 7: Turn routes, runner and worker

**Files:** Create `dozo/assistant/routes.py`; modify `runner.py`, `runtime/ra-worker.mjs`, `web/ra_api.py`; tests `tests/test_assistant_runtime.py`, `web/tests/test_ra_api.py`.

**Interfaces — Consumes:** Tasks 1–6. **Produces:** `routes.turn(root, user, workspace, place, *, scripted=False) -> tuple[dict, dict, ModelRoute]`; `runner.start(caller, sid, team, personal, place, text, context, route)`; worker `init.model = {provider, model, kind, api, base_url, effort, window}`.

- [ ] Tests: compiled worker reaches the relay with the token and the stub upstream receives the workspace key and the resolved effort; local and FLock routes; plan route via fake CLI end to end; key never in events or worker stdin.
- [ ] Implement; `npm --prefix dozo/assistant/runtime run build`.

### Task 8: HTTP sources and settings UI

**Files:** Modify `web/ra_api.py` (`GET /api/ra/sources`, registry in settings), `workbench/src/assistant/raApi.ts`, `AssistantSettings.tsx`, `assistant.css`, `workbench/tests/assistant.mjs`.

- [ ] Plan cards (operator, installed, signed in, available to you, workspace switch), local server list, per-place model with window and effort.
- [ ] `npm --prefix workbench run build`; browser fixture passes.

### Task 9: Manuals and verification

**Files:** `docs/research-assistant.{en,zh-CN}.md`, `docs/configuration.{en,zh-CN}.md`, regenerated `docs/deployment-guide.en.md`.

- [ ] `make check`, `make lint`, `make test-python`, `make test-browser`; report skips with their environment.
