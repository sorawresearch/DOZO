// RA agent worker: one process per turn. Runs the pi agent loop (pi-agent-core over pi-ai) and asks the
// DOZO gateway to execute every tool call. Protocol: JSON lines on stdin and stdout.
//   in : {t:"init", model, apiKey, thinking, maxTokens, system, tools, messages, prompt, faux?}
//        {t:"tool_result", id, text, isError}   {t:"abort"}
//   out: {t:"delta", kind:"text"|"thinking", text}   {t:"message", message}
//        {t:"tool", id, name, args}                  {t:"end", error?}
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { Agent } from "@earendil-works/pi-agent-core";
import { createModels, createProvider, envApiKeyAuth, fauxProvider, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";

import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

const models = createModels();
const out = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const pending = new Map();
let agent = null;
let ended = false;
const finish = (error) => { if (!ended) { ended = true; out({ t: "end", ...(error ? { error } : {}) }); } setTimeout(() => process.exit(0), 50); };

// Resolve the Pi model record for one init.model object.
// spec: {provider: string, model: string, base_url?: string}.
// maxTokens: positive integer from personal settings (256..64000).
// Returns a Pi model object {id, name, api, provider, maxTokens, cost, ...}.
// A base_url uses the OpenAI-completions API. provider "flock" also forces
// max_tokens, disables store, and sets contextWindow 0. Other providers come
// from Pi's anthropic, openai, google, and openrouter registries. An id that
// those registries do not list copies the newest reasoning template and zeroes
// its price, so a new catalog id needs no worker edit.
// Throws Error when base_url is missing on that branch, or when no template exists.
function resolveModel(spec, maxTokens) {
  if (spec.base_url) {
    const flock = spec.provider === "flock";
    const model = {
      id: spec.model, name: spec.model, api: "openai-completions", provider: spec.provider, baseUrl: spec.base_url,
      reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: flock ? 0 : 128000, maxTokens,
      compat: {
        supportsDeveloperRole: false, supportsReasoningEffort: false,
        ...(flock && { maxTokensField: "max_tokens", supportsStore: false, supportsStrictMode: false }),
      },
    };
    models.setProvider(createProvider({
      id: spec.provider, baseUrl: spec.base_url, models: [model], api: openAICompletionsApi(),
      auth: { apiKey: envApiKeyAuth("Workspace API key", []) },
    }));
    return model;
  }
  for (const factory of [anthropicProvider, openaiProvider, googleProvider, openrouterProvider]) {
    models.setProvider(factory());
  }
  const known = models.getModels(spec.provider);
  const exact = known.find((m) => m.id === spec.model);
  if (exact) return { ...exact, maxTokens: Math.min(exact.maxTokens, maxTokens) };
  const template = [...known].reverse().find((m) => m.reasoning) ?? known[known.length - 1];
  if (!template) throw new Error("No models are registered for " + spec.provider);
  // An unlisted model has no verified price. Never apply a different model's pricing.
  return { ...template, id: spec.model, name: spec.model, maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
}

// Offline tests script the model. A rule applies when the prompt contains its text; each step is one reply.
function fauxModel(path, prompt) {
  const script = JSON.parse(readFileSync(path, "utf8"));
  const rule = script.find((r) => prompt.includes(r.when)) ?? script.find((r) => r.when === "*");
  const faux = fauxProvider({ models: [{ id: "faux", reasoning: true }], tokensPerSecond: script.tokensPerSecond ?? 400 });
  faux.setResponses((rule?.steps ?? [[{ text: "No scripted reply." }]]).map((blocks) => {
    const content = blocks.map((b) => b.tool ? fauxToolCall(b.tool, b.args ?? {}) : b.thinking ? fauxThinking(b.thinking) : fauxText(b.text));
    return fauxAssistantMessage(content, { stopReason: blocks.some((b) => b.tool) ? "toolUse" : "stop" });
  }));
  models.setProvider(faux.provider);
  return faux.getModel();
}

async function start(init) {
  if (!init.faux && init.model.provider === "flock" && !init.apiKey) {
    throw new Error("No FLock key is set for this workspace.");
  }
  const model = init.faux ? fauxModel(init.faux, init.prompt) : resolveModel(init.model, init.maxTokens);
  const priced = !init.faux && !init.model.base_url
    && Boolean(models.getModel(model.provider, model.id));
  function publicError(detail) {
    if (!detail || model.provider !== "flock") return detail;
    // A provider error body may echo request headers or a partially masked credential.
    const status = /^([45]\d{2})\b/.exec(detail);
    return status ? `FLock returned HTTP ${status[1]}.` : "FLock could not complete the request.";
  }
  const tools = init.tools.map((t) => ({
    name: t.name, label: t.label, description: t.description, parameters: t.parameters, executionMode: "sequential",
    execute: (toolCallId, params) => new Promise((resolve, reject) => {
      pending.set(toolCallId, { resolve, reject });
      out({ t: "tool", id: toolCallId, name: t.name, args: params });
    }),
  }));
  agent = new Agent({
    initialState: { systemPrompt: init.system, model, thinkingLevel: init.thinking, tools, messages: init.messages },
    streamFn: (m, context, options) => models.streamSimple(m, context, { ...options, maxTokens: Math.min(m.maxTokens, init.maxTokens) }),
    getApiKey: async () => init.apiKey || (init.model.provider === "local" ? "local" : undefined),
    sessionId: init.sessionId,
    toolExecution: "sequential",
  });
  agent.subscribe((event) => {
    if (event.type === "message_update") {
      const e = event.assistantMessageEvent;
      if (e.type === "text_delta") out({ t: "delta", kind: "text", text: e.delta });
      if (e.type === "thinking_delta") out({ t: "delta", kind: "thinking", text: e.delta });
    } else if (event.type === "message_end") {
      const message = { ...event.message };
      if (message.errorMessage) message.errorMessage = publicError(message.errorMessage);
      out({ t: "message", message, priced });
    }
  });
  await agent.prompt(init.prompt);
  const last = agent.state.messages[agent.state.messages.length - 1];
  const error = last?.role === "assistant" && last.stopReason === "error"
    ? last.errorMessage || "The provider returned an error." : agent.state.errorMessage;
  finish(publicError(error));
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.t === "init") {
    start(message).catch((error) => finish(error?.message ?? String(error)));
  } else if (message.t === "tool_result") {
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.isError) waiting.reject(new Error(message.text));
    else waiting.resolve({ content: [{ type: "text", text: message.text }], details: {} });
  } else if (message.t === "abort") {
    agent?.abort();
    for (const waiting of pending.values()) waiting.reject(new Error("Stopped by the user."));
    finish();
  }
}).on("close", () => { agent?.abort(); finish("The gateway closed the connection."); });
