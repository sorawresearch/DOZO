// Research assistant settings. Personal settings belong to you in this workspace; providers, tools,
// limits and instructions belong to the workspace and are changed by its editors. Both save with a
// revision, so a change made elsewhere is never overwritten. Design: design/prototype/RASettings.dc.html.
// Server contract (web/ra_api.py through raApi.ts): POST /api/ra/settings saves both drafts in one batch,
// /api/ra/keys stores or clears a provider key, /api/ra/models/refresh re-reads a provider's model list and
// /api/ra/plan-access (site administrators) chooses who may use a signed-in plan. Each returns the whole
// Settings, which replaces the page's copy. Site administrators also read /api/admin/directory for the account list.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { RAMark } from "./RAMark";
import { ContextWindow } from "./ContextWindow";
import { ProviderMark } from "./ProviderMark";
import { readJson, unavailableRead, type Account, type Directory } from "../access/api";
import { Select } from "../ui/Select";
import { Banner, Icon, PanelPending, Segmented, Skeleton, Time, type IconName } from "../ui";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { availableModels, planModels as planModelsOf, providerReason } from "./models";
import { modelOptions, ra, useSources, type ModelChoice, type PersonalValues, type Permission, type Settings, type SourcesRead,
  type WorkspaceValues } from "./raApi";

/**
 * The settings read the assistant page owns: `data` is the last successful read (null before it or after access
 * loss), `error` the latest failure, `reload` reads again and `set` installs a Settings a write returned.
 */
type State = { data: Settings | null; error: string; reload: () => Promise<Settings | undefined>; set: (s: Settings) => void };
const outside = () => false;

/** One settings card with its scope badge: "Workspace · editors" (shared, editor-only) or "Personal". */
function Section({ id, icon, title, note, scope, children }: { id: string; icon: IconName; title: string; note: string; scope: "workspace" | "personal"; children: ReactNode }) {
  return <section className="card ras-section" id={"ras-" + id} aria-labelledby={"ras-h-" + id}>
    <header><Icon name={icon} size={18} /><div><h2 id={"ras-h-" + id}>{title}</h2><span className="label">{note}</span></div>
      <span className={"ras-scope " + scope}><Icon name={scope === "workspace" ? "lock" : "user"} size={12} />{scope === "workspace" ? "Workspace · editors" : "Personal"}</span></header>
    {children}
  </section>;
}
/** A label and optional note beside one setting's controls. */
function Row({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return <div className="ras-row"><div className="ras-k"><span>{label}</span>{note && <small>{note}</small>}</div><div className="ras-v">{children}</div></div>;
}
/** An accessible on/off switch; `on` undefined (not loaded) draws a dash instead of a guess. */
function Switch({ on, label, disabled, onChange }: { on: boolean | undefined; label: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  if (on === undefined) return <span className="label">—</span>;
  return <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={"ra-switch" + (on ? " on" : "")} onClick={() => onChange(!on)}><i /></button>;
}

/**
 * The workspace's enabled models for one hosted provider: the provider's last fetched list with a checkbox per
 * model, a filter once it is long, and Refresh for editors. A failed refresh keeps showing the last list with
 * its time. Viewers see the list read-only.
 */
function HostedModels({ info, selected, editor, busy, onChange, onRefresh }: {
  info: Settings["providers"][string]; selected: string[]; editor: boolean; busy: boolean;
  onChange: (models: string[]) => void; onRefresh: () => void;
}) {
  const [filter, setFilter] = useState("");
  const shown = info.models.filter(id => id.toLowerCase().includes(filter.trim().toLowerCase()));
  return <div className="ras-catalog">
    <div className="ras-catalog-head"><b>Workspace models</b>
      {editor && <button type="button" className="btn sm" disabled={busy} onClick={onRefresh} aria-label={"Refresh " + info.label + " models"}>Refresh models</button>}</div>
    {info.fetched_at !== null && <small className="ras-provider-note">Updated <Time at={info.fetched_at} /> · {selected.length} of {info.models.length} enabled</small>}
    {info.error && <small role="status">{info.checked_at !== null && <><Time at={info.checked_at} />{" · "}</>}{info.error} {info.fetched_at !== null ? "Showing the last saved list." : "Refresh to try again."}</small>}
    {info.fetched_at === null && !info.error && <small className="ras-provider-note">Refresh to load models for this key.</small>}
    {info.fetched_at !== null && !info.models.length && <small className="ras-provider-note">The provider returned no models.</small>}
    {info.models.length > 12 && <input className="input" type="search" placeholder="Filter models" aria-label={"Filter " + info.label + " models"} value={filter} onChange={e => setFilter(e.target.value)} />}
    {!!info.models.length && <div className="ras-catalog-list" role="group" aria-label={info.label + " workspace models"}>
      {shown.map(id => <label key={id}><input type="checkbox" checked={selected.includes(id)} disabled={!editor || busy}
        onChange={e => onChange(e.target.checked ? [...selected, id] : selected.filter(x => x !== id))} /><span>{id}</span></label>)}
      {!shown.length && <small>No matching models.</small>}
    </div>}
  </div>;
}

const APPS: Record<string, { app: string; login: string }> = {
  "claude-code": { app: "Claude Code", login: "claude auth login" }, codex: { app: "Codex", login: "codex login" } };
const SIGN_IN: Record<string, string> = { claude: "Signed in with a Claude plan", chatgpt: "Signed in with ChatGPT",
  "api-key": "Signed in with an API key" };

// What the Simulation Computer reports about a plan, in one sentence for its provider card.
function PlanStatus({ engine, allowed, admin, sources }: { engine: string; allowed: boolean; admin: boolean; sources: SourcesRead }) {
  const app = APPS[engine]?.app ?? engine;
  if (!allowed) return <small className="ras-provider-note">{app} isn't open to your account. {admin
    ? "Choose the accounts that may use it." : "A site administrator can open it to you."}</small>;
  const plan = sources.plans.data?.[engine];
  if (sources.plans.data === undefined) return <small className="ras-provider-note" role="status">Checking the Simulation Computer…</small>;
  if (!plan) return <small className="ras-provider-note">Plan status is unavailable. Check again shortly.</small>;
  if (!plan.installed) return <small className="ras-provider-note">{app} isn't installed on the Simulation Computer.</small>;
  if (plan.sign_in === "signed-out" || plan.sign_in === null)
    return <small className="ras-provider-note">{plan.version ?? app} · Not signed in. Sign in on the Simulation Computer with <code>{APPS[engine]?.login}</code>.</small>;
  return <small className="ras-provider-note">{plan.version ?? app} · {SIGN_IN[plan.sign_in]}{plan.error ? " · " + plan.error : ""}</small>;
}

// A site administrator's choice of the accounts that may use one plan. Accounts the deployment profile lists stay on.
function PlanAccounts({ app, shipped, chosen, accounts, busy, onChange }: { app: string; shipped: string[]; chosen: string[];
  accounts: Account[] | null | undefined; busy: boolean; onChange: (accounts: string[]) => void }) {
  // A deleted account can still be in the saved grants. Disabled accounts remain in the directory.
  const members = new Set(accounts?.map(a => a.user));
  const current = chosen.filter(user => members.has(user));
  return <div className="ras-catalog">
    <div className="ras-catalog-head"><b>Who may use it</b></div>
    <small className="ras-provider-note">Site administrators choose. Open a plan only to the person whose plan is signed in, unless your organization has the provider's approval to share it.</small>
    {accounts === undefined ? <small className="ras-provider-note" role="status">Loading accounts…</small>
      : accounts === null ? <small className="ras-provider-note">The account list is unavailable. Reload the page to try again.</small>
      : <div className="ras-catalog-list" role="group" aria-label={"Accounts that may use " + app}>
        {accounts.map(({ user, enabled }) => {
          const listed = shipped.includes(user);
          return <label key={user}><input type="checkbox" aria-label={user} checked={listed || current.includes(user)} disabled={busy || listed}
            onChange={e => onChange(e.target.checked ? [...current, user] : current.filter(x => x !== user))} />
            <span>{user}{listed ? " · deployment profile" : enabled ? "" : " · disabled"}</span></label>;
        })}
      </div>}
  </div>;
}

/**
 * The Assistant settings view on the assistant page. Keeps two drafts, workspace values (editors only) and the
 * caller's personal values, against `base`, the Settings they were started from. Save sends only the dirty
 * drafts with their revisions; a revision conflict reports the server's message and the drafts stay for review.
 * A server refresh replaces a draft only while it is clean, and losing editor access resets the workspace draft
 * to the server's values. Losing access to the settings (`data` null) clears every draft, key field and message.
 * A dirty draft asks before page navigation discards it. A `?provider=` link scrolls to that provider's card.
 * @param props.state The page's settings read (see `State`).
 */
export default function AssistantSettings({ state }: { state: State }) {
  const { data, error, reload, set } = state;
  const [base, setBase] = useState<Settings | null>(null);
  const [workspaceDraft, setTeam] = useState<WorkspaceValues | null>(null);
  const [personalDraft, setMine] = useState<PersonalValues | null>(null);
  // Never draw a previous draft between access loss and the effect that clears it.
  const team = data ? workspaceDraft : null;
  const mine = data ? personalDraft : null;
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "danger" | "success"; text: string } | null>(null);
  const [editingLocal, setEditingLocal] = useState<Partial<Record<"chat" | "window", boolean>>>({});
  const [keyDraft, setKeyDraft] = useState<Record<string, string>>({});
  const { sources, checking, error: sourceError, load: loadSources } = useSources(true);
  // The site's accounts, read only for a site administrator, who chooses who may use each plan.
  const admin = !!data?.plan_access;
  const [directory, setDirectory] = useState<Account[] | null | undefined>(undefined);
  const [directoryStatus, setDirectoryStatus] = useState<"pending" | "ready" | "failed">("pending");
  const [planDraft, setPlanDraft] = useState<Record<string, string[]>>({});
  useEffect(() => {
    if (!admin) { setDirectory(undefined); setDirectoryStatus("pending"); return; }
    let pending: AbortController | undefined;
    const refresh = async () => {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      setDirectoryStatus("pending");
      try {
        const next = await readJson<Directory>("/api/admin/directory", { signal: controller.signal });
        if (!controller.signal.aborted) { setDirectory(next.accounts); setDirectoryStatus("ready"); }
      } catch (cause) {
        if (controller.signal.aborted) return;
        setDirectory(last => unavailableRead(cause) ? null : last ?? null);
        setDirectoryStatus("failed");
      }
    };
    void refresh();
    window.addEventListener("dozo:directory-changed", refresh);
    return () => { pending?.abort(); window.removeEventListener("dozo:directory-changed", refresh); };
  }, [admin]);
  // A "Set up" link names the provider whose card to show.
  const drafted = !!base;
  useEffect(() => {
    const provider = new URLSearchParams(location.search).get("provider");
    if (drafted && provider) document.getElementById("ras-provider-" + provider)?.scrollIntoView({ block: "center" });
  }, [drafted]);
  const teamDirty = !!base && !!team && JSON.stringify(team) !== JSON.stringify(base.workspace.values);
  const mineDirty = !!base && !!mine && JSON.stringify(mine) !== JSON.stringify(base.personal.values);
  // Reconcile drafts with each server read; see the component comment for the rules.
  useEffect(() => {
    if (!data) {
      setBase(null); setTeam(null); setMine(null); setKeyDraft({}); setEditingLocal({}); setMessage(null);
    } else if (base?.editor && !data.editor) {
      setTeam(data.workspace.values); setKeyDraft({});
      if (!mineDirty) setMine(data.personal.values);
      setBase({...data, personal:mineDirty ? base.personal : data.personal});
    } else if (!teamDirty && !mineDirty) {
      setBase(data); setTeam(data.workspace.values); setMine(data.personal.values);
    }
  }, [data, base?.editor, teamDirty, mineDirty]);
  async function reloadDraft() {
    const next = await reload();
    if (next) { setBase(next); setTeam(next.workspace.values); setMine(next.personal.values); setMessage(null); }
  }
  useDraftNavigationGuard((teamDirty || mineDirty) && !saving, "Discard your unsaved assistant settings?", outside);
  const loaded = !!base && !!data && !!team && !!mine;
  const editor = loaded && data.editor;
  const changes = (loaded && teamDirty ? Object.keys(team).filter(k => JSON.stringify(team[k as keyof WorkspaceValues]) !== JSON.stringify(data.workspace.values[k as keyof WorkspaceValues])) : [])
    .concat(loaded && mineDirty ? Object.keys(mine).filter(k => JSON.stringify(mine[k as keyof PersonalValues]) !== JSON.stringify(data.personal.values[k as keyof PersonalValues])) : []);
  const words: Record<string, string> = { providers: "Providers", tools: "Tools", limits: "Limits", instructions: "Instructions", models: "Models", enabled_models: "Workspace models",
    max_output_tokens: "Longest answer", page_context: "Page context", launcher: "Launcher", retention_days: "Keep conversations" };

  async function save() {
    if (error || !loaded) return;
    setSaving(true); setMessage(null);
    try {
      const next = await ra.saveBatch({
        ...(teamDirty ? { workspace: { values: team!, revision: base!.workspace.revision } } : {}),
        ...(mineDirty ? { account: { values: mine!, revision: base!.personal.revision } } : {}),
      });
      setBase(next); set(next); setTeam(next.workspace.values); setMine(next.personal.values);
      setEditingLocal({}); setMessage({ tone: "success", text: "Settings saved." });
    } catch (cause) {
      if (unavailableRead(cause)) void reload();
      setMessage({ tone: "danger", text: cause instanceof Error ? cause.message : "Settings could not be saved." });
    } finally { setSaving(false); }
  }
  // Store (`value`) or clear (null) a provider key. A hosted key is checked by listing its models, shown as
  // "discovering"; a local server change re-reads the local model sources.
  async function key(provider: string, value: string | null) {
    if (error) return;
    const local = data!.providers[provider].kind === "local";
    setSaving(true); setMessage(null); setDiscovering(value && !local ? provider : null);
    try {
      set(await ra.setKey(provider, value));
      setKeyDraft(d => ({ ...d, [provider]: "" }));
      if (local) loadSources();
    }
    catch (cause) { if (unavailableRead(cause)) void reload(); setMessage({ tone: "danger", text: cause instanceof Error ? cause.message : "The key could not be saved." }); }
    finally { setSaving(false); setDiscovering(null); }
  }
  async function refresh(provider: string) {
    if (error) return;
    setSaving(true); setMessage(null); setDiscovering(provider);
    try { set(await ra.refreshModels(provider)); }
    catch (cause) { if (unavailableRead(cause)) void reload(); setMessage({ tone: "danger", text: cause instanceof Error ? cause.message : "Could not refresh models." }); }
    finally { setSaving(false); setDiscovering(null); }
  }
  // Save which accounts may use a signed-in plan. The choice shows at once (`planDraft`) and is dropped after the
  // reply, which then carries the saved list.
  async function openPlan(engine: string, accounts: string[]) {
    const access = data!.plan_access;
    if (error || !access) return;
    setPlanDraft(d => ({ ...d, [engine]: accounts })); setMessage(null);
    try {
      set(await ra.planAccess(engine, accounts, access.revision));
      loadSources();
      setMessage({ tone: "success", text: "Plan access saved." });
    } catch (cause) {
      if (unavailableRead(cause)) void reload();
      setMessage({ tone: "danger", text: cause instanceof Error ? cause.message : "Plan access could not be saved." });
    } finally { setPlanDraft(({ [engine]: _saved, ...rest }) => rest); }
  }
  function discard() { setEditingLocal({}); setBase(data); setTeam(data!.workspace.values); setMine(data!.personal.values); setMessage(null); }
  const kind = (provider: string) => data?.providers[provider]?.kind ?? "hosted";
  const planModels = (provider: string) => data ? planModelsOf(data, sources, provider) : [];
  const available = (provider: string) => loaded ? availableModels(data, team.enabled_models, sources, provider) : [];
  // Providers a model can be chosen from: plans once the Simulation Computer reported them, local servers that are
  // enabled and serving, and hosted providers without a blocking reason.
  const enabled = loaded ? Object.entries(data.providers).filter(([p, info]) => {
    if (info.kind === "plan" && !sources.plans.data) return false;
    if (info.kind === "local") return team.providers[p]?.enabled && sources.local.data?.length;
    return !providerReason(data, sources, p, team);
  }) : [];
  const label = (effort: string) => data?.registry.efforts.find(e => e.id === effort)?.label ?? effort;
  // The provider, server and model selects for one place the assistant answers (the page or the floating window).
  const model = (place: "chat" | "window", title: string, note: string) => {
    if (!loaded) return <Row label={title} note={note}>{!error && <Skeleton width="80%" height={32} />}</Row>;
    const choice = mine.models[place];
    const ids = available(choice.provider);
    const local = kind(choice.provider) === "local";
    const providerAvailable = enabled.some(([p]) => p === choice.provider);
    const chooseModel = (provider: string, id: string, extra: Partial<ModelChoice> = {}) =>
      setMine({ ...mine, models: { ...mine.models, [place]: { provider, model: id, ...extra } } });
    const opts = modelOptions(data, choice, sources, team);
    const defaultServer = team.providers.local?.base_url;
    const server = local ? sources.local.data?.find(entry => entry.endpoint === (choice.endpoint ?? defaultServer)) : undefined;
    const names = kind(choice.provider) === "plan" ? Object.fromEntries(planModels(choice.provider).map(m => [m.id, m.name])) : {};
    return <Row label={title} note={note}>
      <Select className="input" aria-label={title + " provider"} value={providerAvailable ? choice.provider : ""}
        onValueChange={provider => {
          const id = available(provider)[0] ?? "";
          setEditingLocal({ ...editingLocal, [place]: kind(provider) === "local" && !id });
          chooseModel(provider, id);
        }}>
        {!providerAvailable && <option value="" disabled>Choose an enabled provider</option>}
        {enabled.map(([p, info]) => <option key={p} value={p}>{info.label}</option>)}
      </Select>
      {local && providerAvailable ? <>
        <Select className="input mono" aria-label={title + " local server"} value={choice.endpoint ?? defaultServer ?? ""}
          onValueChange={endpoint => chooseModel("local", choice.model, endpoint === defaultServer ? {} : { endpoint })}>
          {data.local_endpoints.map(endpoint => <option key={endpoint} value={endpoint}>{endpoint}</option>)}
        </Select>
        {!!server?.models.length && <Select className="input mono" aria-label={title + " local model"}
          value={server.models.some(m => m.id === choice.model) ? choice.model : ""}
          onValueChange={id => { setEditingLocal({ ...editingLocal, [place]: false }); chooseModel("local", id, choice.endpoint ? { endpoint: choice.endpoint } : {}); }}>
          {!server.models.some(m => m.id === choice.model) && <option value="" disabled>Choose a served model</option>}
          {server.models.map(m => <option key={m.id} value={m.id}>{m.id}</option>)}
        </Select>}
        {editingLocal[place] ? <input className="input mono" aria-label={title + " local model ID"} maxLength={120} value={choice.model}
          onChange={e => chooseModel("local", e.target.value, choice.endpoint ? { endpoint: choice.endpoint } : {})} autoFocus />
          : <code className="ras-local-id">{choice.model}</code>}
        <button className="btn sm" type="button" aria-label={(editingLocal[place] ? "Finish editing " : "Edit ") + title + " local model ID"}
          onClick={() => setEditingLocal({ ...editingLocal, [place]: !editingLocal[place] })}><Icon name={editingLocal[place] ? "check" : "edit"} size={14} /></button>
      </> : <Select className="input mono" aria-label={title + " model"} value={providerAvailable && ids.includes(choice.model) ? choice.model : ""}
        disabled={!providerAvailable || !ids.length} onValueChange={id => chooseModel(choice.provider, id)}>
        {(!providerAvailable || !ids.includes(choice.model)) && <option value="" disabled>Choose an enabled model</option>}
        {providerAvailable && ids.map(id => <option key={id} value={id}>{names[id] && names[id] !== id ? `${names[id]} · ${id}` : id}</option>)}
      </Select>}
      {providerAvailable && (local || ids.includes(choice.model)) && <div className="ras-model-facts">
        {opts.efforts.length ? <Select className="input" aria-label={title + " effort"}
          value={choice.effort && opts.efforts.includes(choice.effort) ? choice.effort : ""}
          onValueChange={effort => {
            const { effort: _previous, ...rest } = choice;
            setMine({ ...mine, models: { ...mine.models, [place]: effort ? { ...rest, effort } : rest } });
          }}>
          <option value="">{opts.effort_default ? "Default · " + label(opts.effort_default) : "Provider default"}</option>
          {opts.efforts.map(effort => <option key={effort} value={effort}>{label(effort)}</option>)}
        </Select> : <small className="ras-provider-note">No effort setting is documented for this model.</small>}
        <ContextWindow choice={choice} maximum={opts.window} label={title + " context window"}
          onChange={next => setMine({ ...mine, models: { ...mine.models, [place]: next } })} />
        {local && server && !server.running && <small className="ras-provider-note">Server not reachable</small>}
        {choice.effort && !opts.efforts.includes(choice.effort) && <small className="ras-provider-note">
          {label(choice.effort)} isn't listed for this model, so the default applies.</small>}
        {opts.note && <small className="ras-provider-note">{opts.note}</small>}
      </div>}
    </Row>;
  };

  // A provider turns on only once it works: a key that listed models, a model server that answers, or a plan opened
  // to this account and signed in on the Simulation Computer. Turning one off is always allowed.
  const verified = (p: string, info: Settings["providers"][string]) => loaded && (info.kind === "hosted" ? !!data.keys[p]?.set && info.fetched_at !== null
    : info.kind === "local" ? !!sources.local.data?.find(e => e.endpoint === team.providers.local.base_url)?.running
    : !!data.plans[p]?.allowed && !!sources.plans.data?.[p]?.installed && ![null, "signed-out"].includes(sources.plans.data[p].sign_in));
  const providerCard = (p: string, info: Settings["providers"][string]) => {
          if (!loaded) return null;
          const k = data.keys[p], local = info.kind === "local", plan = info.kind === "plan", on = team.providers[p].enabled;
          const status = local ? sources.local : sources.plans;
          const ready = (info.kind === "hosted" || (!status.checking && !status.error)) && verified(p, info);
          const keyEndpoint = local && k?.set ? k.endpoint ?? data.workspace.values.providers[p].base_url : null;
          return <div key={p} id={"ras-provider-" + p} className={"ras-provider" + (on ? " on" : "")}>
            <header><span className={"ras-logo " + p}><ProviderMark provider={p} /></span><div><b>{info.label}</b><small>{info.api}</small></div>
              <Switch on={on} label={"Use " + info.label} disabled={!editor || (!on && !ready)} onChange={v => setTeam({ ...team, providers: { ...team.providers, [p]: { ...team.providers[p], enabled: v } } })} /></header>
            {!on && !ready && !plan && <small className="ras-provider-note">{local
              ? `Start a model server at ${team.providers.local.base_url} to turn this on.` : "Save a key that lists models to turn this on."}</small>}
            {info.base_url && <small className="ras-provider-note">API endpoint · <code>{info.base_url}</code></small>}
            {plan && <>
              <PlanStatus engine={p} allowed={!!data.plans[p]?.allowed} admin={!!data.plan_access} sources={sources} />
              <small className="ras-provider-note">Runs the {APPS[p]?.app ?? info.label} signed in on the Simulation Computer, under that account's plan and terms. The assistant does not price plan usage.</small>
              {data.plan_access && <PlanAccounts app={APPS[p]?.app ?? info.label} shipped={data.plan_access.profile[p] ?? []}
                chosen={planDraft[p] ?? data.plan_access.accounts[p] ?? []} accounts={directory} busy={directoryStatus !== "ready" || p in planDraft}
                onChange={accounts => void openPlan(p, accounts)} />}
            </>}
            {local ? <label className="ras-field">Server URL<Select className="input mono" aria-label="Local provider endpoint" disabled={!editor} value={team.providers.local.base_url ?? ""}
              onValueChange={base_url => setTeam({ ...team, providers: { ...team.providers, local: { ...team.providers.local, base_url } } })}>
              {data.local_endpoints.map(endpoint => <option key={endpoint} value={endpoint}>{endpoint}</option>)}</Select></label> : null}
            {local && <ul className="ras-servers" aria-label="Approved local servers">
              {data.local_endpoints.map(endpoint => {
                const found = sources.local.data?.find(entry => entry.endpoint === endpoint);
                const kindName = found?.kind === "ollama" ? "Ollama" : found?.kind === "lmstudio" ? "LM Studio" : "OpenAI-compatible";
                return <li key={endpoint}><code>{endpoint}</code> <small>{sources.local.data === undefined ? "Checking…" : !found ? "Unavailable"
                  : found.running ? `${kindName} · ${found.models.length} ${found.models.length === 1 ? "model" : "models"}` : found.error ?? "Not reachable."}</small></li>;
              })}
              <li><button type="button" className="btn sm" onClick={loadSources} disabled={checking}>{checking ? "Checking…" : "Check again"}</button></li>
            </ul>}
            {!plan && <div className="ras-key">
              <span className={"mono" + (k?.set ? "" : " faint")}><Icon name="key" size={14} />{k?.set ? "••••" + (k.hint ? " " + k.hint : "") : local ? "No key (optional)" : "No key"}</span>
              {editor && <>
                <input className="input mono" type="password" autoComplete="off" aria-label={info.label + " key"} placeholder={k?.set ? "Replace key" : "Paste key"}
                  value={keyDraft[p] ?? ""} onChange={e => setKeyDraft({ ...keyDraft, [p]: e.target.value })} />
                <button type="button" className="btn lg" disabled={saving || !(keyDraft[p] ?? "").trim()} onClick={() => void key(p, keyDraft[p].trim())}>{k?.set ? "Replace" : "Save key"}</button>
                {k?.set && <button type="button" className="btn lg" disabled={saving} onClick={() => void key(p, null)}>Remove</button>}
              </>}
            </div>}
            {keyEndpoint && <small className="ras-provider-note">The key is sent only to <code>{keyEndpoint}</code>.</small>}
            {discovering === p && <small role="status">Fetching models…</small>}
            {!plan && <small className="ras-provider-note">{k?.set ? <>Set by {k.updated_by} · <Time at={k.updated_at} style="date" /></> : on && !local ? "Needs a key before the assistant can use it" : ""}</small>}
            {info.kind === "hosted" && k?.set && <HostedModels info={info} editor={editor} busy={saving} selected={available(p)} onRefresh={() => void refresh(p)}
              onChange={ids => setTeam({ ...team, enabled_models: { ...team.enabled_models, [p]: ids.slice().sort() } })} />}
          </div>;
  };

  return <div className="ras">
    <nav className="ras-nav" aria-label="Assistant settings">
      {([["providers", "key", "API providers"], ["plans", "star", "Subscription plans"], ["models", "chip", "Models"], ["tools", "agent", "Tools and limits"], ["context", "eye", "Page context"],
        ["instructions", "language", "Instructions"], ["conversations", "history", "Conversations"], ["launcher", "bot", "Launcher"]] as const).map(([id, icon, label]) =>
        <a key={id} href={"#ras-" + id} onClick={e => { e.preventDefault(); document.getElementById("ras-" + id)?.scrollIntoView({ behavior: "smooth", block: "start" }); }}><Icon name={icon} size={16} />{label}</a>)}
      {loaded && <p className="label">{editor ? "You can change workspace settings." : "Workspace settings are read-only for viewers."}</p>}
      {!loaded && <PanelPending label="Loading settings…" error={error} retry={reloadDraft} />}
      {loaded && error && <Banner tone="warn" action={<button className="btn sm" onClick={reload}>Retry</button>}>Showing the last verified assistant settings. {error}</Banner>}
      {loaded && sourceError && <Banner tone="warn" action={<button type="button" className="btn sm" disabled={checking} onClick={loadSources}>Retry</button>}>
        Provider status could not be refreshed. {sourceError}
      </Banner>}
      {loaded && !data.agent.ready && <Banner tone="warn">{data.agent.message}</Banner>}
    </nav>
    <fieldset className="ras-body" disabled={!loaded || !!error} style={{border:0, margin:0, padding:0, minWidth:0}}>
      {loaded && message && <Banner tone={message.tone}>{message.text}{message.tone === "danger" && <button type="button" className="btn sm" onClick={reloadDraft}>Reload settings</button>}</Banner>}

      <Section id="providers" icon="key" title="API providers" scope="workspace" note="API keys or a model server on the Simulation Computer. Keys stay on the Simulation Computer and are never sent back to a browser. A provider turns on once it is verified.">
        <div className="ras-providers">{loaded && Object.entries(data.providers).filter(([, info]) => info.kind !== "plan").map(([p, info]) => providerCard(p, info))}</div>
      </Section>

      <Section id="plans" icon="star" title="Subscription plans" scope="workspace" note="Claude Code or Codex signed in on the Simulation Computer, under that account's plan and terms.">
        {admin && directory && directoryStatus === "failed" && <Banner tone="warn">Accounts could not be refreshed. Reload the page before editing plan access.</Banner>}
        <div className="ras-providers">{loaded && Object.entries(data.providers).filter(([, info]) => info.kind === "plan").map(([p, info]) => providerCard(p, info))}</div>
      </Section>

      <Section id="models" icon="chip" title="Models" scope="personal" note="Choose from the models enabled for this workspace. Effort levels and windows are the provider's own.">
        {model("chat", "Full-page conversations", "Research tasks with tools and results")}
        {model("window", "The window on a page", "Fast answers about what you are looking at")}
        <Row label="Longest answer" note="Output tokens per reply, 256 to 64,000">
          <input className="input mono ras-num" type="number" min={256} max={64000} step={256} value={mine?.max_output_tokens ?? ""}
            onChange={e => mine && setMine({ ...mine, max_output_tokens: Math.round(Number(e.target.value)) })} />
        </Row>
      </Section>

      <Section id="tools" icon="agent" title="Tools and limits" scope="workspace" note="The assistant acts as you, with your workspace role. A viewer's assistant cannot make changes whatever is set here.">
        {(["read", "act"] as const).map(kind => <div key={kind} className="ras-tools">
          <span className="ras-tool-group"><Icon name={kind === "read" ? "eye" : "bolt"} size={15} />{kind === "read" ? "Read · looks things up, nothing changes" : "Act · changes the lab"}</span>
          {loaded && data.tools.filter(t => t.kind === kind).map(t => <div key={t.name} className="ras-tool">
            <span className="mono">{t.label}</span><small>{t.description}</small>
            <Segmented label={t.label} value={team.tools[t.name] ?? "off"} onChange={(v: Permission) => editor && setTeam({ ...team, tools: { ...team.tools, [t.name]: v } })}
              options={(t.name === "workspace_write_text" || t.name === "workspace_manage_file")
                ? [["ask", "Ask"], ["off", "Off"]] : [["allow", "Allow"], ["ask", "Ask"], ["off", "Off"]]} />
          </div>)}
        </div>)}
        <div className="ras-limits">
          {([["max_steps", "Steps per task", 1, 200, "then it stops"], ["spend_per_day_usd", "Spend per member per day ($)", 0, 1000, "0 means no limit" + (loaded ? " · today $" + data.spent_today_usd.toFixed(2) : "")],
            ["tasks_at_once", "Tasks at once", 1, 8, "per member"]] as const).map(([k, label, min, max, note]) => <label key={k} className="ras-field">{label}
            <input className="input mono" type="number" min={min} max={max} disabled={!editor} value={team?.limits[k] ?? ""}
              onChange={e => team && setTeam({ ...team, limits: { ...team.limits, [k]: Math.round(Number(e.target.value)) } })} /><small>{note}</small></label>)}
        </div>
      </Section>

      <Section id="context" icon="eye" title="Page context" scope="personal" note="What the window may read from the page you are on. It shows what it read before sending.">
        <Row label="Let the assistant read the current page" note="Off: the window answers from its tools only">
          <Switch on={mine?.page_context.enabled} label="Let the assistant read the current page" onChange={v => mine && setMine({ ...mine, page_context: { ...mine.page_context, enabled: v } })} /></Row>
        <Row label="Visible tables and values" note="Up to three tables, 40 rows each, with their units">
          <Switch on={mine?.page_context.tables} label="Visible tables" onChange={v => mine && setMine({ ...mine, page_context: { ...mine.page_context, tables: v } })} /></Row>
        <Row label="Your selection" note="Highlighted text, cells or rows">
          <Switch on={mine?.page_context.selection} label="Selection" onChange={v => mine && setMine({ ...mine, page_context: { ...mine.page_context, selection: v } })} /></Row>
        <Row label="Never read" note="Form fields, Account and access, and Settings are never read. Keys and tokens are removed before sending.">
          <span className="label"><Icon name="lock" size={14} /> Always</span></Row>
      </Section>

      <Section id="instructions" icon="language" title="Instructions" scope="workspace" note="Added to every conversation in this workspace, after the assistant's own instructions.">
        <div className="ras-pad"><textarea className="input mono ras-instructions" disabled={!editor} maxLength={4000} value={team?.instructions ?? ""}
          onChange={e => team && setTeam({ ...team, instructions: e.target.value })} aria-label="Workspace instructions" />
          <small className="label">{team?.instructions.length.toLocaleString() ?? "—"} of 4,000 characters</small></div>
      </Section>

      <Section id="conversations" icon="history" title="Conversations" scope="personal" note="Stored on the Simulation Computer under var/dozo/ra, per account and workspace. Pinned conversations are kept.">
        <Row label="Keep conversations">
          <Segmented label="Keep conversations" value={String(mine?.retention_days ?? "")} onChange={v => mine && setMine({ ...mine, retention_days: Number(v) as 30 | 180 | 0 })}
            options={[["30", "30 days"], ["180", "180 days"], ["0", "Always"]] as const} /></Row>
      </Section>

      <Section id="launcher" icon="bot" title="Launcher" scope="personal" note="The launcher is at the lower right on desktop and in the top bar on phones. ⌘J or Ctrl+J also opens the assistant.">
        <Row label="Show the button on every page">
          <Switch on={mine?.launcher.visible} label="Show the launcher" onChange={v => mine && setMine({ ...mine, launcher: { ...mine.launcher, visible: v } })} /></Row>
        <Row label="Floating window position"><Segmented label="Floating window position" value={mine?.launcher.side ?? ""} onChange={v => mine && v && setMine({ ...mine, launcher: { ...mine.launcher, side: v } })} options={[["left", "Bottom left"], ["right", "Bottom right"]] as const} /></Row>
        <Row label="Assistant figure" note="Shown on the launcher, the window and replies">
          <div className="ras-figures" role="radiogroup" aria-label="Assistant figure">
            {([["arm", "Arm bot"], ["antenna", "Antenna bot"]] as const).map(([id, name]) => (
              <button key={id} type="button" role="radio" aria-checked={mine?.launcher.mark === id} className="ras-figure"
                onClick={() => mine && setMine({ ...mine, launcher: { ...mine.launcher, mark: id } })}>
                <span className="ra-tile" aria-hidden="true"><RAMark size={28} figure={id} /></span>{name}
              </button>))}
          </div></Row>
        <Row label="“Ask the assistant” on a selection" note="Select text in a page to ask about exactly that">
          <Switch on={mine?.launcher.selection} label="Ask the assistant on a selection" onChange={v => mine && setMine({ ...mine, launcher: { ...mine.launcher, selection: v } })} /></Row>
      </Section>
    </fieldset>
    {loaded && (teamDirty || mineDirty) && <div className="ras-savebar" role="region" aria-label="Unsaved settings">
      <i /><span>{changes.length} unsaved {changes.length === 1 ? "change" : "changes"}</span><span className="label">{changes.map(c => words[c] ?? c).join(" · ")}</span>
      <button type="button" className="btn" disabled={saving} onClick={discard}>Discard</button>
      <button type="button" className="btn primary" disabled={saving || !!error} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
    </div>}
  </div>;
}
