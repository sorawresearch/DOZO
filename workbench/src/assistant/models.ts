// Which assistant models can be listed and chosen, and why not. Settings, the composer's model menu and the floating
// window's menu all read these rules. A row can be chosen when a message sent with it now would be accepted: the
// server's rule for a turn (dozo/assistant/store.py check_model) plus what /api/ra/sources reports.
import type { ModelChoice, PlanModel, Settings, SourcesRead, WorkspaceValues } from "./raApi";

// In the order they are tested: the first that applies is the one shown.
export type Reason = "Turned off for this workspace" | "Add a key" | "Not open to your account" | "Not installed" | "No models on the server"
  | "Not signed in" | "No models enabled" | "No server found" | "Status unavailable";
export type ModelRow = { choice: ModelChoice; label: string; current: boolean; under?: string; note?: "custom" };
export type MenuProvider = { provider: string; label: string; reason: Reason | null; rows: ModelRow[] };
export type MenuGroup = { id: "plan" | "hosted" | "local"; title: "Subscription plans" | "API providers" | "Local";
  pending: "checking" | "unavailable" | null; providers: MenuProvider[] };

/** A plan's models: what its tool reports, else the registry's known models. */
export function planModels(settings: Pick<Settings, "registry">, sources: SourcesRead, provider: string): PlanModel[] {
  return sources.plans.data?.[provider]?.models.length ? sources.plans.data[provider].models
    : (settings.registry.providers[provider]?.known ?? []).map(m => ({ ...m, default: false }));
}

/** The model IDs a provider offers this account: the workspace's enabled hosted models, an open plan's models, the profile's local list. */
export function availableModels(settings: Pick<Settings, "providers" | "plans" | "registry">,
  enabledModels: WorkspaceValues["enabled_models"], sources: SourcesRead, provider: string): string[] {
  const info = settings.providers[provider];
  if (!info) return [];
  if (info.kind === "local") return info.models;
  if (info.kind === "plan") return settings.plans[provider]?.allowed ? planModels(settings, sources, provider).map(m => m.id) : [];
  const selected = enabledModels[provider] ?? info.preselected;
  return info.models.filter(id => selected.includes(id));
}

/** Why none of a provider's models can be chosen now, or null. Facts only sources hold are not judged before sources are read. */
export function providerReason(settings: Settings, sources: SourcesRead, provider: string): Reason | null {
  const info = settings.providers[provider];
  const team = settings.workspace.values;
  if (!info || !team.providers[provider]?.enabled) return "Turned off for this workspace";
  if (info.kind === "hosted") {
    if (!settings.keys[provider]?.set) return "Add a key";
    return availableModels(settings, team.enabled_models, sources, provider).length ? null : "No models enabled";
  }
  if (info.kind === "plan") {
    if (!settings.plans[provider]?.allowed) return "Not open to your account";
    if (!sources.plans.data) return sources.plans.data === null ? "Status unavailable" : null;
    const status = sources.plans.data[provider];
    if (status?.allowed === false) return "Not open to your account";
    if (!status?.installed) return "Not installed";
    if (!status.sign_in || status.sign_in === "signed-out") return "Not signed in";
    return planModels(settings, sources, provider).length ? null : "No models enabled";
  }
  if (!sources.local.data) return sources.local.data === null ? "Status unavailable" : null;
  return sources.local.data.some(server => server.running) ? null : "No server found";
}

/** Local servers can accept completions without supporting model discovery. */
export function localServer(settings: Settings, sources: SourcesRead, choice: ModelChoice) {
  const endpoint = choice.endpoint ?? settings.workspace.values.providers.local?.base_url;
  return sources.local.data?.find(server => server.endpoint === endpoint);
}

/** Why a saved choice would be refused now, or null. */
export function choiceReason(settings: Settings, sources: SourcesRead, choice: ModelChoice): string | null {
  const reason = providerReason(settings, sources, choice.provider);
  if (reason && reason !== "No server found") return reason;
  const kind = settings.providers[choice.provider].kind;
  if (kind !== "hosted") {
    const status = kind === "local" ? sources.local : sources.plans;
    if (status.checking || status.data === undefined) return "Checking model status";
    if (status.error) return "Status unavailable";
  }
  if (kind === "local" && !localServer(settings, sources, choice)) return "Saved server unavailable";
  if (kind === "hosted" &&
      !availableModels(settings, settings.workspace.values.enabled_models, sources, choice.provider).includes(choice.model))
    return "Model not enabled for this workspace";
  return null;
}

/** A model's display name: the plan tool's, else the registry's (by ID or alias), else the ID. */
export function modelName(settings: Pick<Settings, "registry"> | null, sources: SourcesRead, choice: ModelChoice): string {
  return sources.plans.data?.[choice.provider]?.models.find(m => m.id === choice.model)?.name
    ?? settings?.registry.providers[choice.provider]?.known.find(m => m.id === choice.model || m.aliases?.includes(choice.model))?.name
    ?? choice.model;
}

function localRows(settings: Settings, sources: SourcesRead, current: ModelChoice): ModelRow[] {
  const base = settings.workspace.values.providers.local?.base_url;
  const order = (endpoint: string) => { const at = settings.local_endpoints.indexOf(endpoint); return at < 0 ? Infinity : at; };
  const running = (sources.local.data ?? []).filter(server => server.running).sort((a, b) => order(a.endpoint) - order(b.endpoint));
  const mine = current.provider === "local" ? current.endpoint ?? base : null;
  const rows: ModelRow[] = running.flatMap(server => server.models.map(model => ({
    choice: { provider: "local", model: model.id, ...(server.endpoint === base ? {} : { endpoint: server.endpoint }) },
    label: model.id, current: mine === server.endpoint && current.model === model.id,
    ...(running.length > 1 ? { under: new URL(server.endpoint).host } : {}),
  })));
  if (running.some(server => server.endpoint === mine) && !rows.some(row => row.current)) {
    const { effort: _effort, ...choice } = current;
    rows.push({ choice, label: current.model, current: true, note: "custom" });
  }
  return rows;
}

/** The model menu: plans, hosted providers, local servers. A group the profile has no provider for is left out. */
export function menuGroups(settings: Settings, sources: SourcesRead, current: ModelChoice): MenuGroup[] {
  const group = (id: MenuGroup["id"], title: MenuGroup["title"]): MenuGroup | null => {
    const names = Object.keys(settings.providers).filter(p => settings.providers[p].kind === id);
    if (!names.length) return null;
    const status = id === "local" ? sources.local : sources.plans;
    if (id !== "hosted" && !status.data) return { id, title, providers: [],
      pending: status.checking || status.data === undefined ? "checking" : "unavailable" };
    return { id, title, pending: null, providers: names.map(provider => {
      const ready = providerReason(settings, sources, provider);
      const rows: ModelRow[] = ready ? [] : id === "local" ? localRows(settings, sources, current)
        : availableModels(settings, settings.workspace.values.enabled_models, sources, provider).map(model => ({
          choice: { provider, model }, label: modelName(settings, sources, { provider, model }),
          current: current.provider === provider && current.model === model }));
      // A local server that answers with nothing loaded still shows, with the reason. (A model ID typed by hand
      // is a row of its own, so the saved choice is not refused.)
      const reason: Reason | null = ready ?? (id === "local" && !rows.length ? "No models on the server" : null);
      return { provider, label: settings.providers[provider].label, reason, rows };
    }) };
  };
  return [group("plan", "Subscription plans"), group("hosted", "API providers"), group("local", "Local")].filter(g => g !== null);
}

/** Sources are read again once their last answer is older than this. */
export function sourcesStale(answeredAt: number | null, now: number, maxAgeMs = 60000): boolean {
  return answeredAt == null || now - answeredAt > maxAgeMs;
}
