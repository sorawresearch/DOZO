# Research assistant model access: API keys, subscription plans and local servers

Status: approved by Ray on 2026-12-09 (approach A). Worktree `claude/determined-nash-4f685c`, based on `main` at f0bd858a.
Reference design: SovBase's model picker (`docs/superpowers/specs/2026-12-09-picker-official-options-design.md` in
SovBase), whose official provider facts were verified on 2026-12-09.

## 1. Intent

Ray asked for the research assistant (RA) to reach language models the way SovBase's assistant does: with a provider
API key, through his own Claude Code or Codex subscription, and through a local model server (Ollama, LM Studio or any
OpenAI-compatible server). Every option shown must follow the provider's official documentation.

## 2. What exists today

- `web/ra_api.py` serves settings, keys and turns. `dozo/assistant/store.py` keeps workspace and personal settings and
  `var/dozo/ra/keys.json` (mode 0600) with one key per provider per workspace.
- `dozo/assistant/runner.py` starts one Node worker per turn (`runtime/ra-worker.mjs`, pi 1.7.0) and writes the model,
  the workspace key and the tools to its stdin as JSON.
- Providers come from `configs/assistant/assistant.json`: Anthropic (pi's native Messages), OpenAI (pi's Responses),
  Google (pi's native Gemini API), OpenRouter, FLock (Chat Completions) and Local (one server URL from
  `worker.local_endpoints`, model ID typed by hand).
- The personal `thinking` setting is one level (off, low, medium or high) for every model. Windows are not shown.
- No subscription plan, no local server detection.

## 3. Goals, non-goals, anti-goals

Goals

1. Workspace API keys keep working, and each model offers its official effort levels (up to `xhigh` and `max`) and
   shows its official context window. A value the provider does not document shows as "Unknown" and is never preset.
2. A member the deployment operator names can use the Claude Code or Codex subscription signed in on the Simulation
   Computer, with the plan's official models and efforts (Claude Code `ultracode` only on models with `xhigh`; Codex
   `ultra` where its live list offers it).
3. RA detects the approved local servers, lists their models and reads the window and effort levels a server
   officially reports (Ollama, LM Studio). Any other OpenAI-compatible server lists its model IDs.
4. The Node worker never holds a provider key. A key travels only to its provider's fixed base URL.
5. Settings saved by earlier versions keep working and resolve to official values.

Non-goals

- Context-window choices. Windows are shown, not chosen; RA has no context compaction that would use one.
- Codex computer use, Claude Code fast mode, speed tiers, reasoning summaries.
- Signing in to a plan from the browser. The operator signs in on the host with the tool's own command.
- New hosted providers.

Anti-goals

- A browser user making the gateway connect to an address the operator did not approve.
- One member's subscription shared by a whole workspace.
- An effort level, window or default that the provider does not document.
- A provider key or upstream error body in a transcript, a log line, a worker's stdin or its environment.

## 4. Approaches considered

| Approach | Trade-off | Decision |
| --- | --- | --- |
| **A. The gateway owns model access.** Registry, per-turn relay, plan bridge (ported to Python) and local detection live in the gateway. The worker gets a one-turn token. | Ports about 600 lines of SovBase TypeScript to Python. Keeps one trust boundary, matches "the gateway owns policy and storage", tests run under `unittest` with fake CLIs. | **Chosen by Ray.** |
| B. Port SovBase's TypeScript into the worker. | Reuses the most code, but the worker restarts every turn (Codex threads cannot continue), needs HOME and CLI credentials in its environment, and still holds keys. | Rejected. |
| C. Add plans and detection only. | Cheapest. No official efforts or windows, no key hardening. | Rejected. |

## 5. Design

### 5.1 Provider registry (profile)

`configs/assistant/assistant.json` provider entries gain:

| Field | Meaning |
| --- | --- |
| `kind` | `hosted`, `local` or `plan`. |
| `base_url` | Hosted only. The fixed upstream base the relay calls (Anthropic `https://api.anthropic.com/v1`, OpenAI `https://api.openai.com/v1`, Google `https://generativelanguage.googleapis.com/v1beta`, OpenRouter `https://openrouter.ai/api/v1`, FLock `https://api.flock.io/v1`). |
| `run_api` | `anthropic-messages`, `openai-responses`, `google-generative-ai` or `openai-completions`. |
| `key_header` | `x-api-key` (Anthropic), `x-goog-api-key` (Google), `x-litellm-api-key` (FLock, its documented header) or `authorization` (Bearer). The catalog fetch uses the same header. |
| `known` | Official per-model facts: `id`, `name`, `window`, optional `input_max`, `efforts` (lowest first), `effort_default`, optional `status` and `note`. Copied from SovBase's verified registry. |

New provider entries `claude-code` and `codex` (`kind: plan`). Claude Code's `known` lists its models with Claude
Code's own defaults and `--effort` levels, `ultracode` only where `xhigh` is listed. Codex lists models live, and
`codex_windows` gives Codex's documented default context per model.

`worker.plans` (deployment operator): `{"claude-code": {"command": "claude", "accounts": []}, "codex": {"command":
"codex", "accounts": []}}`. An empty account list turns the plan off. `worker.local_endpoints` gains LM Studio's
`http://127.0.0.1:1234/v1`.

`dozo/assistant/registry.py` loads and checks these fields and holds the effort vocabulary `none, minimal, low,
medium, high, xhigh, max, ultra, ultracode`.

### 5.2 Choices and their resolution

A personal choice per place is `{provider, model, effort?, endpoint?}`. `effort` is stored only when the member picked
one. `endpoint` is stored only for Local.

The options of a model come, in order, from:

1. the provider's live list where it officially reports them: Anthropic `/v1/models` (`max_input_tokens`,
   `capabilities.effort.*.supported`), OpenRouter (`context_length`, `reasoning.supported_efforts`,
   `default_effort`), Codex `model/list` (`supportedReasoningEfforts`, `defaultReasoningEffort`), Ollama `/api/show`
   (`thinking.values`, `thinking.default`) and `/api/ps` or `num_ctx`, LM Studio `/api/v1/models`
   (`max_context_length`, loaded `context_length`);
2. otherwise the registry's `known` entry;
3. otherwise nothing: no effort control and an unknown window.

A turn sends the saved effort when the model lists it, else the model's documented default, else no effort (the
provider's own default). A plan takes any level its model lists, and the CLI's default otherwise.

Settings saved before this change are upgraded when read: missing providers and tools are filled from the profile
defaults, and the old global `thinking` becomes each place's saved effort (`off` becomes `none`). Resolution then keeps
it only where the model lists it. Nothing is refused.

### 5.3 The relay

`dozo/assistant/relay.py` is a loopback HTTP server inside the gateway (127.0.0.1, an ephemeral port), started on the
first turn. Each turn opens a route and gets a 256-bit token; the worker receives the relay base URL and the token as
its "API key". The route ends when the turn ends.

- A request is accepted only with the route's token (in `Authorization: Bearer`, `x-api-key` or `x-goog-api-key`),
  only on the one operation of the route's API (`/v1/messages`, `/v1/responses`, `/v1beta/models/<model>:
  streamGenerateContent`, `/v1/chat/completions`), only for the route's model, and only as a stream.
- The relay sends the body to the route's upstream (the provider's profile `base_url`, the approved local server, or
  the plan bridge) with `Content-Type`, `Accept`, a fixed `anthropic-version`, Anthropic's beta list in its documented
  form, and the key in the provider's header. No other header passes, no redirect is followed.
- An upstream error is returned with its status and the text "<Provider> returned HTTP <status>."; its body is
  dropped.
- Stopping a turn closes its route and the upstream connection.

### 5.4 Subscription plans

`dozo/assistant/plans/` ports SovBase's `protocol.ts`, `claude.ts` and `codex.ts`:

- **Claude Code:** one `claude -p --output-format json --json-schema … --tools "" --strict-mcp-config
  --setting-sources "" --no-session-persistence --system-prompt … --model <id> [--effort <level>]` per decision, the
  transcript on stdin. An inherited `CLAUDE_CODE_EFFORT_LEVEL` is removed when an effort is passed.
- **Codex:** one long-lived `codex app-server` per gateway with its shell, web, file and plugin features off. Threads
  are ephemeral and read-only; `turn/start` carries the effort and an output schema; prefix hashing continues a thread.
- Both answer with one decision under a JSON schema: a reply, or the RA tools to call. The CLI's own tools never run;
  RA's tools keep their approvals.
- The relay answers a plan route's `/v1/chat/completions` from the bridge as an OpenAI stream, with a heartbeat while
  the CLI works.
- Status comes from `claude auth status` and `codex login status`. The CLI runs with an allow-listed environment
  (HOME, PATH, locale, proxy and certificate variables, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`) in a private working
  directory under `var/dozo/ra/plans`.
- Access: the account must be listed in `worker.plans.<engine>.accounts`, and the workspace's provider switch must be
  on (an editor can turn a plan off for a workspace). Plan usage is not priced.
- `DOZO_RA_TOOL_PATH` replaces the search path for `claude` and `codex` (tests).

### 5.5 Local servers

`dozo/assistant/local_servers.py` probes each approved endpoint with short timeouts and caches the result for 15
seconds: `{endpoint}/models` for the IDs; Ollama (`/api/tags`, `/api/show`, `/api/ps`) and LM Studio
(`/api/v1/models`) for windows and levels. A local key is bound to the endpoint it was saved for.

### 5.6 Worker

`init.model` becomes `{provider, model, kind, api, base_url, effort, window}` and `apiKey` is the relay token. Hosted
models start from pi's record (for price and modalities) with the relay base URL, the API and a `thinkingLevelMap`
that sends exactly the resolved effort. Local and plan models use Chat Completions. The global `thinking` field leaves
the protocol.

### 5.7 HTTP and UI

- `GET /api/ra/settings` adds `registry` (known models, effort labels) and catalog details per model.
- `GET /api/ra/sources` returns plan status (for this account) and local server detection.
- Settings → Providers gains plan cards and the local server list. Settings → Models offers, per place, the provider,
  the model with its window, and its effort levels with the default named. The global Thinking control goes.

## 6. Tests

Loopback stub servers and fake `claude` and `codex` scripts on `DOZO_RA_TOOL_PATH`. No real keys, no real CLI
configuration. New suites: registry and migration, relay, plans, local detection. The worker adapter tests run
through the relay. The browser fixture keeps its scripted model.

## 7. Distribution note (Anthropic)

Unless previously approved, Anthropic does not allow third-party products to offer claude.ai login or subscription
rate limits and asks for API-key authentication instead. The Claude Code plan drives the operator's own installed CLI
and DOZO offers no login, but distributing DOZO with this feature turned on for others needs Anthropic's approval. The
plans are therefore off until the operator lists accounts, and the manuals say why. ChatGPT plans are personal too.

## 8. Calls made by the builder

- Google keeps pi's native Gemini route; its native thinking levels match the registry's lists.
- FLock runs and catalog use the documented `x-litellm-api-key` header.
- Plans default on in each workspace's switch but stay unavailable until the operator lists accounts.
