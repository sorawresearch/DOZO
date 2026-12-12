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
      "claude-code": { kind: "plan", known: [known("claude-opus-5-5", "Claude Opus 5.5")] },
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
  const groups = m.menuGroups(settings, sources, chat);
  assert.deepEqual(groups.map(g => [g.id, g.title, g.pending]),
    [["plan", "Subscription plans", null], ["hosted", "API providers", null], ["local", "Local", null]]);
  assert.deepEqual(groups[1].providers.map(p => [p.provider, p.reason, p.rows.map(r => [r.label, r.current])]), [
    ["anthropic", null, [["Claude Sonnet 4.6", true]]], ["openai", "Add a key", []], ["google", "No models enabled", []],
    ["flock", "Turned off for this workspace", []]]);
  assert.deepEqual(groups[2].providers[0].rows.map(r => [r.under, r.choice]), [
    ["127.0.0.1:8000", { provider: "local", model: "a" }],
    ["127.0.0.1:11434", { provider: "local", model: "a", endpoint: "http://127.0.0.1:11434/v1" }],
    ["127.0.0.1:11434", { provider: "local", model: "b", endpoint: "http://127.0.0.1:11434/v1" }]]);
  const onOther = m.menuGroups(settings, sources, { provider: "local", model: "a", endpoint: "http://127.0.0.1:11434/v1" });
  assert.deepEqual(onOther[2].providers[0].rows.map(r => r.current), [false, true, false]);
  const custom = m.menuGroups(settings, sources, { provider: "local", model: "typed-by-hand" })[2].providers[0].rows.at(-1);
  assert.deepEqual([custom.label, custom.note, custom.current], ["typed-by-hand", "custom", true]);
  assert.equal(m.menuGroups(settings, oneEndpoint, chat)[2].providers[0].rows[0].under, undefined);       // one answering endpoint: no headings
  // A server that answers with nothing loaded still shows, with the reason.
  const emptyServers = m.menuGroups(settings, local(catalog.local.map(e => ({ ...e, models: [] }))), chat)[2].providers[0];
  assert.deepEqual([emptyServers.reason, emptyServers.rows.length], ["No models on the server", 0]);
  assert.deepEqual(m.menuGroups(settings, checking, chat).map(g => [g.pending, g.providers.length > 0]),
    [["checking", false], [null, true], ["checking", false]]);
  assert.deepEqual(m.menuGroups(settings, unavailable, chat).map(g => g.pending), ["unavailable", null, "unavailable"]);
  assert.deepEqual(m.menuGroups(withoutPlans, sources, chat).map(g => g.id), ["hosted", "local"]);        // a group with no provider is omitted
  assert.equal(m.choiceReason(settings, sources, chat), null);
  assert.equal(m.choiceReason(settings, sources, { provider: "anthropic", model: "claude-haiku-4-5" }), "Model not enabled for this workspace");
  assert.equal(m.choiceReason(settings, sources, { provider: "flock", model: "x" }), "Turned off for this workspace");
  assert.equal(m.choiceReason(settings, sources, { provider: "local", model: "typed-by-hand" }), null);
  const offlineChoice = { provider: "local", model: "b", endpoint: catalog.local[1].endpoint };
  assert.equal(m.choiceReason(settings, oneEndpoint, offlineChoice), null, "a failed model listing does not preclude completion");
  assert.equal(m.choiceReason(settings, local([catalog.local[0]]), offlineChoice), "Saved server unavailable");
  assert.equal(m.choiceReason(settings, local(catalog.local.map(e => ({...e, running:false}))), offlineChoice), null);
  assert.equal(m.choiceReason(settings, unavailable, offlineChoice), "Status unavailable");
  assert.deepEqual(m.menuGroups(settings, oneEndpoint, offlineChoice)[2].providers[0].rows.map(row => row.choice.model), ["a"]);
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
    assert.equal(m.menuGroups(settings, partial, offlineChoice)[2].pending, null);
  }
  assert.equal(m.choiceReason(settings, { ...sources, local: unavailable.local }, opus), null);
  assert.equal(m.modelName(settings, sources, { provider: "anthropic", model: "claude-haiku-4-5" }), "Claude Haiku 4.5");   // alias
  assert.equal(m.modelName(settings, sources, { provider: "claude-code", model: "opus" }), "Opus");
  assert.equal(m.modelName(null, checking, chat), "claude-sonnet-4-6");
  assert.deepEqual([m.sourcesStale(null, 5), m.sourcesStale(1000, 61000), m.sourcesStale(1000, 61001)], [true, false, true]);
  console.log("Assistant model rules passed.");
} finally {
  await server.close();
}
