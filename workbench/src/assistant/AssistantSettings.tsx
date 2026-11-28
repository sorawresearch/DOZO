// Research assistant settings. Personal settings belong to you in this workspace; providers, tools,
// limits and instructions belong to the workspace and are changed by its editors. Both save with a
// revision, so a change made elsewhere is never overwritten. Design: design/prototype/RASettings.dc.html.
import { useEffect, useState, type ReactNode } from "react";
import { RAMark } from "./RAMark";
import { unavailableRead } from "../access/api";
import { Select } from "../ui/Select";
import { Banner, Icon, Segmented, type IconName } from "../ui";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { ra, type PersonalValues, type Permission, type Settings, type WorkspaceValues } from "./raApi";

type State = { data: Settings | null; error: string; reload: () => Promise<Settings | undefined>; set: (s: Settings) => void };
const outside = () => false;

function Section({ id, icon, title, note, scope, children }: { id: string; icon: IconName; title: string; note: string; scope: "workspace" | "personal"; children: ReactNode }) {
  return <section className="card ras-section" id={"ras-" + id} aria-labelledby={"ras-h-" + id}>
    <header><Icon name={icon} size={18} /><div><h2 id={"ras-h-" + id}>{title}</h2><span className="label">{note}</span></div>
      <span className={"ras-scope " + scope}><Icon name={scope === "workspace" ? "lock" : "user"} size={12} />{scope === "workspace" ? "Workspace · editors" : "Personal"}</span></header>
    {children}
  </section>;
}
function Row({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return <div className="ras-row"><div className="ras-k"><span>{label}</span>{note && <small>{note}</small>}</div><div className="ras-v">{children}</div></div>;
}
function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={"ra-switch" + (on ? " on" : "")} onClick={() => onChange(!on)}><i /></button>;
}

function HostedModels({ info, selected, editor, busy, onChange, onRefresh }: {
  info: Settings["providers"][string]; selected: string[]; editor: boolean; busy: boolean;
  onChange: (models: string[]) => void; onRefresh: () => void;
}) {
  const [filter, setFilter] = useState("");
  const shown = info.models.filter(id => id.toLowerCase().includes(filter.trim().toLowerCase()));
  return <div className="ras-catalog">
    <div className="ras-catalog-head"><b>Workspace models</b>
      {editor && <button type="button" className="btn sm" disabled={busy} onClick={onRefresh} aria-label={"Refresh " + info.label + " models"}>Refresh models</button>}</div>
    {info.fetched_at !== null && <small className="ras-provider-note">Updated {new Date(info.fetched_at * 1000).toLocaleString()} · {selected.length} of {info.models.length} enabled</small>}
    {info.error && <small role="status">{info.checked_at !== null && new Date(info.checked_at * 1000).toLocaleString() + " · "}{info.error} {info.fetched_at !== null ? "Showing the last saved list." : "Refresh to try again."}</small>}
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

export default function AssistantSettings({ state }: { state: State }) {
  const { data, error, reload, set } = state;
  const [base, setBase] = useState<Settings | null>(null);
  const [team, setTeam] = useState<WorkspaceValues | null>(null);
  const [mine, setMine] = useState<PersonalValues | null>(null);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "danger" | "success"; text: string } | null>(null);
  const [editingLocal, setEditingLocal] = useState<Partial<Record<"chat" | "window", boolean>>>({});
  const [keyDraft, setKeyDraft] = useState<Record<string, string>>({});
  const teamDirty = !!base && !!team && JSON.stringify(team) !== JSON.stringify(base.workspace.values);
  const mineDirty = !!base && !!mine && JSON.stringify(mine) !== JSON.stringify(base.personal.values);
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
  if (!base || !data || !team || !mine) return error ? <Banner tone="warn" action={<button className="btn sm" onClick={reloadDraft}>Retry</button>}>{error}</Banner> : <p className="label">Loading settings…</p>;
  const editor = data.editor;
  const changes = (teamDirty ? Object.keys(team).filter(k => JSON.stringify(team[k as keyof WorkspaceValues]) !== JSON.stringify(data.workspace.values[k as keyof WorkspaceValues])) : [])
    .concat(mineDirty ? Object.keys(mine).filter(k => JSON.stringify(mine[k as keyof PersonalValues]) !== JSON.stringify(data.personal.values[k as keyof PersonalValues])) : []);
  const words: Record<string, string> = { providers: "Providers", tools: "Tools", limits: "Limits", instructions: "Instructions", models: "Models", enabled_models: "Workspace models",
    thinking: "Thinking", max_output_tokens: "Longest answer", page_context: "Page context", launcher: "Launcher", retention_days: "Keep conversations" };

  async function save() {
    if (error) return;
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
  async function key(provider: string, value: string | null) {
    if (error) return;
    setSaving(true); setMessage(null); setDiscovering(value && provider !== "local" ? provider : null);
    try { set(await ra.setKey(provider, value)); setKeyDraft(d => ({ ...d, [provider]: "" })); }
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
  function discard() { setEditingLocal({}); setBase(data); setTeam(data!.workspace.values); setMine(data!.personal.values); setMessage(null); }
  const available = (provider: string) => {
    const info = data.providers[provider];
    if (provider === "local") return info.models;
    const selected = team.enabled_models[provider] ?? info.preselected;
    return info.models.filter(id => selected.includes(id));
  };
  const enabled = Object.entries(data.providers).filter(([p]) => team.providers[p]?.enabled && (p === "local" || available(p).length));
  const model = (place: "chat" | "window", label: string, note: string) => {
    const choice = mine.models[place];
    const ids = available(choice.provider);
    const local = choice.provider === "local";
    const providerAvailable = enabled.some(([p]) => p === choice.provider);
    const chooseModel = (provider: string, id: string) =>
      setMine({ ...mine, models: { ...mine.models, [place]: { provider, model: id } } });
    return <Row label={label} note={note}>
      <Select className="input" aria-label={label + " provider"} value={providerAvailable ? choice.provider : ""}
        onValueChange={provider => {
          const id = available(provider)[0] ?? "";
          setEditingLocal({ ...editingLocal, [place]: provider === "local" && !id });
          chooseModel(provider, id);
        }}>
        {!providerAvailable && <option value="" disabled>Choose an enabled provider</option>}
        {enabled.map(([p, info]) => <option key={p} value={p}>{info.label}</option>)}
      </Select>
      {local && providerAvailable ? <>
        {editingLocal[place] ? <input className="input mono" aria-label={label + " local model ID"} maxLength={120} value={choice.model}
          onChange={e => chooseModel("local", e.target.value)} autoFocus /> : <code className="ras-local-id">{choice.model}</code>}
        <button className="btn sm" type="button" aria-label={(editingLocal[place] ? "Finish editing " : "Edit ") + label + " local model ID"}
          onClick={() => setEditingLocal({ ...editingLocal, [place]: !editingLocal[place] })}><Icon name={editingLocal[place] ? "check" : "edit"} size={14} /></button>
      </> : <Select className="input mono" aria-label={label + " model"} value={providerAvailable && ids.includes(choice.model) ? choice.model : ""}
        disabled={!providerAvailable || !ids.length} onValueChange={id => chooseModel(choice.provider, id)}>
        {(!providerAvailable || !ids.includes(choice.model)) && <option value="" disabled>Choose an enabled model</option>}
        {providerAvailable && ids.map(id => <option key={id} value={id}>{id}</option>)}
      </Select>}
    </Row>;
  };

  return <div className="ras">
    <nav className="ras-nav" aria-label="Assistant settings">
      {([["providers", "key", "Providers"], ["models", "chip", "Models"], ["tools", "agent", "Tools and limits"], ["context", "eye", "Page context"],
        ["instructions", "language", "Instructions"], ["conversations", "history", "Conversations"], ["launcher", "bot", "Launcher"]] as const).map(([id, icon, label]) =>
        <a key={id} href={"#ras-" + id} onClick={e => { e.preventDefault(); document.getElementById("ras-" + id)?.scrollIntoView({ behavior: "smooth", block: "start" }); }}><Icon name={icon} size={16} />{label}</a>)}
      <p className="label">{editor ? "You can change workspace settings." : "Workspace settings are read-only for viewers."}</p>
      {error && <Banner tone="warn" action={<button className="btn sm" onClick={reload}>Retry</button>}>Showing the last verified assistant settings. {error}</Banner>}
      {!data.agent.ready && <Banner tone="warn">{data.agent.message}</Banner>}
    </nav>
    <fieldset className="ras-body" disabled={!!error} style={{border:0, margin:0, padding:0, minWidth:0}}>
      {message && <Banner tone={message.tone}>{message.text}{message.tone === "danger" && <button type="button" className="btn sm" onClick={reloadDraft}>Reload settings</button>}</Banner>}

      <Section id="providers" icon="key" title="Providers" scope="workspace" note="Keys are kept only on the Simulation Computer and never sent back to a browser.">
        <div className="ras-providers">{Object.entries(data.providers).map(([p, info]) => {
          const k = data.keys[p], local = p === "local", on = team.providers[p].enabled;
          return <div key={p} className={"ras-provider" + (on ? " on" : "")}>
            <header><span className={"ras-logo " + p}>{info.label[0]}</span><div><b>{info.label}</b><small>{info.api}</small></div>
              <Switch on={on} label={"Use " + info.label} disabled={!editor} onChange={v => setTeam({ ...team, providers: { ...team.providers, [p]: { ...team.providers[p], enabled: v } } })} /></header>
            {info.base_url && <small className="ras-provider-note">API endpoint · <code>{info.base_url}</code></small>}
            {local ? <label className="ras-field">Server URL<Select className="input mono" aria-label="Local provider endpoint" disabled={!editor} value={team.providers.local.base_url ?? ""}
              onValueChange={base_url => setTeam({ ...team, providers: { ...team.providers, local: { ...team.providers.local, base_url } } })}>
              {data.local_endpoints.map(endpoint => <option key={endpoint} value={endpoint}>{endpoint}</option>)}</Select></label> : null}
            <div className="ras-key">
              <span className={"mono" + (k.set ? "" : " faint")}><Icon name="key" size={14} />{k.set ? "••••" + (k.hint ? " " + k.hint : "") : local ? "No key (optional)" : "No key"}</span>
              {editor && <>
                <input className="input mono" type="password" autoComplete="off" aria-label={info.label + " key"} placeholder={k.set ? "Replace key" : "Paste key"}
                  value={keyDraft[p] ?? ""} onChange={e => setKeyDraft({ ...keyDraft, [p]: e.target.value })} />
                <button type="button" className="btn sm" disabled={saving || !(keyDraft[p] ?? "").trim()} onClick={() => void key(p, keyDraft[p].trim())}>{k.set ? "Replace" : "Save key"}</button>
                {k.set && <button type="button" className="btn sm" disabled={saving} onClick={() => void key(p, null)}>Remove</button>}
              </>}
            </div>
            {discovering === p && <small role="status">Fetching models…</small>}
            <small className="ras-provider-note">{k.set ? `Set by ${k.updated_by} · ${new Date((k.updated_at ?? 0) * 1000).toLocaleDateString()}` : on && !local ? "Needs a key before RA can use it" : ""}</small>
            {!local && k.set && <HostedModels info={info} editor={editor} busy={saving} selected={available(p)} onRefresh={() => void refresh(p)}
              onChange={ids => setTeam({ ...team, enabled_models: { ...team.enabled_models, [p]: ids.slice().sort() } })} />}
          </div>;
        })}</div>
      </Section>

      <Section id="models" icon="chip" title="Models" scope="personal" note="Choose from the models enabled for this workspace.">
        {model("chat", "Full-page conversations", "Research tasks with tools and results")}
        {model("window", "The window on a page", "Fast answers about what you are looking at")}
        <Row label="Thinking" note="More thinking costs time and tokens">
          <Segmented label="Thinking" value={mine.thinking} onChange={v => setMine({ ...mine, thinking: v })} options={[["off", "Off"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]] as const} />
        </Row>
        <Row label="Longest answer" note="Output tokens per reply, 256 to 64,000">
          <input className="input mono ras-num" type="number" min={256} max={64000} step={256} value={mine.max_output_tokens}
            onChange={e => setMine({ ...mine, max_output_tokens: Math.round(Number(e.target.value)) })} />
        </Row>
      </Section>

      <Section id="tools" icon="agent" title="Tools and limits" scope="workspace" note="RA acts as you, with your workspace role. A viewer's assistant cannot make changes whatever is set here.">
        {(["read", "act"] as const).map(kind => <div key={kind} className="ras-tools">
          <span className="ras-tool-group"><Icon name={kind === "read" ? "eye" : "bolt"} size={15} />{kind === "read" ? "Read · looks things up, nothing changes" : "Act · changes the lab"}</span>
          {data.tools.filter(t => t.kind === kind).map(t => <div key={t.name} className="ras-tool">
            <span className="mono">{t.label}</span><small>{t.description}</small>
            <Segmented label={t.label} value={team.tools[t.name] ?? "off"} onChange={(v: Permission) => editor && setTeam({ ...team, tools: { ...team.tools, [t.name]: v } })}
              options={(t.name === "workspace_write_text" || t.name === "workspace_manage_file")
                ? [["ask", "Ask"], ["off", "Off"]] : [["allow", "Allow"], ["ask", "Ask"], ["off", "Off"]]} />
          </div>)}
        </div>)}
        <div className="ras-limits">
          {([["max_steps", "Steps per task", 1, 200, "then it stops"], ["spend_per_day_usd", "Spend per member per day ($)", 0, 1000, "0 means no limit · " + "today $" + data.spent_today_usd.toFixed(2)],
            ["tasks_at_once", "Tasks at once", 1, 8, "per member"]] as const).map(([k, label, min, max, note]) => <label key={k} className="ras-field">{label}
            <input className="input mono" type="number" min={min} max={max} disabled={!editor} value={team.limits[k]}
              onChange={e => setTeam({ ...team, limits: { ...team.limits, [k]: Math.round(Number(e.target.value)) } })} /><small>{note}</small></label>)}
        </div>
      </Section>

      <Section id="context" icon="eye" title="Page context" scope="personal" note="What the window may read from the page you are on. It shows what it read before sending.">
        <Row label="Let RA read the current page" note="Off: the window answers from its tools only">
          <Switch on={mine.page_context.enabled} label="Let RA read the current page" onChange={v => setMine({ ...mine, page_context: { ...mine.page_context, enabled: v } })} /></Row>
        <Row label="Visible tables and values" note="Up to three tables, 40 rows each, with their units">
          <Switch on={mine.page_context.tables} label="Visible tables" onChange={v => setMine({ ...mine, page_context: { ...mine.page_context, tables: v } })} /></Row>
        <Row label="Your selection" note="Highlighted text, cells or rows">
          <Switch on={mine.page_context.selection} label="Selection" onChange={v => setMine({ ...mine, page_context: { ...mine.page_context, selection: v } })} /></Row>
        <Row label="Never read" note="Form fields, Account and access, and Settings are never read. Keys and tokens are removed before sending.">
          <span className="label"><Icon name="lock" size={14} /> Always</span></Row>
      </Section>

      <Section id="instructions" icon="language" title="Instructions" scope="workspace" note="Added to every conversation in this workspace, after RA's own instructions.">
        <div className="ras-pad"><textarea className="input mono ras-instructions" disabled={!editor} maxLength={4000} value={team.instructions}
          onChange={e => setTeam({ ...team, instructions: e.target.value })} aria-label="Workspace instructions" />
          <small className="label">{team.instructions.length.toLocaleString()} of 4,000 characters</small></div>
      </Section>

      <Section id="conversations" icon="history" title="Conversations" scope="personal" note="Stored on the Simulation Computer under var/dozo/ra, per account and workspace. Pinned conversations are kept.">
        <Row label="Keep conversations">
          <Segmented label="Keep conversations" value={String(mine.retention_days)} onChange={v => setMine({ ...mine, retention_days: Number(v) as 30 | 180 | 0 })}
            options={[["30", "30 days"], ["180", "180 days"], ["0", "Always"]] as const} /></Row>
      </Section>

      <Section id="launcher" icon="bot" title="Launcher" scope="personal" note="The launcher is in the lower right. ⌘J or Ctrl+J also opens the assistant.">
        <Row label="Show the button on every page">
          <Switch on={mine.launcher.visible} label="Show the launcher" onChange={v => setMine({ ...mine, launcher: { ...mine.launcher, visible: v } })} /></Row>
        <Row label="Floating window position"><Segmented label="Floating window position" value={mine.launcher.side} onChange={v => setMine({ ...mine, launcher: { ...mine.launcher, side: v } })} options={[["left", "Bottom left"], ["right", "Bottom right"]] as const} /></Row>
        <Row label="Assistant figure" note="Shown on the launcher, the window and replies">
          <div className="ras-figures" role="radiogroup" aria-label="Assistant figure">
            {([["arm", "Arm bot"], ["antenna", "Antenna bot"]] as const).map(([id, name]) => (
              <button key={id} type="button" role="radio" aria-checked={mine.launcher.mark === id} className="ras-figure"
                onClick={() => setMine({ ...mine, launcher: { ...mine.launcher, mark: id } })}>
                <span className="ra-tile" aria-hidden="true"><RAMark size={28} figure={id} /></span>{name}
              </button>))}
          </div></Row>
        <Row label="“Ask RA” on a selection" note="Select text in a page to ask about exactly that">
          <Switch on={mine.launcher.selection} label="Ask RA on a selection" onChange={v => setMine({ ...mine, launcher: { ...mine.launcher, selection: v } })} /></Row>
      </Section>
    </fieldset>
    {(teamDirty || mineDirty) && <div className="ras-savebar" role="region" aria-label="Unsaved settings">
      <i /><span>{changes.length} unsaved {changes.length === 1 ? "change" : "changes"}</span><span className="label">{changes.map(c => words[c] ?? c).join(" · ")}</span>
      <button type="button" className="btn" disabled={saving} onClick={discard}>Discard</button>
      <button type="button" className="btn primary" disabled={saving || !!error} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
    </div>}
  </div>;
}
