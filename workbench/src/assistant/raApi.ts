// Research assistant API. Server: web/ra_api.py and dozo/assistant/. Design: design/prototype/RAFlow.dc.html.
import { readJson, unavailableRead } from "../access/api";
import { site } from "../site";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sourcesStale } from "./models";

export type Permission = "allow" | "ask" | "off";
// Omitted effort and context_window use automatic settings. Only local models can pin an endpoint.
export type ModelChoice = { provider: string; model: string; effort?: string; context_window?: number; endpoint?: string };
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
  // Site administrators only: the accounts each plan is opened to, those the deployment profile lists, and the
  // revision a change must name. null for everyone else.
  plan_access: { revision: string; accounts: Record<string, string[]>; profile: Record<string, string[]> } | null;
  tools: { name: string; label: string; kind: "read" | "act"; description: string }[];
  agent: { ready: boolean; message: string | null; node_version: string | null; minimum_node_version: string };
  spent_today_usd: number;
};
// The composer's saved workspace and the Settings draft share the same model capabilities.
export function modelOptions(s: Settings, choice: ModelChoice, sources: SourcesRead, team = s.workspace.values) {
  const provider = s.providers[choice.provider];
  const endpoint = choice.endpoint ?? team.providers.local?.base_url;
  const live = provider?.kind === "local"
    ? sources.local.data?.find(server => server.endpoint === endpoint)?.models.find(m => m.id === choice.model)
    : provider?.kind === "plan" ? sources.plans.data?.[choice.provider]?.models.find(m => m.id === choice.model)
    : provider?.details[choice.model];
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
// Each group can answer independently. Undefined means not read yet, null means no usable answer.
export type SourcesRead = { [K in keyof Sources]: {
  data: Sources[K] | null | undefined; checking: boolean; error: string;
} };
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
  | { seq: number; at: number; type: "approval"; id: string; tool: string; name: string; label: string; describe: string; kind?: "read" | "act";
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
  active_user_seq: number | null;
  partial: { text: string; thinking: string } | null;
  revision: number | null;
};
export type PageContext = { label: string; items: string[]; url?: string; tables?: { caption: string; columns: string[]; rows: string[][] }[]; selection?: string };

async function call<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json", "X-Workcell-Action": "assistant" }, body: JSON.stringify(body),
  };
  return readJson<T>("/api/ra/" + path, { ...init, signal });
}

export const ra = {
  settings: (signal?: AbortSignal) => call<Settings>("settings", undefined, signal),
  launcher: () => call<Scoped<PersonalValues>>("launcher"),
  saveBatch: (changes: Partial<Record<"workspace" | "account", { values: object; revision: number }>>, signal?: AbortSignal) =>
    call<Settings>("settings", { changes }, signal),
  setKey: (provider: string, key: string | null) => call<Settings>("keys", { provider, key }),
  sources: <K extends keyof Sources>(kind: K, signal: AbortSignal) => call<Pick<Sources, K>>("sources?kind=" + kind, undefined, signal),
  refreshModels: (provider: string) => call<Settings>("models/refresh", { provider }),
  planAccess: (engine: string, accounts: string[], revision: string) => call<Settings>("plan-access", { engine, accounts, revision }),
  sessions: () => call<{ sessions: SessionSummary[]; running: string[] }>("sessions"),
  create: (title: string, origin: "page" | "window", signal: AbortSignal) => call<SessionSummary>("sessions", { title, origin }, signal),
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
  send: (id: string, text: string, place: "chat" | "window", context: PageContext | null, signal: AbortSignal) =>
    call<{ id: string }>(`sessions/${id}/turns`, { text, place, context }, signal),
  stop: (id: string) => call(`sessions/${id}/stop`, {}),
  decide: (id: string, approval: string, decision: "approve" | "deny") => call(`sessions/${id}/approvals`, { id: approval, decision }),
  rename: (id: string, change: { title?: string; pinned?: boolean }) => call<SessionSummary>(`sessions/${id}/rename`, change),
  remove: (id: string) => call(`sessions/${id}/delete`, {}),
  fork: (id: string, seq: number, signal: AbortSignal) => call<{ session: SessionSummary; text: string }>(`sessions/${id}/fork`, { seq }, signal),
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
  const [activeUserSeq, setActiveUserSeq] = useState<number | null>(null);
  const [partial, setPartial] = useState<Poll["partial"]>(null);
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const cursor = useRef(0);
  const [currentId, selectId] = useState(id);
  if (currentId !== id) {
    selectId(id);
    setEvents([]); setState("idle"); setActiveUserSeq(null); setPartial(null); setSession(null); setError(""); cursor.current = 0;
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
          setActiveUserSeq(data.active_user_seq);
          setState(data.state); setPartial(data.partial); setSession(data.session); setError("");
          if (data.state !== "running") return;
        } catch (cause) {
          if (stopped || abort.signal.aborted) return;
          setError(cause instanceof Error ? cause.message : "The conversation could not be read.");
          if (unavailableRead(cause)) {
            setEvents([]); setState("idle"); setActiveUserSeq(null); setPartial(null); setSession(null); cursor.current = 0;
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
  // Both the transcript and Details use the same turn boundary. Sending a new message
  // cannot restart an unfinished tool from a previous turn.
  const liveFrom = useMemo(() => {
    if (state !== "running" || activeUserSeq == null) return recorded.length;
    const user = recorded.findIndex(e => e.type === "user" && e.seq === activeUserSeq);
    return user < 0 ? recorded.length : user + 1;
  }, [recorded, state, activeUserSeq]);
  return { events: recorded, liveFrom, state, partial, session, error, refresh, pending: !!id && !session && !error };
}

export function useSettings(enabled = true) {
  const [data, setData] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  // A permission change can revoke plan access without changing the account or workspace.
  // Retire callbacks held by outstanding writes as well as cancelling the active read.
  const generation = useRef(0);
  const [scope, setScope] = useState(0);
  const reader = useRef(Symbol());
  const pending = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    if (!enabled || generation.current !== scope) return;
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    try {
      const next = await ra.settings(request.signal);
      if (!request.signal.aborted) { setData(next); setError(""); return next; }
    } catch (cause) {
      if (!request.signal.aborted) {
        if (unavailableRead(cause)) setData(null);
        setError(cause instanceof Error ? cause.message : "Settings unavailable.");
      }
    }
  }, [enabled, scope]);
  useEffect(() => {
    const changed = () => {
      pending.current?.abort();
      setData(null); setError("");
      setScope(++generation.current);
    };
    window.addEventListener("dozo:session-changed", changed);
    return () => window.removeEventListener("dozo:session-changed", changed);
  }, []);
  useEffect(() => {
    if (!enabled) { setData(null); setError(""); return; }
    void load();
    const refresh = (event: Event) => {
      if ((event as CustomEvent).detail !== reader.current) void load();
    };
    window.addEventListener("dozo-ra-settings", refresh);
    return () => {
      pending.current?.abort();
      window.removeEventListener("dozo-ra-settings", refresh);
    };
  }, [enabled, load]);
  const set = useCallback((next: Settings) => {
    if (generation.current !== scope) return;
    pending.current?.abort(); setData(next); setError("");
    window.dispatchEvent(new CustomEvent("dozo-ra-settings", { detail: reader.current }));
  }, [scope]);
  return { data, error, reload: load, set, scope };
}

const unread = { data: undefined, checking: false, error: "" };
const initialSources: SourcesRead = { plans: unread, local: unread };

/** Independent plan and Local checks share the session lifetime. Access loss retires both replies. */
export function useSources(auto = false) {
  const [sources, setSources] = useState(initialSources);
  const pending = useRef<AbortController | null>(null);
  const answeredAt = useRef<number | null>(null);
  const load = useCallback(() => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setSources(last => ({ local: { ...last.local, checking: true }, plans: { ...last.plans, checking: true } }));
    const check = async (kind: keyof Sources) => {
      try {
        const next = await ra.sources(kind, controller.signal);
        if (controller.signal.aborted) return;
        setSources(last => ({ ...last, [kind]: { data: next[kind], checking: false, error: "" } }));
        return true;
      } catch (cause) {
        if (controller.signal.aborted) return;
        const error = cause instanceof Error ? cause.message : "Status unavailable.";
        if (unavailableRead(cause)) {
          controller.abort();
          const denied = { data: null, checking: false, error };
          setSources({ plans: denied, local: denied });
        } else {
          setSources(last => ({ ...last, [kind]: { data: last[kind].data ?? null, checking: false, error } }));
        }
      }
    };
    void Promise.all([check("local"), check("plans")]).then(ok => {
      if (pending.current !== controller) return;
      pending.current = null;
      answeredAt.current = ok.every(Boolean) ? Date.now() : null;
    });
  }, []);
  const loadIfStale = useCallback(() => { if (!pending.current && sourcesStale(answeredAt.current, Date.now())) load(); }, [load]);
  useEffect(() => { if (auto) loadIfStale(); }, [auto, loadIfStale]);
  useEffect(() => {
    const changed = () => {
      pending.current?.abort();
      pending.current = null;
      answeredAt.current = null;
      setSources(initialSources);
      if (auto) load();
    };
    window.addEventListener("dozo:session-changed", changed);
    return () => window.removeEventListener("dozo:session-changed", changed);
  }, [auto, load]);
  useEffect(() => () => { pending.current?.abort(); pending.current = null; }, []);
  return { sources, checking: sources.local.checking || sources.plans.checking,
    error: sources.local.error || sources.plans.error, load, loadIfStale };
}
