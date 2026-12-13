// The rule for which assistant models can be listed and chosen, and why not, on the production module.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false, appType: "custom", server: {middlewareMode: true, hmr: false},
});
try {
  const m = await server.ssrLoadModule("/src/assistant/models.ts");
  const hosted = (label, models = [], preselected = []) => ({ label, api: "x", kind: "hosted", models, details: {}, preselected,
    fetched_at: null, checked_at: null, error: null });
  const key = set => ({ set, hint: null, updated_at: null, updated_by: null });
  const team = {
    providers: { anthropic: { enabled: true }, openai: { enabled: true }, google: { enabled: true }, flock: { enabled: false },
      local: { enabled: true, base_url: "http://127.0.0.1:8000/v1" }, "claude-code": { enabled: true }, codex: { enabled: true } },
    enabled_models: { anthropic: ["claude-sonnet-4-6"] }, tools: {}, limits: {}, instructions: "",
  };
  const known = (id, name, aliases = []) => ({ id, name, aliases, window: null, efforts: [], effort_default: null, input_max: null });
  const settings = {
    workspace: { values: team, revision: 1 }, personal: { values: {}, revision: 1 }, editor: true,
    keys: { anthropic: key(true), openai: key(false), google: key(true), flock: key(true) },
    local_endpoints: ["http://127.0.0.1:8000/v1", "http://127.0.0.1:11434/v1"],
    providers: {
      anthropic: hosted("Anthropic", ["claude-haiku-4-5", "claude-sonnet-4-6"], ["claude-haiku-4-5"]),
      openai: hosted("OpenAI", ["gpt"], ["gpt"]), google: hosted("Google"), flock: hosted("FLock", ["x"], ["x"]),
      local: { ...hosted("Local"), kind: "local" },
      "claude-code": { ...hosted("Claude Code"), kind: "plan" }, codex: { ...hosted("Codex"), kind: "plan" },
    },
    registry: { efforts: [], providers: {
      anthropic: { kind: "hosted", known: [known("claude-sonnet-4-6", "Claude Sonnet 4.6"),
        known("claude-haiku-4-5-20251001", "Claude Haiku 4.5", ["claude-haiku-4-5"])] },
      "claude-code": { kind: "plan", known: [known("claude-opus-5-5", "Claude Opus 5.5", ["opus"])] },
      codex: { kind: "plan", known: [] },
    } },
    plans: { "claude-code": { allowed: true }, codex: { allowed: false } },
  };
  const served = ids => ids.map(id => ({ id, window: null, efforts: [], effort_default: null }));
  const catalog = {
    plans: { "claude-code": { allowed: true, installed: true, version: "1", sign_in: "claude", error: null,
      models: [{ id: "opus", name: "Opus", default: true, window: null, efforts: [], effort_default: null }] } },
    local: [
      { endpoint: "http://127.0.0.1:8000/v1", kind: "openai", running: true, models: served(["a"]), error: null, checked_at: 1 },
      { endpoint: "http://127.0.0.1:11434/v1", kind: "ollama", running: true, models: served(["a", "b"]), error: null, checked_at: 1 },
    ],
  };
  const read = (data, checking = false, error = "") => ({ data, checking, error });
  const sources = { local: read(catalog.local), plans: read(catalog.plans) };
  const checking = { local: read(undefined, true), plans: read(undefined, true) };
  const unavailable = { local: read(null, false, "Unavailable"), plans: read(null, false, "Unavailable") };
  const plan = overrides => ({ ...sources, plans: read({ "claude-code": { ...catalog.plans["claude-code"], ...overrides } }) });
  const local = rows => ({ ...sources, local: read(rows) });
  const noKnownPlanModels = { ...settings, registry: { ...settings.registry,
    providers: { ...settings.registry.providers, "claude-code": { kind: "plan", known: [] } } } };
  const oneEndpoint = local(catalog.local.map((e, i) => ({ ...e, running: i === 0 })));
  const { "claude-code": _c, codex: _x, ...noPlanProviders } = settings.providers;
  const withoutPlans = { ...settings, providers: noPlanProviders };

  const chat = { provider: "anthropic", model: "claude-sonnet-4-6" };
  assert.deepEqual(m.availableModels(settings, team.enabled_models, sources, "anthropic"), ["claude-sonnet-4-6"]);
  assert.deepEqual(m.availableModels(settings, {}, sources, "anthropic"), ["claude-haiku-4-5"]);            // preselected
  assert.deepEqual(m.availableModels(settings, {}, sources, "claude-code"), ["opus"]);
  assert.deepEqual(m.availableModels(settings, {}, checking, "claude-code"), ["claude-opus-5-5"]);        // registry
  assert.deepEqual(m.availableModels(settings, {}, sources, "codex"), []);
  assert.deepEqual(m.availableModels(settings, {}, sources, "local"), []);                                 // the profile's list
  const why = (provider, s = settings, src = sources) => m.providerReason(s, src, provider);
  assert.equal(why("anthropic"), null);
  assert.equal(why("flock"), "Turned off for this workspace");                    // before "Add a key" and "No models enabled"
  assert.equal(why("openai"), "Add a key");
  assert.equal(why("google"), "No models enabled");
  assert.equal(why("codex"), "Not open to your account");
  assert.equal(why("claude-code", settings, plan({ installed: false })), "Not installed");
  assert.equal(why("claude-code", settings, plan({ sign_in: "signed-out" })), "Not signed in");
  assert.equal(why("claude-code", settings, plan({ sign_in: null })), "Not signed in");
  assert.equal(why("claude-code", noKnownPlanModels, plan({ models: [] })), "No models enabled");
  assert.equal(why("local", settings, local(catalog.local.map(e => ({ ...e, running: false })))), "No server found");
  assert.equal(why("claude-code", settings, checking), null);                    // facts that need sources wait for them
  assert.equal(why("codex", settings, checking), "Not open to your account");
  const providers = m.menuProviders(settings, sources, chat);
  assert.deepEqual(providers.map(p => p.provider), ["anthropic", "local", "claude-code"]);
  assert.deepEqual(providers[0].rows.map(r => [r.label, r.current]), [["Claude Sonnet 4.6", true]]);
  assert.deepEqual(providers[2].rows.map(r => r.choice.model), ["opus"]);
  assert.deepEqual(m.menuProviders(settings, plan({sign_in: "signed-out"}), chat).map(p => p.provider), ["anthropic", "local"]);
  assert.deepEqual(m.menuProviders(withoutPlans, sources, chat).map(p => p.provider), ["anthropic", "local"]);
  for (const status of [checking, unavailable]) {
    assert.deepEqual(m.menuProviders(settings, status, chat).map(p => p.provider), ["anthropic"]);
  }
  assert.deepEqual(Object.keys(settings.providers).filter(p => m.needsSources(settings, p)), ["local", "claude-code"]);
  // Providers that cannot be chosen are listed apart, each with its reason, so the menu says why.
  assert.deepEqual(m.menuUnavailable(settings, sources, chat).map(p => [p.provider, p.reason]), [
    ["openai", "Add a key"], ["google", "No models enabled"], ["flock", "Turned off for this workspace"], ["codex", "Not open to your account"]]);
  const emptyServers = local(catalog.local.map(e => ({ ...e, models: [] })));
  assert.equal(m.menuProviders(settings, emptyServers, chat).some(p => p.provider === "local"), false);
  assert.equal(m.menuUnavailable(settings, emptyServers, chat).find(p => p.provider === "local")?.reason, "No models on the server");
  assert.equal(m.menuUnavailable(settings, checking, chat).some(p => p.provider === "local" || p.provider === "claude-code"), false,
    "a source still being read shows no reason yet");
  const localRows = (src, choice) => m.menuProviders(settings, src, choice).find(p => p.provider === "local")?.rows;
  assert.deepEqual(localRows(sources, chat).map(r => [r.under, r.choice]), [
    ["127.0.0.1:8000", { provider: "local", model: "a" }],
    ["127.0.0.1:11434", { provider: "local", model: "a", endpoint: "http://127.0.0.1:11434/v1" }],
    ["127.0.0.1:11434", { provider: "local", model: "b", endpoint: "http://127.0.0.1:11434/v1" }]]);
  const onOther = localRows(sources, { provider: "local", model: "a", endpoint: "http://127.0.0.1:11434/v1" });
  assert.deepEqual(onOther.map(r => r.current), [false, true, false]);
  const custom = localRows(sources, { provider: "local", model: "typed-by-hand", effort: "high", context_window: 16384 }).at(-1);
  assert.deepEqual(custom.choice, { provider: "local", model: "typed-by-hand" }, "the picker applies effort and context separately");
  assert.deepEqual([custom.label, custom.note, custom.current], ["typed-by-hand", "custom", true]);
  assert.equal(localRows(oneEndpoint, chat)[0].under, undefined);
  assert.equal(localRows(local(catalog.local.map(e => ({ ...e, models: [] }))), chat), undefined);
  assert.equal(m.choiceReason(settings, sources, { provider: "claude-code", model: "removed" }), "Model not enabled for this workspace");
  assert.equal(m.choiceReason(settings, plan({ models: [{ id: "claude-opus-5-5" }] }), { provider: "claude-code", model: "opus" }), null);
  assert.equal(m.choiceReason(settings, sources, chat), null);
  assert.equal(m.choiceReason(settings, sources, { provider: "anthropic", model: "claude-haiku-4-5" }), "Model not enabled for this workspace");
  assert.equal(m.choiceReason(settings, sources, { provider: "flock", model: "x" }), "Turned off for this workspace");
  assert.equal(m.choiceReason(settings, sources, { provider: "local", model: "typed-by-hand" }), null);
  const offlineChoice = { provider: "local", model: "b", endpoint: catalog.local[1].endpoint };
  assert.equal(m.choiceReason(settings, oneEndpoint, offlineChoice), null, "a failed model listing does not preclude completion");
  assert.equal(m.choiceReason(settings, local([catalog.local[0]]), offlineChoice), "Saved server unavailable");
  assert.equal(m.choiceReason(settings, local(catalog.local.map(e => ({...e, running:false}))), offlineChoice), null);
  assert.equal(m.choiceReason(settings, unavailable, offlineChoice), "Status unavailable");
  assert.deepEqual(localRows(oneEndpoint, offlineChoice).map(row => row.choice.model), ["a"]);
  const opus = { provider: "claude-code", model: "opus" };
  assert.equal(m.choiceReason(settings, unavailable, opus), "Status unavailable");
  assert.equal(m.choiceReason(settings, { ...sources, local: read(catalog.local, false, "Refresh failed") }, offlineChoice), "Status unavailable");
  assert.equal(m.choiceReason(settings, { ...sources, local: read(catalog.local, true) }, offlineChoice), "Checking model status");
  assert.equal(m.choiceReason(settings, checking, chat), null);
  assert.equal(m.choiceReason(settings, unavailable, chat), null, "hosted models do not depend on a local scan");
  for (const plans of [checking.plans, unavailable.plans, read(catalog.plans, true), read(catalog.plans, false, "Timeout")]) {
    const partial = { ...sources, plans };
    assert.equal(m.choiceReason(settings, partial, offlineChoice), null, "only the local scan gates a Local choice");
    assert.equal(m.choiceReason(settings, partial, opus), plans.checking ? "Checking model status" : "Status unavailable");
    assert.deepEqual(m.menuProviders(settings, partial, offlineChoice).map(p => p.provider),
      plans.data ? ["anthropic", "local", "claude-code"] : ["anthropic", "local"]);
  }
  for (const local of [checking.local, unavailable.local, read(catalog.local, true), read(catalog.local, false, "Timeout")]) {
    const partial = { ...sources, local };
    assert.equal(m.choiceReason(settings, partial, opus), null, "only the plans scan gates a plan choice");
    assert.deepEqual(m.menuProviders(settings, partial, opus).map(p => p.provider),
      local.data ? ["anthropic", "local", "claude-code"] : ["anthropic", "claude-code"]);
  }
  assert.equal(m.modelName(settings, sources, { provider: "anthropic", model: "claude-haiku-4-5" }), "Claude Haiku 4.5");   // alias
  assert.equal(m.modelName(settings, sources, { provider: "claude-code", model: "opus" }), "Opus");
  assert.equal(m.modelName(null, checking, chat), "claude-sonnet-4-6");
  assert.deepEqual([m.sourcesStale(null, 5), m.sourcesStale(1000, 61000), m.sourcesStale(1000, 61001)], [true, false, true]);

  const { contextUsage } = await server.ssrLoadModule("/src/assistant/contextUsage.ts");
  const turn = model => [{ type: "user" }, { type: "turn", state: "running", model }];
  const reply = (input, output, stop = "stop") => ({ type: "assistant", text: "", stop,
    provider: "faux", model: "faux", usage: { input, output, usd: null } });
  const first = [...turn(chat), reply(750, 26), { type: "turn", state: "done" }];
  const waiting = [...first, ...turn(chat)];
  const tool = [...waiting, reply(1200, 42, "toolUse"), { type: "tool", state: "done" }];
  const continued = [...tool, reply(1600, 70), { type: "turn", state: "done" }];
  const readUsage = events => contextUsage(events, chat, 8000);
  assert.deepEqual(readUsage([]), { state: "empty", used: 0, input: null, output: null, limit: 8000 });
  assert.equal(readUsage(waiting).state, "unknown", "a new question cannot inherit the previous call");
  assert.equal(readUsage(tool).used, 1242, "a tool request can report usage without text");
  assert.deepEqual(readUsage(continued), { state: "measured", used: 1670, input: 1600, output: 70, limit: 8000 });
  for (const last of [{ type: "assistant" }, reply(0, 0), reply(0, 5), reply(2, -1), reply(4.5, 3),
    reply(1, 1, "error"), reply(1, 1, "aborted")]) {
    assert.deepEqual(readUsage([...tool, last]), { state: "unknown", used: null, input: null, output: null, limit: 8000 });
  }
  for (const update of [{ provider: "openai" }, { model: "other" }, { context_window: 4000 }]) {
    assert.equal(contextUsage(first, { ...chat, ...update }, 8000).state, "changed");
  }
  assert.equal(contextUsage(first, { ...chat, effort: "high" }, 8000).used, 776);
  const localChoice = { ...offlineChoice, context_window: 32000 };
  const localCall = [...turn(localChoice), reply(16500, 0)];
  assert.equal(contextUsage(localCall, { ...localChoice, endpoint: catalog.local[0].endpoint }, null).state, "changed");
  assert.equal(contextUsage(localCall, localChoice, null).limit, 32000);
  assert.deepEqual(contextUsage(localCall, localChoice, 16000),
    { state: "measured", used: 16500, input: 16500, output: 0, limit: 16000 }, "a smaller limit cannot change the count");
  assert.deepEqual(contextUsage([{ ...reply(250, 20), ...chat }], chat, null),
    { state: "measured", used: 270, input: 250, output: 20, limit: null }, "a legacy reply can identify its model");
  console.log("Assistant model rules passed.");
} finally {
  await server.close();
}
