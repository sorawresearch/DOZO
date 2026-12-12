// The model for the next message, chosen where the message is written. One button in the composer of the page and of
// the floating window opens a menu of every provider: its models when one can be used now, else the reason.
// The rules live in models.ts; a choice is saved as the account's setting for this place.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon, useToast } from "../ui";
import { submissionScope } from "../auth";
import { site } from "../site";
import { ProviderMark } from "./ProviderMark";
import { choiceReason, localServer, menuGroups, modelName, type MenuGroup, type ModelRow } from "./models";
import { go } from "./Rail";
import { EFFORT_LABELS, modelOptions, ra, type ModelChoice, type ModelOptions, type PersonalValues, type Scoped, type Settings,
  type SourcesRead, type useSources } from "./raApi";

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
        before.effort !== current.effort || before.endpoint !== current.endpoint)
      throw new Error("The model changed elsewhere. Review the current model and choose again.");
    next = await post(fresh);
  }
  signal.throwIfAborted();
  host.saved(next);
  return next;
}

// The official options of the chosen model, from the place that knows them: a local server, a plan's tool, the registry.
function optionsOf(settings: Settings, sources: SourcesRead, choice: ModelChoice): ModelOptions {
  const kind = settings.providers[choice.provider]?.kind;
  if (kind === "local") {
    return modelOptions(settings, choice, localServer(settings, sources, choice)?.models.find(m => m.id === choice.model));
  }
  if (kind === "plan") return modelOptions(settings, choice, sources.plans.data?.[choice.provider]?.models.find(m => m.id === choice.model));
  return modelOptions(settings, choice);
}
const effortLabel = (settings: Settings | null, id: string) => settings?.registry.efforts.find(e => e.id === id)?.label ?? EFFORT_LABELS[id] ?? id;

function setUp(provider: string, close?: () => void) {
  const href = "?view=settings&provider=" + encodeURIComponent(provider) + "#assistant";
  // On the assistant page the address changes in place; from another page the link loads it.
  return <a href={href} onClick={e => {
    if (location.hash !== "#assistant") return;
    e.preventDefault(); close?.(); go({ view: "settings", provider, c: null });
  }}>Set up</a>;
}

/** Report discovery problems separately from a blocked choice. */
export function ModelNotice({ host, sources }: { host: ModelHost; sources: SourcesState }): ReactNode {
  const choice = host.personal.values.models[host.place];
  const reason = host.settings ? choiceReason(host.settings, sources.sources, choice) : null;
  if (!reason && host.settings && choice.provider === "local" && localServer(host.settings, sources.sources, choice)?.running === false)
    return <p className="ra-model-notice"><Icon name="warn" size={14} />Local model list unavailable. You can still try the saved model.</p>;
  if (!reason) return null;
  const label = host.settings!.providers[choice.provider]?.label ?? choice.provider;
  return <p className="ra-model-notice"><Icon name="warn" size={14} />{label}: {reason}.{host.settings!.editor && <> {setUp(choice.provider)}</>}</p>;
}

export function ModelButton({ host, sources }: { host: ModelHost; sources: SourcesState }): ReactNode {
  const { settings } = host;
  const choice = host.personal.values.models[host.place];
  const toast = useToast();
  const base = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // The active row is remembered by what it is, so rows that arrive later do not move it. Null is the starting
  // position: the first match of a search, else the current choice.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [room, setRoom] = useState({ height: 480, below: false });
  const [loadError, setLoadError] = useState("");
  const { saving, setSaving } = host;
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);

  const unavailable = (candidate: ModelChoice) => settings && choiceReason(settings, sources.sources, candidate);
  const reason = unavailable(choice);
  const opts = settings && !reason ? optionsOf(settings, sources.sources, choice) : null;
  const effort = choice.effort && opts?.efforts.includes(choice.effort) && choice.effort !== opts.effort_default ? choice.effort : null;
  const label = modelName(settings, sources.sources, choice) + (effort ? " · " + effortLabel(settings, effort) : "");

  const needle = query.trim().toLocaleLowerCase();
  const groups: MenuGroup[] = useMemo(() => settings ? menuGroups(settings, sources.sources, choice) : [], [settings, sources.sources, choice]);
  const matches = (row: ModelRow) => !needle || row.label.toLocaleLowerCase().includes(needle) || row.choice.model.toLocaleLowerCase().includes(needle);
  const rows = groups.flatMap(g => g.providers.flatMap(p => p.rows.filter(matches)));
  const rowKey = (row: ModelRow) => row.choice.provider + ":" + (row.choice.endpoint ?? "") + ":" + row.choice.model;
  const kept = activeKey === null ? -1 : rows.findIndex(row => rowKey(row) === activeKey);
  const active = kept >= 0 ? kept : needle ? (rows.length ? 0 : -1) : rows.findIndex(row => row.current);
  const setActive = (at: number) => setActiveKey(rows[at] ? rowKey(rows[at]) : null);

  function readSettings() {
    setLoadError("");
    host.load().then(next => { if (!next) setLoadError("Models unavailable."); }, () => setLoadError("Models unavailable."));
  }
  function show() {
    setQuery(""); setOpen(true);
    sources.loadIfStale();
    if (!settings) readSettings();
  }
  function close(focus = true) { setOpen(false); if (focus) button.current?.focus(); }
  useLayoutEffect(() => {
    if (!open) return;
    // The menu is anchored to the entire composer on phones and in the floating window.
    const viewport = window.visualViewport;
    const position = () => {
      const anchor = button.current?.offsetParent;
      if (!anchor) return;
      const box = anchor.getBoundingClientRect();
      const frame = anchor.closest(".ra-window")?.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? innerHeight);
      const above = box.top - Math.max(top, frame?.top ?? top) - 20;
      const under = Math.min(bottom, frame?.bottom ?? bottom) - box.bottom - 20;
      setRoom({ height: Math.max(0, Math.min(520, Math.max(above, under))), below: under > above });
    };
    position();
    search.current?.focus({ preventScroll: true });
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
    };
  }, [open]);
  useEffect(() => { setActiveKey(null); }, [open, needle]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) close(); };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open]);
  // Reveal an available option even if the saved provider is disabled. Keep keyboard selection explicit.
  useLayoutEffect(() => {
    if (open && rows.length) document.getElementById(base + Math.max(active, 0))?.scrollIntoView({ block: "nearest" });
  }, [open, active, base, rows.length, sources.sources, room.height]);

  async function choose(next: ModelChoice) {
    if (saving || unavailable(next)) return;
    close();
    setSaving(true);
    const scope = JSON.stringify(submissionScope());
    const controller = new AbortController();
    const cancel = () => controller.abort();
    window.addEventListener("dozo:session-changed", cancel);
    try { await saveChoice(host, next, controller.signal); }
    catch (cause) {
      if (controller.signal.aborted) {
        if (scope === JSON.stringify(submissionScope())) await host.load();
      } else toast({ tone: "danger", title: cause instanceof Error ? cause.message : "The model could not be saved." });
    } finally {
      window.removeEventListener("dozo:session-changed", cancel);
      setSaving(false);
    }
  }
  function keys(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;   // Enter and Escape belong to the input method while it composes
    if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length) setActive((active + (e.key === "ArrowDown" ? 1 : rows.length - 1) + (active < 0 && e.key === "ArrowUp" ? 1 : 0)) % rows.length);
    } else if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
      e.preventDefault();
      if (rows[active]) void choose(rows[active].choice);
    }
  }
  const { effort: _saved, ...plain } = choice;
  let index = -1;
  return <span className="ra-model-wrap" ref={wrap}>
    <button type="button" ref={button} className={"ra-model" + (reason ? " warn" : "")} aria-haspopup="dialog" aria-expanded={open} aria-busy={saving || undefined}
      aria-label={reason ? "Choose a model" : "Model: " + label} aria-disabled={saving || undefined} onClick={() => { if (!saving) open ? close() : show(); }}>
      {reason ? <Icon name="warn" size={14} /> : <ProviderMark provider={choice.provider} size={14} />}
      <span>{reason ? "Choose a model" : label}</span><Icon name="down" size={12} />
    </button>
    {open && <div className={"ra-model-menu" + (room.below ? " below" : "")} role="dialog" aria-label="Choose a model" style={{ maxHeight: room.height }} onKeyDown={keys}>
      <label className="ra-model-search"><Icon name="search" size={15} />
        <input type="search" ref={search} placeholder="Search models" aria-label="Search models" aria-controls={base + "list"}
          aria-activedescendant={active >= 0 && rows[active] ? base + active : undefined} value={query} onChange={e => setQuery(e.target.value)} /></label>
      <div className="ra-model-list" role="listbox" id={base + "list"} aria-label="Models">
        {!settings && <div className="ra-model-pending" role="status">{loadError
          ? <>{loadError} <button type="button" className="btn sm" onClick={() => { readSettings(); search.current?.focus(); }}>Retry</button></> : "Loading models…"}</div>}
        {groups.map(g => {
          const waiting = g.pending === "checking";
          const shown = g.providers.filter(p => p.reason ? !needle : p.rows.some(matches));
          if (!g.pending && !shown.length) return null;
          return <div key={g.id} role="group" aria-label={g.title} className="ra-model-group">
            <span className="ra-model-group-head" aria-hidden="true">{g.title}</span>
            {g.pending && <div className="ra-model-pending" role="status">{waiting ? "Checking the Simulation Computer…"
              : <>Status unavailable <button type="button" className="btn sm" onClick={() => { sources.load(); search.current?.focus(); }}>Check again</button></>}</div>}
            {shown.map(p => {
              if (p.reason) return <div key={p.provider} className="ra-model-off">
                <ProviderMark provider={p.provider} size={15} /><b>{p.label}</b><span>{p.reason}</span>
                {settings?.editor && setUp(p.provider, () => close(false))}</div>;
              let under: string | undefined;
              return p.rows.filter(matches).map(row => {
                const at = ++index;
                const disabled = g.id === "hosted" ? null : unavailable(row.choice);
                const heading = row.under && row.under !== under ? <span className="ra-model-under">{row.under}</span> : null;
                under = row.under;
                return <div key={p.provider + ":" + (row.choice.endpoint ?? "") + ":" + row.choice.model} style={{ display: "contents" }}>
                  {heading}
                  <div role="option" id={base + at} aria-selected={row.current} aria-disabled={!!disabled || undefined} title={disabled ?? undefined}
                    className={"ra-model-row" + (at === active ? " active" : "")}
                    onPointerMove={() => setActive(at)} onClick={() => void choose(row.choice)}>
                    <ProviderMark provider={p.provider} size={15} />
                    <span className="ra-model-name">{row.label}{row.label !== row.choice.model && <small className="mono">{row.choice.model}</small>}
                      {row.note && <small>{row.note}</small>}{disabled && <small>{disabled}</small>}</span>
                    {row.current && <Icon name="check" size={15} />}
                  </div>
                </div>;
              });
            })}
          </div>;
        })}
        {!!settings && !!needle && !rows.length && <div className="ra-model-pending">No model matches.</div>}
        {sources.sources.local.data && sources.sources.plans.data && <div className="ra-model-pending" role="status">
          {sources.checking ? "Checking the Simulation Computer…" : <>
            {sources.error && "Status refresh failed."}
            <button type="button" className="btn sm" onClick={() => { sources.load(); search.current?.focus(); }}>Check again</button>
          </>}
        </div>}
      </div>
      {opts && (opts.efforts.length > 0 || opts.window) && <div className="ra-model-foot">
        {opts.efforts.length > 0 && <div role="radiogroup" aria-label="Effort" className="ra-model-effort">
          <span aria-hidden="true">Effort</span>
          {[null, ...opts.efforts].map(id => {
            const on = id === null ? !choice.effort || !opts.efforts.includes(choice.effort) : choice.effort === id;
            return <button type="button" role="radio" key={id ?? ""} aria-checked={on} onClick={() => void choose(id ? { ...plain, effort: id } : plain)}>
              {id ? effortLabel(settings, id) : opts.effort_default ? "Default · " + effortLabel(settings, opts.effort_default) : "Provider default"}</button>;
          })}
        </div>}
        {opts.window && <small>Context window {opts.window.toLocaleString("en-US")} tokens</small>}
      </div>}
    </div>}
  </span>;
}
