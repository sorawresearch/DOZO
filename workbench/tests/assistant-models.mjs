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
  const sources = {
    plans: { "claude-code": { allowed: true, installed: true, version: "1", sign_in: "claude", error: null,
      models: [{ id: "opus", name: "Opus", default: true, window: null, efforts: [], effort_default: null }] } },
    local: [
      { endpoint: "http://127.0.0.1:8000/v1", kind: "openai", running: true, models: served(["a"]), error: null, checked_at: 1 },
      { endpoint: "http://127.0.0.1:11434/v1", kind: "ollama", running: true, models: served(["a", "b"]), error: null, checked_at: 1 },
    ],
  };
  const plan = overrides => ({ ...sources, plans: { "claude-code": { ...sources.plans["claude-code"], ...overrides } } });
  const noKnownPlanModels = { ...settings, registry: { ...settings.registry,
    providers: { ...settings.registry.providers, "claude-code": { kind: "plan", known: [] } } } };
  const oneEndpoint = { ...sources, local: sources.local.map((e, i) => ({ ...e, running: i === 0 })) };
  const { "claude-code": _c, codex: _x, ...noPlanProviders } = settings.providers;
  const withoutPlans = { ...settings, providers: noPlanProviders };

  const chat = { provider: "anthropic", model: "claude-sonnet-4-6" };
  assert.deepEqual(m.availableModels(settings, team.enabled_models, sources, "anthropic"), ["claude-sonnet-4-6"]);
  assert.deepEqual(m.availableModels(settings, {}, sources, "anthropic"), ["claude-haiku-4-5"]);            // preselected
  assert.deepEqual(m.availableModels(settings, {}, sources, "claude-code"), ["opus"]);
  assert.deepEqual(m.availableModels(settings, {}, undefined, "claude-code"), ["claude-opus-5-5"]);        // registry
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
  assert.equal(why("local", settings, { ...sources, local: sources.local.map(e => ({ ...e, running: false })) }), "No server found");
  assert.equal(why("claude-code", settings, undefined), null);                    // facts that need sources wait for them
  assert.equal(why("codex", settings, undefined), "Not open to your account");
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
  const emptyServers = m.menuGroups(settings, { ...sources, local: sources.local.map(e => ({ ...e, models: [] })) }, chat)[2].providers[0];
  assert.deepEqual([emptyServers.reason, emptyServers.rows.length], ["No models on the server", 0]);
  assert.deepEqual(m.menuGroups(settings, undefined, chat).map(g => [g.pending, g.providers.length > 0]),
    [["checking", false], [null, true], ["checking", false]]);
  assert.deepEqual(m.menuGroups(settings, null, chat).map(g => g.pending), ["unavailable", null, "unavailable"]);
  assert.deepEqual(m.menuGroups(withoutPlans, sources, chat).map(g => g.id), ["hosted", "local"]);        // a group with no provider is omitted
  assert.equal(m.choiceReason(settings, sources, chat), null);
  assert.equal(m.choiceReason(settings, sources, { provider: "anthropic", model: "claude-haiku-4-5" }), "Model not enabled for this workspace");
  assert.equal(m.choiceReason(settings, sources, { provider: "flock", model: "x" }), "Turned off for this workspace");
  assert.equal(m.choiceReason(settings, sources, { provider: "local", model: "typed-by-hand" }), null);
  const offlineChoice = { provider: "local", model: "b", endpoint: sources.local[1].endpoint };
  assert.equal(m.choiceReason(settings, oneEndpoint, offlineChoice), null, "a failed model listing does not preclude completion");
  assert.equal(m.choiceReason(settings, {...sources, local: [sources.local[0]]}, offlineChoice), "Saved server unavailable");
  assert.equal(m.choiceReason(settings, {...sources, local: sources.local.map(e => ({...e, running:false}))}, offlineChoice), null);
  assert.equal(m.choiceReason(settings, null, offlineChoice), "Status unavailable");
  assert.deepEqual(m.menuGroups(settings, oneEndpoint, offlineChoice)[2].providers[0].rows.map(row => row.choice.model), ["a"]);
  assert.equal(m.choiceReason(settings, null, { provider: "claude-code", model: "opus" }), "Status unavailable");
  assert.equal(m.choiceReason(settings, sources, offlineChoice, "Refresh failed"), "Status unavailable");
  assert.equal(m.choiceReason(settings, sources, offlineChoice, "", true), "Checking model status");
  assert.equal(m.choiceReason(settings, sources, { provider: "claude-code", model: "opus" }, "", true), "Checking model status");
  assert.equal(m.choiceReason(settings, sources, chat, "", true), null);
  assert.equal(m.choiceReason(settings, null, chat, "Refresh failed"), null, "hosted models do not depend on a local scan");
  assert.equal(m.modelName(settings, sources, { provider: "anthropic", model: "claude-haiku-4-5" }), "Claude Haiku 4.5");   // alias
  assert.equal(m.modelName(settings, sources, { provider: "claude-code", model: "opus" }), "Opus");
  assert.equal(m.modelName(null, undefined, chat), "claude-sonnet-4-6");
  assert.deepEqual([m.sourcesStale(null, 5), m.sourcesStale(1000, 61000), m.sourcesStale(1000, 61001)], [true, false, true]);
  console.log("Assistant model rules passed.");
} finally {
  await server.close();
}
