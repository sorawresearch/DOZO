// Home: widgets that read this workspace's records, in sections each account arranges. The layout is stored per account
// on the research host; Customize edits a draft and Done saves it with the revision it was read at.
import { usePhone } from "../ui/usePhone";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useAuth } from "../auth";
import { unavailableRead } from "../access/api";
import { Banner, Dialog, Icon, PageHeader, Segmented } from "../ui";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { defaultLayout, known, leading, locate, newSectionId, place, readLayout, saveLayout, step, type Layout, type Section, type Size } from "./layout";
import { useHomeReads, workspaceEmpty } from "./reads";
import { SetupBanner } from "./SetupBanner";
import { catalog, type WidgetId } from "./widgets";

type Store = { state: "pending" | "read" | "absent" | "failed"; layout: Layout | null; revision: number };
/** `from` is the layout edit mode opened on. `reset` stands until the next edit and makes Done save null, the role default. */
type Edit = { draft: Layout; from: Layout; reset: boolean };

const ids: ReadonlySet<string> = new Set(Object.keys(catalog));
const sizes = [["S", "S"], ["M", "M"], ["L", "L"]] as const;
const same = (a: Layout, b: Layout) => JSON.stringify(a) === JSON.stringify(b);
const title = (widget: string) => catalog[widget as WidgetId].title;
const handle = (widget: string) => `[data-widget="${widget}"] .home-handle`;
const Grip = () => <svg width="1rem" height="1rem" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
  {[5, 11].flatMap(x => [3, 8, 13].map(y => <circle key={x * 20 + y} cx={x} cy={y} r={1.4} />))}
</svg>;

export default function HomePage() {
  const { status, admin } = useAuth();
  const open = status === "open";
  const [store, setStore] = useState<Store>({ state: open ? "absent" : "pending", layout: null, revision: 0 });
  const [edit, setEditState] = useState<Edit | null>(null);
  // Pointer moves can arrive before React renders, so edits read and write the newest draft through a ref.
  const editRef = useRef(edit);
  const setEdit = (next: Edit | null) => { editRef.current = next; setEditState(next); };
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const releaseDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => releaseDrag.current?.(), []);
  const [announcement, setAnnouncement] = useState("");
  // Selectors to focus after the next render, the first one present and enabled wins.
  const focusAfter = useRef<string[]>([]);
  const phone = usePhone();

  // A gateway without accounts keeps no layout (404); it draws the administrator default and offers no Customize.
  function load() {
    if (open) return;
    readLayout().then(
      ({ layout, revision }) => { setStore({ state: "read", layout, revision }); },
      (e: { httpStatus?: number }) => setStore(previous => unavailableRead(e)
        ? { state: e.httpStatus === 404 ? "absent" : "failed", layout: null, revision: 0 }
        : { ...previous, state: "failed" }));
  }
  // The layout is read once; Reload after a conflict reads it again.
  useEffect(load, []);

  const saved = store.layout;
  const base = known(saved ?? defaultLayout(admin || store.state === "absent"), ids);
  const shown = edit?.draft ?? base;
  // Only the endpoints of the widgets on the drawn layout are read.
  const widgetIds = shown.sections.flatMap(s => s.widgets.map(w => w.id)).join(" ");
  const needs = useMemo(() => new Set(widgetIds.split(" ").flatMap(id => catalog[id as WidgetId]?.needs ?? [])), [widgetIds]);
  const reads = useHomeReads(needs);
  // The role default puts Get started first in an empty workspace; a saved layout is drawn as saved.
  const layout = edit ? edit.draft : leading(base, saved ? undefined : workspaceEmpty(reads));
  const dirty = !!edit && (edit.reset || !same(edit.draft, edit.from));
  useDraftNavigationGuard(dirty, "Discard your changes to Home?");

  useEffect(() => {
    const target = focusAfter.current.map(s => document.querySelector<HTMLElement>(s))
      .find((el): el is HTMLElement => !!el && !el.matches(":disabled"));
    if (!target) return;
    focusAfter.current = [];
    target.focus();
    if (target instanceof HTMLInputElement) target.select();
  });

  const draft = () => editRef.current!.draft;
  const change = (next: Layout) => setEdit({ ...editRef.current!, draft: next, reset: false });
  const sections = (fn: (s: Section, i: number) => Section) => change({ sections: draft().sections.map(fn) });
  function announce(widget: string) {
    const at = locate(draft(), widget);
    if (at) setAnnouncement(`${title(widget)}, ${at.section.title.trim()}, position ${at.index + 1} of ${at.section.widgets.length}`);
  }

  function customize() {
    setConflict(false);
    setError("");
    setEdit({ draft: layout, from: layout, reset: false });
    focusAfter.current = ["#home-add-section"];
  }
  function leave() {
    releaseDrag.current?.();
    setDragging(null);
    setEdit(null);
    setConflict(false);
    setError("");
    focusAfter.current = ["#home-customize"];
  }
  async function done() {
    const current = editRef.current!;
    if (!current.reset && same(current.draft, current.from)) return leave();
    setSaving(true);
    setError("");
    try {
      const value = current.reset ? null : { sections: current.draft.sections.map(s => ({ ...s, title: s.title.trim() })) };
      const saved = await saveLayout(value, store.revision);
      setStore({ state: "read", layout: saved.layout, revision: saved.revision });
      leave();
    } catch (e) {
      // Done is disabled while saving, so focus would fall to the page.
      if ((e as { httpStatus?: number }).httpStatus === 409) { setConflict(true); focusAfter.current = ["#home-reload"]; }
      else { setError(e instanceof Error ? e.message : "Home could not be saved."); focusAfter.current = ["#home-done"]; }
    } finally {
      setSaving(false);
    }
  }
  function reload() {
    leave();
    setStore(s => ({ ...s, state: "pending" }));
    load();
  }

  function onHandleKey(event: KeyboardEvent, widget: string) {
    const l = draft(), at = locate(l, widget)!;
    const next = event.key === "ArrowLeft" || event.key === "ArrowUp" ? step(l, widget, -1)
      : event.key === "ArrowRight" || event.key === "ArrowDown" ? step(l, widget, 1)
      : event.key === "Home" ? place(l, widget, at.section.id, 0)
      : event.key === "End" ? place(l, widget, at.section.id, at.section.widgets.length) : null;
    if (!next || dragging) return;
    event.preventDefault();
    if (!same(next, l)) change(next);
    announce(widget);
    focusAfter.current = [handle(widget)];
  }

  // A move across sections remounts the handle, so the drag listens on the window; the capture keeps it on the handle meanwhile.
  function onHandleDown(event: PointerEvent<HTMLButtonElement>, widget: string) {
    if (event.button !== 0 || dragging) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    const before = editRef.current!;
    let over = "";
    setDragging(widget);
    function move(e: globalThis.PointerEvent) {
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      const target = hit?.closest<HTMLElement>("[data-widget], [data-section]");
      const head = !!hit?.closest(".home-section-head");
      const key = !target ? "" : target.dataset.widget ? "widget " + target.dataset.widget : (head ? "head " : "section ") + target.dataset.section;
      // Act when the pointer enters another target, so widgets of different sizes do not swap back and forth under it.
      if (key === over) return;
      over = key;
      const l = draft(), at = locate(l, widget)!;
      let next: Layout | null = null;
      if (target?.dataset.widget && target.dataset.widget !== widget) {
        // The dragged widget takes the hovered widget's place.
        const to = locate(l, target.dataset.widget);
        if (to) next = place(l, widget, to.section.id, to.index);
      } else if (target?.dataset.section && (head || target.dataset.section !== at.section.id)) {
        // Over a section's header, or another section's empty area, it joins the end of that section. The gaps of
        // its own section's grid leave it where it is.
        next = place(l, widget, target.dataset.section, Infinity);
      }
      if (next && !same(next, l)) change(next);
    }
    releaseDrag.current = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", drop);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", escape, true);
      releaseDrag.current = null;
    };
    function end(restore: boolean) {
      releaseDrag.current?.();
      if (restore) setEdit(before);
      setDragging(null);
      announce(widget);
      focusAfter.current = [handle(widget)];
    }
    const drop = () => end(false);
    const cancel = () => end(true);
    function escape(e: globalThis.KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      end(true);
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", drop);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", escape, true);
  }

  function remove(widget: string) {
    const at = locate(draft(), widget)!;
    const next = at.section.widgets[at.index + 1];
    sections(s => ({ ...s, widgets: s.widgets.filter(w => w.id !== widget) }));
    focusAfter.current = [next ? handle(next.id) : `[data-section="${at.section.id}"] [data-add]`];
  }
  function resize(widget: string, size: Size) {
    sections(s => ({ ...s, widgets: s.widgets.map(w => w.id === widget ? { ...w, size } : w) }));
  }
  function addWidget(widget: string) {
    sections(s => s.id === adding ? { ...s, widgets: [...s.widgets, { id: widget, size: "M" }] } : s);
    setAdding(null);
    focusAfter.current = [handle(widget)];
  }
  function addSection() {
    const id = newSectionId(draft());
    change({ sections: [...draft().sections, { id, title: "New section", widgets: [] }] });
    focusAfter.current = [`[data-section="${id}"] input`];
  }
  function moveSection(index: number, delta: -1 | 1) {
    const list = [...draft().sections];
    [list[index], list[index + delta]] = [list[index + delta], list[index]];
    change({ sections: list });
    const at = `[data-section="${list[index + delta].id}"]`;
    focusAfter.current = [`${at} [data-move="${delta}"]`, `${at} [data-move="${-delta}"]`];
  }
  function deleteSection(index: number) {
    // Its widgets return to the Add widget list.
    const list = draft().sections.filter((_, i) => i !== index);
    change({ sections: list });
    const near = list[index] ?? list[index - 1];
    focusAfter.current = [near ? `[data-section="${near.id}"] input` : "#home-add-section"];
  }

  const editing = !!edit;
  const missing = edit ? Object.keys(catalog).filter(id => !locate(edit.draft, id)) : [];
  const addingTo = edit?.draft.sections.find(s => s.id === adding);
  return <div className={"page home-page" + (editing ? " editing" : "")}>
    <PageHeader title="Home">
      <SetupBanner />
      {edit ? <>
        <button id="home-add-section" type="button" className="btn sm" onClick={addSection} disabled={saving || edit.draft.sections.length >= 12}>
          <Icon name="plus" size={14} />Add section
        </button>
        {/* The draft shows the default as Done will draw it. */}
        <button type="button" className="btn sm" disabled={saving}
          onClick={() => setEdit({ ...edit, draft: leading(defaultLayout(admin), workspaceEmpty(reads)), reset: true })}>Reset to default</button>
        <button type="button" className="btn sm" onClick={leave} disabled={saving}>Cancel</button>
        {/* The server rejects an empty section title. Done waits for a drag to end, and the draft holds still while it saves. */}
        <button id="home-done" type="button" className="btn sm primary" onClick={done}
          disabled={saving || !!dragging || edit.draft.sections.some(s => !s.title.trim())}>Done</button>
      </> : (store.state === "read" || store.state === "failed") &&
        <button id="home-customize" type="button" className="btn sm" onClick={customize}><Icon name="sliders" size={14} />Customize</button>}
    </PageHeader>
    {store.state === "failed" && <Banner tone="warn" action={!editing && <button type="button" className="btn sm" onClick={reload}>Retry</button>}>
      Your Home layout could not be read. {saved ? "Showing the last saved layout." : "Showing the default."}
    </Banner>}
    {conflict && <Banner tone="warn" action={<button id="home-reload" type="button" className="btn sm" onClick={reload}>Reload</button>}>Home changed in another window.</Banner>}
    {error && <Banner tone="danger">{error}</Banner>}
    <p role="status" className="visually-hidden">{announcement}</p>
    {editing && <p id="home-move-help" className="visually-hidden">Drag to move. Arrow keys move one place, also into the next or previous section. Home and End move to the start or end of the section.</p>}
    {!layout.sections.length ? !editing && <p className="label">Home has no sections. Choose Customize to add one.</p>
      : layout.sections.map((s, i) => {
        const name = s.title.trim();
        return <section key={s.id} className="home-section" role="group" aria-labelledby={"home-section-" + s.id} data-section={s.id} inert={saving}>
          <div className="home-section-head">
            <h2 id={"home-section-" + s.id}>
              {editing ? <input className="input" aria-label="Section title" value={s.title} maxLength={40} aria-invalid={!s.title.trim()}
                onChange={e => sections(x => x.id === s.id ? { ...x, title: e.target.value } : x)} /> : s.title}
            </h2>
            <span className="label">{s.widgets.length === 1 ? "1 widget" : s.widgets.length + " widgets"}</span>
            {editing && <div className="home-section-tools">
              <button type="button" className="icon-btn" data-move="-1" aria-label={`Move section ${name} up`} disabled={i === 0}
                onClick={() => moveSection(i, -1)}><Icon name="up" /></button>
              <button type="button" className="icon-btn" data-move="1" aria-label={`Move section ${name} down`} disabled={i === layout.sections.length - 1}
                onClick={() => moveSection(i, 1)}><Icon name="down" /></button>
              <button type="button" className="icon-btn" aria-label={`Delete section ${name}`} onClick={() => deleteSection(i)}><Icon name="trash" /></button>
              <button type="button" className="btn sm" data-add aria-label={`Add widget to ${name}`} onClick={() => setAdding(s.id)}>
                <Icon name="plus" size={14} />Add widget
              </button>
            </div>}
          </div>
          <div className="home-grid">
            {s.widgets.map(w => {
              const widget = catalog[w.id as WidgetId];
              return <section key={w.id} role="region" aria-label={widget.title} data-widget={w.id} data-size={w.size}
                className={"home-widget" + (dragging === w.id ? " lifted" : "")}>
                <div className="home-widget-head">
                  <h3>{widget.title}</h3>
                  {widget.needs.some(key => reads[key].delayed && reads[key].data != null) &&
                    <span className="label home-failed" role="status">Stale · retrying</span>}
                  {editing ? <div className="home-toolbar">
                    <button type="button" className="icon-btn home-handle" aria-label={`Move ${widget.title}`} aria-describedby="home-move-help"
                      onPointerDown={e => onHandleDown(e, w.id)} onKeyDown={e => onHandleKey(e, w.id)}><Grip /></button>
                    <Segmented label={`Size of ${widget.title}`} value={w.size} options={sizes} onChange={size => resize(w.id, size)} />
                    <button type="button" className="icon-btn" aria-label={`Remove ${widget.title}`} onClick={() => remove(w.id)}><Icon name="close" /></button>
                  </div> : widget.href && <a className="home-more" href={widget.href()}>View all<Icon name="arrow-right" size={14} /></a>}
                </div>
                {/* Inert while editing, so the body's links neither navigate nor take focus. */}
                <div className="home-widget-body" inert={editing}><widget.Body size={w.size === "L" && phone ? "M" : w.size} reads={reads} /></div>
              </section>;
            })}
            {!s.widgets.length && <p className="home-section-empty label">
              {editing ? "Drag a widget here, or use Add widget." : "No widget in this section yet."}
            </p>}
          </div>
        </section>;
      })}
    <Dialog open={!!addingTo} onClose={() => setAdding(null)} title="Add widget" subtitle={addingTo && `Joins the end of ${addingTo.title.trim()} at size M.`}>
      {missing.length ? <ul className="home-add-list">{missing.map(id => <li key={id}>
        <button type="button" onClick={() => addWidget(id)}><strong>{title(id)}</strong><span className="label">{catalog[id as WidgetId].blurb}</span></button>
      </li>)}</ul> : <p className="label">Every widget is already on Home.</p>}
    </Dialog>
  </div>;
}
