// Both composers save the next model and its effort as a per-account, per-place preference.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon, useToast } from "../ui";
import { submissionScope } from "../auth";
import { site } from "../site";
import { ContextWindow } from "./ContextWindow";
import { ContextMeter } from "./ContextMeter";
import { useComposerPopover, type Picker } from "./useComposerPopover";
import { ProviderMark } from "./ProviderMark";
import { choiceReason, localServer, menuProviders, menuUnavailable, modelName, needsSources, providerReason, type MenuProvider,
  type ModelRow } from "./models";
import { loadSetting, saveSetting } from "../data";
import { go } from "./Rail";
import { EFFORT_LABELS, modelOptions, ra, type ModelChoice, type RAEvent, type PersonalValues, type Scoped, type Settings,
  type useSources } from "./raApi";

/** Where a model is chosen: the place whose setting changes, the account's settings as this place holds them, the
 *  full document when it has been read, and how to read it and take a saved one. */
export type ModelHost = { place: "chat" | "window"; personal: Scoped<PersonalValues>; settings: Settings | null;
  saving: boolean; setSaving: (value: boolean) => void;
  load: () => Promise<Settings | undefined>; saved: (next: Settings) => void };
type SourcesState = ReturnType<typeof useSources>;

/** Retry once if another setting changed. A concurrent change to this model requires a fresh choice. */
export async function saveChoice(host: ModelHost, choice: ModelChoice, signal: AbortSignal): Promise<Settings> {
  const post = async (doc: Settings) => {
    try {
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(site.ui.action_timeout_ms)]);
      return await ra.saveBatch({ account: { revision: doc.personal.revision,
        values: { ...doc.personal.values, models: { ...doc.personal.values.models, [host.place]: choice } } } }, attempt);
    } catch (cause) {
      // A lost reply can follow a committed write. The host blocks turns on a failed read until Retry succeeds.
      const status = (cause as { httpStatus?: number } | null)?.httpStatus;
      if (!signal.aborted && (!status || status === 408 || status >= 500)) await host.load();
      throw cause;
    }
  };
  const first = host.settings ?? await host.load();
  if (!first) throw new Error("Settings unavailable.");
  let next: Settings;
  try { next = await post(first); }
  catch (cause) {
    if ((cause as { httpStatus?: number } | null)?.httpStatus !== 409) throw cause;
    signal.throwIfAborted();
    const fresh = await host.load();
    signal.throwIfAborted();
    if (!fresh) throw cause;
    const before = first.personal.values.models[host.place], current = fresh.personal.values.models[host.place];
    if (before.provider !== current.provider || before.model !== current.model ||
        before.effort !== current.effort || before.endpoint !== current.endpoint || before.context_window !== current.context_window)
      throw new Error("The model changed elsewhere. Review the current model and choose again.");
    next = await post(fresh);
  }
  signal.throwIfAborted();
  host.saved(next);
  return next;
}

const effortLabel = (settings: Settings | null, id: string) => settings?.registry.efforts.find(e => e.id === id)?.label ?? EFFORT_LABELS[id] ?? id;

// The place whose composer opened setup. On return, its choice, if it cannot be used, takes the only usable model.
let fromSetup: ModelHost["place"] | null = null;
addEventListener("dozo:session-changed", () => { fromSetup = null; });

function setUp(place: ModelHost["place"], provider: string | null, label = "Set up", icon = false) {
  const href = "?view=settings" + (provider ? "&provider=" + encodeURIComponent(provider) : "") + "#assistant";
  // On the assistant page the address changes in place; from another page the link loads it.
  return <a href={href} className={icon ? "icon-btn" : undefined} aria-label={icon ? label : undefined} title={icon ? label : undefined}
    onClick={e => {
      fromSetup = place;
      if (location.hash !== "#assistant") return;
      e.preventDefault(); go({ view: "settings", provider, c: null });
    }}>{icon ? <Icon name="sliders" size={16} /> : label}</a>;
}

/** Report discovery problems separately from a blocked choice. */
export function ModelNotice({ host, sources, choosing }: { host: ModelHost; sources: SourcesState; choosing: boolean }): ReactNode {
  const choice = host.personal.values.models[host.place];
  const reason = host.settings ? choiceReason(host.settings, sources.sources, choice) : null;
  if (!reason && host.settings && choice.provider === "local" && localServer(host.settings, sources.sources, choice)?.running === false)
    return <p className="ra-model-notice"><Icon name="warn" size={14} />Local model list unavailable. You can still try the saved model.</p>;
  // A status check in progress is not a problem yet.
  if (!reason || reason === "Checking model status") return null;
  const settings = host.settings!;
  // With a model to choose, the line says what to do. It stays while the menu is open, so the draft keeps its place.
  if (reason === "Turned off for this workspace" &&
      Object.keys(settings.providers).some(id => !providerReason(settings, sources.sources, id)))
    return <p className="ra-model-notice">{choosing ? "Select a model to start chatting." :
      "Choose a model for this " + (host.place === "window" ? "window" : "chat") + "."}</p>;
  return <p className="ra-model-notice"><Icon name="warn" size={14} />{reason}.{settings.editor && <> {setUp(host.place, choice.provider)}</>}</p>;
}

function rowKey(choice: ModelChoice) {
  return JSON.stringify([choice.provider, choice.endpoint, choice.model]);
}
const same = (a: ModelChoice, b: ModelChoice) => rowKey(a) === rowKey(b) && a.effort === b.effort && a.context_window === b.context_window;

// The account's latest choices in this workspace, newest first, kept in this browser.
const recentKey = () => "dozo.ra.recent:" + submissionScope().join(":");
function recentChoices(): string[] {
  const saved = loadSetting<unknown>(recentKey(), []);
  return Array.isArray(saved) ? saved.filter((key): key is string => typeof key === "string") : [];
}
function remember(choice: ModelChoice) {
  const key = rowKey(choice);
  saveSetting(recentKey(), [key, ...recentChoices().filter(k => k !== key)].slice(0, 8));
}

type Group = { key: string; label: string; provider?: string; rows: ModelRow[] };

export function ModelButton({ host, sources, picker, setPicker, events, running = false }: {
  host: ModelHost; sources: SourcesState; picker: Picker; setPicker: (next: Picker) => void; events: readonly RAEvent[] | null;
  running?: boolean;
}): ReactNode {
  const { settings, saving, setSaving } = host;
  const saved = host.personal.values.models[host.place];
  // A choice being saved shows at once; a refusal restores the saved one.
  const [pending, setPending] = useState<ModelChoice | null>(null);
  const choice = pending ?? saved;
  const toast = useToast();
  const base = useId();
  const open = picker === "model";
  const meter = useRef<HTMLButtonElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");

  const unavailable = (candidate: ModelChoice) => settings && choiceReason(settings, sources.sources, candidate);
  const reason = unavailable(choice);
  // While a status check runs, keep the saved name. Only a finished check can make the choice unusable.
  const warn = reason === "Checking model status" ? null : reason;
  const opts = settings && !warn ? modelOptions(settings, choice, sources.sources) : null;
  const effort = choice.effort && opts?.efforts.includes(choice.effort) && choice.effort !== opts.effort_default ? choice.effort : null;
  const name = modelName(settings, sources.sources, choice);
  const label = name + (effort ? " · " + effortLabel(settings, effort) : "");
  const effortId = effort ?? opts?.effort_default;
  const effectiveEffort = effortId ? effortLabel(settings, effortId) : "Default";
  const providerName = settings?.providers[choice.provider]?.label.split(" · ")[0] ?? choice.provider;
  const levels = opts?.efforts.length ? ["", ...opts.efforts] : [];
  const level = choice.effort && opts?.efforts.includes(choice.effort) ? choice.effort : "";

  const kinds = (["local", "plans"] as const).filter(group => settings && Object.keys(settings.providers)
    .some(p => needsSources(settings, p) && settings.providers[p].kind === (group === "local" ? "local" : "plan")));
  const needsCheck = kinds.length > 0;
  const checking = kinds.some(group => sources.sources[group].checking || sources.sources[group].data === undefined);
  const providers = useMemo(() => open && settings ? menuProviders(settings, sources.sources, saved) : [],
    [open, settings, sources.sources, saved]);
  const unready = useMemo(() => open && settings ? menuUnavailable(settings, sources.sources, saved) : [],
    [open, settings, sources.sources, saved]);
  const recent = useMemo(() => open ? recentChoices() : [], [open]);
  const needle = query.trim().toLocaleLowerCase();
  const groups = useMemo((): Group[] => {
    const own = (p: MenuProvider, rows: ModelRow[]) => ({ key: p.provider, label: p.label, provider: p.provider, rows });
    if (needle) return providers.map(p => own(p, p.rows.filter(row =>
      [p.provider, p.label, row.label, row.choice.model, row.under].some(s => s?.toLocaleLowerCase().includes(needle)))))
      .filter(g => g.rows.length);
    // Recent rows move to the top, so each model is listed once.
    const all = providers.flatMap(p => p.rows);
    const first = recent.map(key => all.find(row => rowKey(row.choice) === key)).filter((row): row is ModelRow => !!row).slice(0, 4);
    return [{ key: "recent", label: "Recent", rows: first }, ...providers.map(p => own(p, p.rows.filter(row => !first.includes(row))))]
      .filter(g => g.rows.length);
  }, [providers, recent, needle]);
  const rows = groups.flatMap(g => g.rows);
  const headed = groups.length > 1;
  // A delayed server list can insert rows. Follow the model and endpoint, not the row number.
  const active = rows.find(row => rowKey(row.choice) === cursor) ?? rows.find(row => row.current) ?? rows[0];
  const singleModel = providers.length === 1 && providers[0].rows.length === 1;
  // With only one model, skip the search and, once it is saved, the list.
  const onlyOption = singleModel && !needsCheck && !query;
  const fixed = onlyOption && !!active?.current && !warn;
  const blockedRow = (row: ModelRow) => !!settings && settings.providers[row.choice.provider]?.kind !== "hosted" && !!unavailable(row.choice);
  const notices = kinds.map(group => {
    const read = sources.sources[group];
    const label = group === "local" ? "local servers" : "plans";
    if (read.checking || read.data === undefined) return "Checking " + label + "…";
    if (read.error) return (read.data ? "Status refresh failed" : "Status unavailable") + " for " + label + ".";
    return "";
  }).filter(Boolean);

  function readSettings() {
    setLoadError("");
    host.load().then(next => { if (!next) setLoadError("Models unavailable."); }, () => setLoadError("Models unavailable."));
  }
  function show() {
    setQuery(""); setCursor(null); setPicker("model");
    if (!settings) readSettings();
  }
  function close() {
    setPicker(null);
    button.current?.focus({ preventScroll: true });
  }
  useEffect(() => {
    if ((open || fromSetup === host.place) && needsCheck) sources.loadIfStale();
  }, [open, needsCheck, sources.loadIfStale]);
  useComposerPopover(picker, setPicker, picker === "context" ? meter : button, panel);
  useLayoutEffect(() => {
    if (open && active) document.getElementById(base + rows.indexOf(active))?.scrollIntoView({ block: "nearest" });
  }, [open, active && rowKey(active.choice)]);

  // A change made while a save runs waits for it. Only the latest one is saved next.
  const inFlight = useRef(false), queued = useRef<ModelChoice | null>(null);
  /** Save a choice. A model applies and closes the menu; effort and context apply and keep it open. */
  async function apply(next: ModelChoice, keepOpen = false) {
    if (!keepOpen) close();
    if (inFlight.current) { queued.current = next; setPending(next); return; }
    if (saving || same(next, saved)) return;
    inFlight.current = true;
    setPending(next);
    setSaving(true);
    const scope = JSON.stringify(submissionScope());
    const controller = new AbortController();
    const cancel = () => controller.abort();
    window.addEventListener("dozo:session-changed", cancel);
    try {
      let doc = host, current: ModelChoice | null = next;
      while (current) {
        const result = await saveChoice(doc, current, controller.signal);
        remember(current);
        doc = { ...doc, settings: result };
        current = queued.current;
        queued.current = null;
        if (current && same(current, result.personal.values.models[host.place])) current = null;
      }
    } catch (cause) {
      if (controller.signal.aborted) {
        if (scope === JSON.stringify(submissionScope())) await host.load();
      } else toast({ tone: "danger", title: cause instanceof Error ? cause.message : "The model could not be saved." });
    } finally {
      window.removeEventListener("dozo:session-changed", cancel);
      inFlight.current = false;
      queued.current = null;
      setPending(null);
      setSaving(false);
    }
  }
  function choose(row: ModelRow) {
    if (blockedRow(row)) return;
    // The current row keeps its effort and context window.
    if (row.current && !warn) close(); else void apply(row.choice);
  }
  const stepEffort = () => {
    if (levels.length) void apply({ ...choice, effort: levels[(levels.indexOf(level) + 1) % levels.length] || undefined }, true);
  };
  // Ctrl or Cmd + Shift + E in the message steps the effort.
  useEffect(() => {
    const field = button.current?.closest(".ra-message-field");
    const keys = (e: Event) => {
      const key = e as KeyboardEvent;
      if (key.key.toLowerCase() !== "e" || !key.shiftKey || !(key.metaKey || key.ctrlKey) || !(key.target as Element).matches("textarea")) return;
      key.preventDefault();
      stepEffort();
    };
    field?.addEventListener("keydown", keys);
    return () => field?.removeEventListener("keydown", keys);
  });
  // Back from setup: a single usable model replaces a choice that cannot be used. A failed status check decides nothing.
  useEffect(() => {
    if (fromSetup !== host.place || !settings || checking) return;
    fromSetup = null;
    const usable = menuProviders(settings, sources.sources, saved).flatMap(p => p.rows);
    if (warn && usable.length === 1 && !kinds.some(group => sources.sources[group].error)) void apply(usable[0].choice, true);
  }, [settings, sources.sources, checking]);

  function keys(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    const target = e.target as HTMLElement;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (target === search.current) {
      if (e.key === "Enter") { e.preventDefault(); if (active) choose(active); }
      if (step && rows.length) {
        e.preventDefault();
        setCursor(rowKey(rows[(rows.indexOf(active) + step + rows.length) % rows.length].choice));
      }
      return;
    }
    const list = target.getAttribute("role") === "option" ? panel.current!.querySelectorAll<HTMLElement>('[role="option"]')
      : target.closest('[aria-label="Effort"]')?.querySelectorAll<HTMLElement>('[role="radio"]');
    const move = step || (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0);
    if (!list || !move) return;
    e.preventDefault();
    const items = Array.from(list), next = items[(items.indexOf(target) + move + items.length) % items.length];
    next.focus();
    if (next.getAttribute("role") === "radio") next.click();
  }

  return <>
    <ContextMeter events={events} choice={choice} maximum={opts?.window ?? null} open={picker === "context"}
      toggle={() => setPicker(picker === "context" ? null : "context")} trigger={meter} panel={panel}
      id={base + "usage"} onAdjust={saving ? undefined : show} />
    <button type="button" ref={button} className={"ra-model" + (warn ? " warn" : "")} aria-controls={open ? base + "picker" : undefined} aria-expanded={open} aria-busy={saving || undefined}
      title={warn ? "Choose a model" : [providerName, name, choice.model === name ? null : choice.model, effectiveEffort].filter(Boolean).join(" · ")}
      aria-description={warn ? undefined : providerName + " · " + effectiveEffort}
      aria-label={warn ? "Choose a model" : "Model: " + label} aria-disabled={saving || undefined}
      onClick={saving ? undefined : open ? close : show}>
      {warn ? <Icon name="warn" size={14} /> : <ProviderMark provider={choice.provider} size={14} />}
      {!warn && providerName && <span className="ra-current-provider">{providerName}</span>}
      <span className="ra-current-model">{warn ? "Choose a model" : name}</span>
      {!warn && <span className="ra-current-effort">{effectiveEffort}</span>}
      <Icon name={open ? "down" : "up"} size={14} />
    </button>
    {open && <section ref={panel} id={base + "picker"} popover="manual" tabIndex={-1}
      className="ra-composer-popover ra-model-menu" aria-label="Choose a model" onKeyDown={keys}>
      {onlyOption ? <div className="ra-only-model">
        <span>One model available</span>
        {settings?.editor && setUp(host.place, providers[0].provider, "Model settings")}
      </div> : <div className="ra-model-search"><Icon name="search" size={16} />
        <input type="search" ref={search} placeholder="Search models" aria-label="Search models" aria-controls={base + "list"}
          aria-activedescendant={active ? base + rows.indexOf(active) : undefined} value={query}
          onChange={e => setQuery(e.target.value)} />
        {needsCheck && <button type="button" className="icon-btn" disabled={sources.checking} aria-label="Check again"
          title="Refresh local models and plans" onClick={() => { sources.load(); search.current?.focus(); }}><Icon name="retry" size={16} /></button>}
        {settings?.editor && setUp(host.place, null, "Assistant settings", true)}
      </div>}
      {!settings && <div className="ra-model-pending" role="status">{loadError
        ? <>{loadError} <button type="button" className="btn sm" onClick={readSettings}>Retry</button></> : "Loading models…"}</div>}
      {!!notices.length && <div className="ra-model-pending" role="status">{notices.join(" ")}</div>}
      {settings && !rows.length && !checking && <div className="ra-model-pending" role="status">
        {needle ? "No model matches." : "No models available."}
        {needle && <button type="button" className="btn sm" onClick={() => { setQuery(""); search.current?.focus(); }}>Clear search</button>}
      </div>}
      {!!rows.length && !fixed && <div className="ra-model-list" role="listbox" id={base + "list"} aria-label="Models">
        {groups.map(group => <div role="group" key={group.key} aria-label={group.label} className="ra-model-group">
          {headed && <div className="ra-model-head" aria-hidden="true">
            {group.provider && <ProviderMark provider={group.provider} size={13} />}{group.label.split(" · ")[0]}</div>}
          {group.rows.map(row => {
            const at = rows.indexOf(row), why = blockedRow(row) && unavailable(row.choice);
            return <button type="button" key={rowKey(row.choice)} role="option" id={base + at}
              aria-selected={active === row} tabIndex={active === row ? 0 : -1} aria-disabled={!!why || undefined}
              title={row.choice.model} onFocus={() => setCursor(rowKey(row.choice))} className="ra-model-row" onClick={() => choose(row)}>
              <span>{row.label}
                {row.label !== row.choice.model && <small className="mono">{row.choice.model}</small>}
                {group.key === "recent" && <small>{settings?.providers[row.choice.provider]?.label.split(" · ")[0]}</small>}
                {row.under && <small className="ra-model-under">{row.under}</small>}
                {row.note && <small>{row.note}</small>}
                {why && <small className="ra-model-why">{why}</small>}
              </span>
              {row.current && !warn && <Icon name="check" size={16} />}
            </button>;
          })}
        </div>)}
      </div>}
      {!needle && !onlyOption && !!unready.length && <details className="ra-model-off" open={!rows.length || undefined}>
        <summary>Not available · {unready.length}</summary>
        <ul aria-label="Not available">
          {unready.map(p => <li key={p.provider} title={p.label + ": " + p.reason}><ProviderMark provider={p.provider} size={15} />
            <span><b>{p.label.split(" · ")[0]}</b><small>{p.reason}</small></span>{settings?.editor && setUp(host.place, p.provider)}</li>)}
        </ul>
      </details>}
      {settings && !warn && <div className="ra-model-foot">
        {levels.length ? <div role="radiogroup" aria-label="Effort" className="ra-efforts" title="Ctrl or ⌘ + Shift + E in the message">
          <span>Effort</span>
          {levels.map(id => <button type="button" role="radio" key={id} aria-checked={level === id} tabIndex={level === id ? 0 : -1}
            onClick={() => void apply({ ...choice, effort: id || undefined }, true)}>
            {id ? effortLabel(settings, id) : opts?.effort_default ? "Default · " + effortLabel(settings, opts.effort_default) : "Provider default"}
          </button>)}
        </div> : <small>This model uses the provider’s default.</small>}
        <ContextWindow inline choice={choice} maximum={opts?.window ?? null} onChange={next => void apply(next, true)} />
        {running && <small className="ra-model-next">Applies from your next message.</small>}
      </div>}
    </section>}
  </>;
}
