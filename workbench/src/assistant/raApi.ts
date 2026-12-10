// Research assistant API. Server: web/ra_api.py and dozo/assistant/. Design: design/prototype/RAFlow.dc.html.
import { readJson, unavailableRead } from "../access/api";
import { site } from "../site";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type Permission = "allow" | "ask" | "off";
// effort is stored only when the member picked one; endpoint only for a local model on a non-default server.
export type ModelChoice = { provider: string; model: string; effort?: string; endpoint?: string };
// Official options of one model. window is null and efforts empty where no provider documents them.
export type ModelOptions = { name?: string; window: number | null; efforts: string[]; effort_default: string | null;
  status?: string | null; note?: string | null };
export type KnownModel = ModelOptions & { id: string; aliases?: string[]; name: string; input_max: number | null };
export type ProviderKind = "hosted" | "local" | "plan";
// The server's effort vocabulary (dozo/assistant/registry.py LABELS), for places that have no settings document.
export const EFFORT_LABELS: Record<string, string> = { none: "None", minimal: "Minimal", low: "Low", medium: "Medium",
  high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra", ultracode: "Ultracode" };
export type WorkspaceValues = {
  providers: Record<string, { enabled: boolean; base_url?: string }>;
  enabled_models: Record<string, string[]>;
  tools: Record<string, Permission>;
  limits: { max_steps: number; spend_per_day_usd: number; tasks_at_once: number };
  instructions: string;
};
export type PersonalValues = {
  models: { chat: ModelChoice; window: ModelChoice };
  max_output_tokens: number;
  page_context: { enabled: boolean; tables: boolean; selection: boolean };
  launcher: { visible: boolean; side: "left" | "right"; selection: boolean; mark: "arm" | "antenna" };
  retention_days: 30 | 180 | 0;
};
export type Scoped<T> = { values: T; revision: number; updated_at: number | null; updated_by: string | null };
export type Settings = {
  workspace: Scoped<WorkspaceValues>;
  personal: Scoped<PersonalValues>;
  keys: Record<string, { set: boolean; hint: string | null; updated_at: number | null; updated_by: string | null;
    endpoint?: string | null }>;
  editor: boolean;
  local_endpoints: string[];
  providers: Record<string, { label: string; api: string; kind: ProviderKind; base_url?: string; models: string[];
    details: Record<string, Partial<ModelOptions>>; preselected: string[];
    fetched_at: number | null; checked_at: number | null; error: string | null }>;
  registry: { efforts: { id: string; label: string }[]; providers: Record<string, { kind: ProviderKind; known: KnownModel[] }> };
  plans: Record<string, { allowed: boolean }>;
  tools: { name: string; label: string; kind: "read" | "act"; description: string }[];
  agent: { ready: boolean; message: string | null; node_version: string | null; minimum_node_version: string };
  spent_today_usd: number;
};
// The official options of a model as the server resolves them (registry.options): a live list's values where it
// reports them, else the registry's. live defaults to the hosted provider's fetched details; pass a local server's
// or a plan's entry instead. described is false when neither knows the model, so its levels are unknown here.
export function modelOptions(s: Pick<Settings, "registry" | "providers">, choice: ModelChoice,
  live: Partial<ModelOptions> | undefined = s.providers[choice.provider]?.details[choice.model]): ModelOptions & { described: boolean } {
  const known = s.registry.providers[choice.provider]?.known.find(m => m.id === choice.model || m.aliases?.includes(choice.model));
  const efforts = live?.efforts ?? known?.efforts ?? [];
  const fallback = live && "effort_default" in live ? live.effort_default : known?.effort_default;
  return { window: live?.window ?? known?.window ?? null, efforts, effort_default: fallback && efforts.includes(fallback) ? fallback : null,
    note: known?.note ?? null, described: !!known || !!live?.efforts };
}
export type PlanModel = ModelOptions & { id: string; name: string; default: boolean };
export type Sources = {
  plans: Record<string, { allowed: boolean; installed: boolean; version: string | null;
    sign_in: "claude" | "chatgpt" | "api-key" | "signed-out" | null; models: PlanModel[]; error: string | null }>;
  local: { endpoint: string; kind: "ollama" | "lmstudio" | "openai" | null; running: boolean;
    models: (ModelOptions & { id: string })[]; error: string | null; checked_at: number }[];
};
export type SessionSummary = {
  id: string; title: string; origin: "page" | "window"; created_at: number; updated_at: number;
  state: TurnState | "idle"; model: string | null; pinned: boolean; messages: number;
};
export type TurnState = "running" | "done" | "failed" | "stopped" | "interrupted";

export type Part = { kind: string; title?: string | null; data: Record<string, unknown> };
export type RAEvent =
  | { seq: number; at: number; type: "user"; text: string; context?: { label: string; items: string[] } | null }
  | { seq: number; at: number; type: "turn"; state: TurnState; error?: string; model?: ModelChoice }
  | { seq: number; at: number; type: "assistant"; text: string; thinking: string; model?: string; provider?: string;
      stop?: string; error?: string | null; usage?: { input: number; output: number; usd: number | null } }
  | { seq: number; at: number; type: "tool"; id: string; name: string; label: string; args: Record<string, unknown>; describe: string;
      state: "running" | "done" | "failed" | "denied" | "blocked"; summary?: string; ms?: number }
  | { seq: number; at: number; type: "approval"; id: string; tool: string; name: string; label: string; describe: string;
      state: "waiting" | "approved" | "denied" }
  | ({ seq: number; at: number; type: "part"; tool?: string } & Part);
export function usageTotals(events: RAEvent[]) {
  let i = 0, o = 0, usd = 0, unpriced = false;
  for (const e of events) {
    if (e.type !== "assistant" || !e.usage) continue;
    i += e.usage.input;
    o += e.usage.output;
    if (e.usage.usd == null) unpriced = true;
    else usd += e.usage.usd;
  }
  const cost = unpriced ? (usd ? "$" + usd.toFixed(2) + " + unpriced usage" : "Unpriced") : "$" + usd.toFixed(2);
  return { i, o, cost };
}
export type Poll = {
  session: SessionSummary; events: RAEvent[]; cursor: number; state: TurnState | "idle";
  partial: { text: string; thinking: string } | null;
  revision: number | null;
};
export type PageContext = { label: string; items: string[]; url?: string; tables?: { caption: string; columns: string[]; rows: string[][] }[]; selection?: string };

async function call<T>(path: string, body?: object): Promise<T> {
  const init: RequestInit = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json", "X-Workcell-Action": "assistant" }, body: JSON.stringify(body),
  };
  return readJson<T>("/api/ra/" + path, init);
}

export const ra = {
  settings: () => call<Settings>("settings"),
  launcher: () => call<Scoped<PersonalValues>>("launcher"),
  saveBatch: (changes: Partial<Record<"workspace" | "account", { values: object; revision: number }>>) =>
    call<Settings>("settings", { changes }),
  setKey: (provider: string, key: string | null) => call<Settings>("keys", { provider, key }),
  sources: () => call<Sources>("sources"),
  refreshModels: (provider: string) => call<Settings>("models/refresh", { provider }),
  sessions: () => call<{ sessions: SessionSummary[]; running: string[] }>("sessions"),
  create: (title: string, origin: "page" | "window") => call<SessionSummary>("sessions", { title, origin }),
  poll: async (id: string, after: number, wait: number, signal: AbortSignal, revision: number | null) => {
    const since = revision == null ? "" : `&since=${revision}`;
    const data = await readJson<Poll>(`/api/ra/sessions/${encodeURIComponent(id)}?after=${after}&wait=${wait}${since}`, {
      signal,
    }, wait * 1000 + site.ui.request_timeout_ms);
    if (data.session?.id !== id || !Array.isArray(data.events) || !Number.isInteger(data.cursor) || data.cursor < after ||
        !(data.revision === null || Number.isInteger(data.revision)) ||
        !["idle", "running", "done", "failed", "stopped", "interrupted"].includes(data.state))
      throw new Error("The conversation update was incomplete.");
    return data;
  },
  send: (id: string, text: string, place: "chat" | "window", context: PageContext | null) =>
    call<{ id: string }>(`sessions/${id}/turns`, { text, place, context }),
  stop: (id: string) => call(`sessions/${id}/stop`, {}),
  decide: (id: string, approval: string, decision: "approve" | "deny") => call(`sessions/${id}/approvals`, { id: approval, decision }),
  rename: (id: string, change: { title?: string; pinned?: boolean }) => call<SessionSummary>(`sessions/${id}/rename`, change),
  remove: (id: string) => call(`sessions/${id}/delete`, {}),
  fork: (id: string, seq: number) => call<{ session: SessionSummary; text: string }>(`sessions/${id}/fork`, { seq }),
};

/** Events with tool and approval updates folded into their first appearance, in order. */
export function fold(events: RAEvent[]) {
  const out: RAEvent[] = [];
  const at = new Map<string, number>();
  for (const e of events) {
    if (e.type === "tool" || e.type === "approval") {
      const key = e.type + ":" + e.id;
      const index = at.get(key);
      if (index !== undefined) { out[index] = e; continue; }
      at.set(key, out.length);
    }
    out.push(e);
  }
  return out;
}

/** One conversation, kept current by long polling while a turn runs. */
export function useConversation(id: string | null) {
  const [events, setEvents] = useState<RAEvent[]>([]);
  const [state, setState] = useState<Poll["state"]>("idle");
  const [partial, setPartial] = useState<Poll["partial"]>(null);
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const cursor = useRef(0);
  const [currentId, selectId] = useState(id);
  if (currentId !== id) {
    selectId(id);
    setEvents([]); setState("idle"); setPartial(null); setSession(null); setError(""); cursor.current = 0;
  }
  useEffect(() => {
    if (!id) return;
    const abort = new AbortController();
    let stopped = false;
    (async () => {
      let revision: number | null = null;
      while (!stopped) {
        try {
          const data = await ra.poll(id, cursor.current, revision === null ? 0 : 15, abort.signal, revision);
          if (stopped) return;
          revision = data.revision;
          if (data.events.length) setEvents(prev => [...prev, ...data.events]);
          cursor.current = data.cursor;
          setState(data.state); setPartial(data.partial); setSession(data.session); setError("");
          if (data.state !== "running") return;
        } catch (cause) {
          if (stopped || abort.signal.aborted) return;
          setError(cause instanceof Error ? cause.message : "The conversation could not be read.");
          if (unavailableRead(cause)) {
            setEvents([]); setState("idle"); setPartial(null); setSession(null); cursor.current = 0;
            return;
          }
          await new Promise(r => setTimeout(r, 2000));
        }
      }
    })();
    return () => { stopped = true; abort.abort(); };
  }, [id, tick]);
  const refresh = useCallback(() => setTick(t => t + 1), []);
  // A token poll can return {events: [], cursor: 42, revision: 17, partial: ...}.
  // Keep the recorded rows stable until a durable event arrives or the session changes.
  const recorded = useMemo(() => fold(events), [events]);
  return { events: recorded, state, partial, session, error, refresh };
}

export function useSettings(enabled = true) {
  const [data, setData] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = await ra.settings();
      if (request === generation.current) { setData(next); setError(""); return next; }
    } catch (cause) {
      if (request === generation.current) {
        if (unavailableRead(cause)) setData(null);
        setError(cause instanceof Error ? cause.message : "Settings unavailable.");
      }
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    void load();
    window.addEventListener("dozo-ra-settings", load);
    return () => { generation.current++; window.removeEventListener("dozo-ra-settings", load); };
  }, [enabled, load]);
  const set = useCallback((next: Settings) => {
    generation.current++; setData(next); setError("");
    window.dispatchEvent(new Event("dozo-ra-settings"));
  }, []);
  return { data, error, reload: load, set };
}
