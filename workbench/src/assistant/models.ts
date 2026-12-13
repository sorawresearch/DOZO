// Which assistant models can be listed and chosen, and why not. Settings, the composer's model menu and the floating
// window's menu all read these rules. A row can be chosen when a message sent with it now would be accepted: the
// server's rule for a turn (dozo/assistant/store.py check_model) plus what /api/ra/sources reports.
import type { ModelChoice, PlanModel, Settings, SourcesRead, WorkspaceValues } from "./raApi";

// In the order they are tested: the first that applies is the one shown.
export type Reason = "Turned off for this workspace" | "Add a key" | "Not open to your account" | "Not installed"
  | "Not signed in" | "No models enabled" | "No server found" | "No models on the server" | "Status unavailable";
export type ModelRow = { choice: ModelChoice; label: string; current: boolean; under?: string; note?: "custom" };
export type MenuProvider = { provider: string; label: string; rows: ModelRow[] };

/** Hosted catalogs are already in settings. Only accessible plans and local servers need a live check. */
export function needsSources(settings: Settings, provider: string) {
  const kind = settings.providers[provider]?.kind;
  return !!settings.workspace.values.providers[provider]?.enabled &&
    (kind === "local" || (kind === "plan" && !!settings.plans[provider]?.allowed));
}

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
export function providerReason(settings: Settings, sources: SourcesRead, provider: string, team = settings.workspace.values): Reason | null {
  const info = settings.providers[provider];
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
  if (kind !== "local") {
    const ids = availableModels(settings, settings.workspace.values.enabled_models, sources, choice.provider);
    const alias = kind === "plan" && settings.registry.providers[choice.provider]?.known.some(
      m => ids.includes(m.id) && m.aliases?.includes(choice.model));
    if (!ids.includes(choice.model) && !alias) return "Model not enabled for this workspace";
  }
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
  const rows: ModelRow[] = running.flatMap(server => server.models.map(model => {
    const selected = mine === server.endpoint && current.model === model.id;
    // Keep an explicit pin even if the workspace has since adopted that server as its default.
    const pinned = server.endpoint !== base || (selected && current.endpoint !== undefined);
    return {
      choice: { provider: "local", model: model.id, ...(pinned ? { endpoint: server.endpoint } : {}) },
      label: model.id, current: selected,
      ...(running.length > 1 ? { under: new URL(server.endpoint).host } : {}),
    };
  }));
  if (running.some(server => server.endpoint === mine) && !rows.some(row => row.current)) {
    const { effort: _effort, context_window: _budget, ...choice } = current;
    rows.push({ choice, label: current.model, current: true, note: "custom" });
  }
  return rows;
}

/** One group per usable provider. Setup and diagnostics belong to Assistant settings. */
export function menuProviders(settings: Settings, sources: SourcesRead, current: ModelChoice): MenuProvider[] {
  const result: MenuProvider[] = [];
  for (const [provider, info] of Object.entries(settings.providers)) {
    if (info.kind === "plan" && !sources.plans.data) continue;
    if (providerReason(settings, sources, provider)) continue;
    const rows = info.kind === "local" ? localRows(settings, sources, current)
      : availableModels(settings, settings.workspace.values.enabled_models, sources, provider).map(model => ({
          choice: { provider, model }, label: modelName(settings, sources, { provider, model }),
          current: current.provider === provider && current.model === model }));
    if (rows.length) result.push({ provider, label: info.label, rows });
  }
  return result;
}

/** Providers that cannot be chosen, each with the reason, so the menu can say why. A provider whose sources
 * are still being read is left out until they answer. */
export function menuUnavailable(settings: Settings, sources: SourcesRead, current: ModelChoice): { provider: string; label: string; reason: Reason }[] {
  const ready = new Set(menuProviders(settings, sources, current).map(p => p.provider));
  return Object.entries(settings.providers).flatMap(([provider, info]) => {
    if (ready.has(provider)) return [];
    const reason = providerReason(settings, sources, provider) ?? (info.kind === "local" && sources.local.data ? "No models on the server" : null);
    return reason ? [{ provider, label: info.label, reason }] : [];
  });
}

/** Sources are read again once their last answer is older than this. */
export function sourcesStale(answeredAt: number | null, now: number, maxAgeMs = 60000): boolean {
  return answeredAt == null || now - answeredAt > maxAgeMs;
}
