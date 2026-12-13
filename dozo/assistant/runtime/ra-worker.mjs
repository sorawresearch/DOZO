// RA agent worker: one process per turn. Runs the pi agent loop (pi-agent-core over pi-ai) and asks the
// DOZO gateway to execute every tool call. Protocol: JSON lines on stdin and stdout.
//   in : {t:"init", model, apiKey, maxTokens, system, tools, messages, prompt, faux?}
//        {t:"tool_result", id, text, isError}   {t:"abort"}
//   out: {t:"delta", kind:"text"|"thinking", text}   {t:"message", message}
//        {t:"tool", id, name, args}                  {t:"end", error?}
// The worker holds no provider key and no provider address. model.base_url is the gateway's loopback relay
// and apiKey is a token valid for this turn only; the relay adds the provider's key and forwards to the one
// upstream the turn was admitted for.
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { Agent } from "@earendil-works/pi-agent-core";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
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
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// The pi thinking level and level map that make pi send exactly the effort the gateway resolved.
// effort: undefined or null sends no effort field (the provider's own default applies); "none" sends the
// provider's "none"; any other level is sent as itself. Returns {level, map}. A model is marked as reasoning
// only when an effort was resolved, because pi otherwise adds a thinking setting of its own choosing.
// Example: thinking("max") is {level: "max", map: {max: "max", off: null}}.
function thinking(effort) {
  if (!effort) return { level: "off", map: { off: null } };
  if (effort === "none") return { level: "off", map: { off: "none" } };
  return { level: effort, map: { [effort]: effort, off: null } };
}

// Resolve the pi model record for one init.model object.
// spec: {provider, label, model, kind: "hosted"|"local"|"plan", api, base_url, effort, efforts, window}.
//   api is "anthropic-messages", "openai-responses", "google-generative-ai" or "openai-completions";
//   base_url is the relay; window is the context window in tokens or null when unknown.
// maxTokens: positive integer from personal settings (256..64000).
// Returns {model, priced}. A hosted Anthropic, OpenAI or Gemini model starts from pi's record for its
// modalities, price and request shape; an id pi does not list copies the newest reasoning template and is
// not priced. Chat Completions models (FLock, OpenRouter, local servers and plans) are built here; an
// OpenRouter model pi lists keeps its price. An unknown window is 0, which leaves output unclamped.
// Throws Error when no template exists.
function resolveModel(spec, maxTokens) {
  const { level, map } = thinking(spec.effort);
  for (const factory of [anthropicProvider, openaiProvider, googleProvider, openrouterProvider]) {
    models.setProvider(factory());
  }
  if (spec.api !== "openai-completions") {
    const known = models.getModels(spec.provider);
    const exact = known.find((m) => m.id === spec.model);
    const template = exact ?? [...known].reverse().find((m) => m.reasoning) ?? known[known.length - 1];
    if (!template) throw new Error("No models are registered for " + spec.provider);
    const model = {
      ...template, id: spec.model, name: exact?.name ?? spec.model, baseUrl: spec.base_url,
      reasoning: Boolean(spec.effort), thinkingLevelMap: map,
      contextWindow: spec.window ?? (exact ? template.contextWindow : 0),
      maxTokens: Math.min(exact?.maxTokens ?? maxTokens, maxTokens),
      // An unlisted model has no verified price. Never apply a different model's pricing.
      ...(exact ? {} : { cost: FREE }),
    };
    return { model, level, priced: Boolean(exact) };
  }
  const listed = spec.provider === "openrouter" ? models.getModel("openrouter", spec.model) : undefined;
  const flock = spec.provider === "flock";
  const model = {
    id: spec.model, name: listed?.name ?? spec.model, api: "openai-completions", provider: spec.provider,
    baseUrl: spec.base_url, reasoning: Boolean(spec.effort), thinkingLevelMap: map,
    input: listed?.input ?? ["text"], cost: listed?.cost ?? FREE, contextWindow: spec.window ?? 0, maxTokens,
    compat: {
      supportsDeveloperRole: false, supportsReasoningEffort: Boolean(spec.effort),
      ...(spec.provider === "openrouter" && { thinkingFormat: "openrouter" }),
      ...((flock || spec.kind === "plan") && { maxTokensField: "max_tokens", supportsStore: false, supportsStrictMode: false }),
    },
  };
  models.setProvider(createProvider({
    id: spec.provider, baseUrl: spec.base_url, models: [model], api: openAICompletionsApi(),
    auth: { apiKey: envApiKeyAuth("Relay token", []) },
  }));
  return { model, level, priced: Boolean(listed) };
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

// Apply a personal budget on every provider call, including continuations after tools.
// Pi's estimator includes system text, tool schemas and images. A provider's tokenizer
// can differ. Keep the transcript intact and take only complete, recent user turns.
function fitContext(context, limit, maxTokens, inputLimit = limit) {
  const { messages } = context;
  const cost = message => estimateMessageTokens(message) + 4;
  const systems = messages.filter(message => message.role === "system");
  let remaining = limit - systems.reduce((sum, message) => sum + cost(message), 0);
  const reserve = Math.min(maxTokens, Math.floor(limit / 4));
  const outputOnly = Math.max(0, limit - inputLimit);
  let first = messages.length, turnCost = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "system") continue;
    turnCost += cost(message);
    if (message.role !== "user") continue;
    if (first === messages.length) {
      if (turnCost + Math.max(outputOnly, Math.min(256, reserve)) > remaining)
        throw new Error("This turn needs more context. Select a larger context window or shorten the message.");
    } else if (turnCost + Math.max(outputOnly, reserve) > remaining) break;
    first = i;
    remaining -= turnCost;
    turnCost = 0;
  }
  if (first === messages.length) throw new Error("The current turn has no user message.");
  // Pi uses past usage to size replies. It describes the original prefix, not this fitted request.
  const kept = messages.filter((message, i) => i >= first || message.role === "system")
    .map(message => message.role === "assistant" ? { ...message, usage: {
      ...message.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    } } : message);
  return { context: { ...context, messages: kept }, maxTokens: Math.min(maxTokens, remaining) };
}

async function start(init) {
  const resolved = init.faux ? { model: fauxModel(init.faux, init.prompt), level: "off", priced: false }
    : resolveModel(init.model, init.maxTokens);
  const { model, priced } = resolved;
  const label = init.model?.label ?? model.provider;
  // Relay errors carry a safe sentence and never an upstream body; keep that sentence, else name the status.
  function publicError(detail) {
    if (!detail || init.faux) return detail;
    const said = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(detail);
    if (said) {
      try { return JSON.parse(`"${said[1]}"`); } catch { /* fall through */ }
    }
    const status = /\b([45]\d{2})\b/.exec(detail);
    return status ? `${label} returned HTTP ${status[1]}.` : detail;
  }
  const tools = init.tools.map((t) => ({
    name: t.name, label: t.label, description: t.description, parameters: t.parameters, executionMode: "sequential",
    execute: (toolCallId, params) => new Promise((resolve, reject) => {
      pending.set(toolCallId, { resolve, reject });
      out({ t: "tool", id: toolCallId, name: t.name, args: params });
    }),
  }));
  agent = new Agent({
    initialState: { systemPrompt: init.system, model, thinkingLevel: resolved.level, tools, messages: init.messages },
    streamFn: (m, context, options) => {
      const maxTokens = Math.min(m.maxTokens, init.maxTokens);
      if (!init.contextLimit) return models.streamSimple(m, context, { ...options, maxTokens });
      const limit = Math.min(init.contextLimit, m.contextWindow || init.contextLimit);
      const fitted = fitContext(context, limit, maxTokens, init.inputLimit);
      // Some adapters add thinking tokens up to the model's output ceiling.
      return models.streamSimple({ ...m, maxTokens: fitted.maxTokens }, fitted.context, { ...options, maxTokens: fitted.maxTokens });
    },
    getApiKey: async () => init.apiKey || "faux",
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
