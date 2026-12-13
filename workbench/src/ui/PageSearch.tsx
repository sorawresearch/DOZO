// Page search: the palette that opens from the Search button in the workspace bar (the phone bar on a phone) or with
// ⌘K / Ctrl+K. It lists the pages and sections of the current navigation, the same filtered routes as the sidebar,
// and then the records the account can open. Records come from the list APIs those pages already read (`sources`),
// fetched once per opening through the shared response cache (readSnapshot); a source that is denied or fails
// adds nothing. Every selection navigates through the shared navigation guard. ui/AppNav.tsx places it.
import { useEffect, useRef, useState } from "react";
import { useCombobox } from "downshift";
import { navigateInApp } from "../appNavigation";
import { useAuth } from "../auth";
import { contextualGuide } from "../handbookLinks";
import { hardwareHref, libraryHref, libraryPath, statusHref, type DevicesPart } from "../hardware/libraryApi";
import { recordHref, versionsPath, type Dataset } from "../research/api";
import { arenaHref } from "../research/arena/arenaModel";
import { checkpointPath, checkpointTitle, type Catalog as Checkpoints } from "../research/eval/checkpointData";
import { catalogPath as studiesPath, type Catalog as Studies } from "../research/studies/api";
import type { Directory } from "../access/api";
import { readSnapshot } from "../responseCache";
import { routeHref, type Route, type RouteId } from "../routes";
import { openSettings } from "../settings/SettingsHost";
import { site } from "../site";
import { demonstrationHref, onlineLibraryHref, studioHref, type SceneFile } from "../studio/sceneApi";
import { Icon, type IconName } from "./Icon";
import "./pageSearch.css";

// More words that find a page besides its label and group: the tasks it serves and other names operators use.
const keywords: Partial<Record<RouteId, string>> = {
  editor: "studio build a scene run a scene",
  data: "prepare data",
  trainingRuns: "train a policy OpenVLA LoRA",
  jobs: "all runs simulation training evaluation queue status",
  foundation: "fine-tune fine-tuning finetune finetuning",
  benchmarks: "evaluate scores results",
  compare: "scores comparison",
  training: "metrics charts plots loss",
  runs: "replay",
};

/** One result: a page, a section inside a page, or a record. `href` replaces the page's own address; `record`,
 *  set only on records, is their unique key ("<group>:<id>"). */
type Destination = Pick<Route, "id" | "label" | "icon" | "group"> & { href?: () => string; keywords?: string; record?: string };

/** A place inside a page with its own link, listed under its page's label and only while that page is in the
 *  navigation. `requiresEditor` hides it from accounts that cannot edit the workspace; `requiresStudio` hides it
 *  when the MuJoCo Studio component is not installed (`site.research_components.studio` is false). */
type Section = Omit<Destination, "group"> & { requiresEditor?: boolean; requiresStudio?: boolean };

const sections: Section[] = [
  { id: "runs", label: "Archive analysis", icon: "bars", href: () => recordHref("runs", { analysis: "open" }),
    keywords: "task outcomes field coverage measurements CSV" },
  { id: "editor", label: "Set up a demonstration", icon: "video", requiresEditor: true, requiresStudio: true,
    href: () => demonstrationHref(new URL(routeHref("editor"), location.href).searchParams.get("scene") ?? undefined),
    keywords: "record demonstrations" },
  { id: "runs", label: "Scene recordings", icon: "episode", href: () => recordHref("runs", { scope: "scene" }),
    keywords: "demonstrations" },
  { id: "trainingRuns", label: "Scene training", icon: "curve", requiresEditor: true,
    href: () => recordHref("training", { view: "runs", launch: "scene" }), keywords: "train from demonstrations OpenVLA" },
  { id: "trainingRuns", label: "New training run", icon: "queue", requiresEditor: true,
    href: () => recordHref("training", { view: "runs", launch: "new" }), keywords: "fine-tune OpenVLA LoRA" },
  { id: "hardware", label: "Hardware status", icon: "arm", href: statusHref, keywords: "device status machines GPUs online participation" },
  { id: "hardware", label: "Library", icon: "arm", href: libraryHref, keywords: "models" },
  { id: "hardware", label: "Devices", icon: "arm", href: () => hardwareHref({ view: "devices" }), keywords: "my devices register cameras arms sensors" },
  { id: "hardware", label: "Sources", icon: "link", href: () => hardwareHref({ view: "sources" }), keywords: "linked" },
  { id: "simulation", label: "Online library", icon: "world", href: onlineLibraryHref, keywords: "NVIDIA SimReady assets USD" },
  { id: "arena", label: "Leaderboards", icon: "podium", href: () => arenaHref("board") },
  { id: "arena", label: "Compare models", icon: "compare", href: () => arenaHref("compare") },
  { id: "arena", label: "Sources", icon: "link", href: () => arenaHref("sources") },
];

/** A record found through the list API its page already reads. */
type Found = { id: string; label: string; detail?: string; href: string };
/** One record source: the list API (`url`) of `page`, shown under `group` with `icon`. `admin` sources are read
 *  only for administrators and `studio` sources only when the MuJoCo Studio component is installed; `rows` turns
 *  the response into records. */
type Source = { page: RouteId; group: string; icon: IconName; url: string; admin?: boolean; studio?: boolean; rows: (data: never) => Found[] };
// A deep link in this document: the current path, the page's query and its hash route.
const at = (query: Record<string, string>, hash: string) => location.pathname + "?" + new URLSearchParams(query) + "#" + hash;
const sources: Source[] = [
  { page: "checkpoints", group: "Checkpoint", icon: "checkpoint", url: checkpointPath, rows: (data: Checkpoints) =>
    data.checkpoints.filter(c => !c.card.trashed).map(c => ({ id: c.id, label: checkpointTitle(c), detail: c.recipe, href: at({ checkpoint: c.id }, "checkpoints") })) },
  { page: "trainingRuns", group: "Training run", icon: "queue", url: "/api/training/jobs?view=registry",
    rows: (data: { recipes: { id: string; label: string }[]; jobs: { id: string; recipe: string; state: string }[] }) =>
      data.jobs.map(j => ({ id: j.id, label: data.recipes.find(r => r.id === j.recipe)?.label ?? j.recipe, detail: j.state,
        href: at({ view: "runs", job: j.id }, "training") })) },
  { page: "trainingRuns", group: "Training run", icon: "queue", url: "/api/training/vla?view=notices",
    rows: (data: { runs: { id: string; label: string; state: string }[] }) =>
      data.runs.map(r => ({ id: r.id, label: r.label, detail: r.state, href: at({ view: "runs", job: r.id }, "training") })) },
  // Only the newest 500 runs are searched; finding older runs would need a query on the server.
  { page: "simulation", group: "Simulation run", icon: "sim", url: "/api/runs/library?view=selector&limit=500", studio: true,
    rows: (data: { records: { id: string; name?: string; task?: string; simulator?: string }[] }) =>
      data.records.map(r => ({ id: r.id, label: r.name || r.task || r.id, detail: [r.task, r.simulator].filter(Boolean).join(" · "),
        href: at({ run: r.id }, "simulation") })) },
  { page: "data", group: "Dataset", icon: "data", url: versionsPath, rows: (data: { versions: Dataset[] }) =>
    data.versions.map(v => ({ id: v.id, label: v.name + " · v" + v.version, detail: v.channel, href: at({ version: v.id }, "data") })) },
  { page: "studies", group: "Study", icon: "flask", url: studiesPath, rows: (data: Studies) =>
    data.studies.map(s => ({ id: s.id, label: s.title, href: at({ study: s.id }, "studies") })) },
  { page: "editor", group: "Scene", icon: "bbox", url: "/api/scenes/files", rows: (data: { files: SceneFile[] }) =>
    data.files.filter(f => !f.trashed).map(f => ({ id: f.id, label: f.name, detail: f.folder, href: studioHref(f.head) })) },
  // Hardware → Devices has no per-device link, so every device opens the Devices view.
  { page: "hardware", group: "Device", icon: "arm", url: libraryPath + "?part=devices", rows: (data: DevicesPart) =>
    data.devices.map(d => ({ id: d.id, label: d.name, detail: data.models.find(m => m.id === d.model_id)?.name ?? d.role,
      href: hardwareHref({ view: "devices" }) })) },
  { page: "access", group: "Account", icon: "user", url: "/api/admin/directory", admin: true, rows: (data: Directory) =>
    data.accounts.map(a => ({ id: a.user, label: a.user, detail: a.enabled ? undefined : "Deactivated", href: at({ tab: "accounts" }, "access") })) },
  { page: "access", group: "Workspace", icon: "folder", url: "/api/admin/directory", admin: true, rows: (data: Directory) =>
    data.workspaces.map(w => ({ id: w.id, label: w.name, detail: w.id, href: at({ tab: "workspaces" }, "access") })) },
];
// At most this many records per group, so one large source cannot push the others out of view.
const perGroup = 5;

// The key hint on the trigger. Either modifier opens the palette on every platform.
const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K";

/**
 * Pages come from the current navigation. Records come from the list reads of those pages, once per opening.
 *
 * @param pages The routes in the current navigation, already filtered for the account and the installation.
 * @param active The current page, so Handbook opens the guide for it.
 * @returns `trigger`, the Search button, and `dialog`, the palette. Only the trigger moves between the desktop and
 *   phone bars; the dialog stays mounted in one place, so an open search keeps its query across a layout change.
 *
 * ⌘K / Ctrl+K opens it unless another dialog or modal is open, an input method is composing, or the key was
 * already handled. Escape, a click on the backdrop, the Close button, a selection and browser history navigation
 * close it; closing never navigates. Settings opens the settings dialog, Handbook the page's guide, and anything
 * else navigates in the document through the navigation guard, after which focus moves to the main region.
 */
export function usePageSearch(pages: Route[], active: RouteId | null) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  function show() {
    dialog.current?.showModal();
    setOpen(true);
  }
  function close() {
    setOpen(false);
    dialog.current?.close();
  }
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "k"
        || event.defaultPrevented || event.isComposing || document.querySelector("dialog[open], [aria-modal=true]")) return;
      event.preventDefault();
      show();
    }
    window.addEventListener("keydown", key);
    window.addEventListener("popstate", close);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("popstate", close);
    };
  }, []);
  async function select({ id, href }: Destination) {
    close();
    if (id === "settings") openSettings();
    else if (id === "handbook") await navigateInApp(contextualGuide(active));
    else {
      const next = new URL(href?.() ?? routeHref(id), location.href);
      if (next.href !== location.href && !await navigateInApp(next)) return;
      // Skip the sidebar on the next Tab. A cancelled draft exit keeps the original focus.
      requestAnimationFrame(() => document.querySelector<HTMLElement>("main.app-main")?.focus({ preventScroll: true }));
    }
  }
  // Only the trigger moves between toolbars. Keep the open dialog and its query across resizes.
  return {
    trigger: <button type="button" className="page-search" aria-label="Search pages and records" aria-haspopup="dialog"
      aria-keyshortcuts="Meta+k Control+k" title={"Search pages and records · " + shortcut} onClick={show}>
      <Icon name="search" size={18} /><span>Search</span><kbd className="kbd">{shortcut}</kbd>
    </button>,
    dialog: <dialog className="page-finder" ref={dialog} aria-label="Search pages and records" onCancel={close}
      onClick={event => { if (event.target === dialog.current) close(); }}>
      {open && <PageResults pages={pages} select={select} close={close} />}
    </dialog>,
  };
}

/**
 * Read each available page's list once while the palette is open. A denied or failed read contributes nothing.
 * Sources that share a URL share one read, and the reads are aborted when the palette closes. `pending` stays true
 * until every source has answered or failed.
 */
function useRecords(pages: Route[]) {
  const { admin } = useAuth();
  // One slot per source keeps the order of the list independent of which read answers first.
  const [found, setFound] = useState<(Destination[] | undefined)[]>([]);
  // The sources are chosen once per opening: pages in the navigation, the account's role and the installed parts.
  const [wanted] = useState(() => sources.filter(s => pages.some(p => p.id === s.page) && (!s.admin || admin)
    && (!s.studio || site.research_components?.studio !== false)));
  useEffect(() => {
    const controller = new AbortController();
    const reads = new Map<string, Promise<unknown>>();
    wanted.forEach((source, index) => {
      if (!reads.has(source.url)) reads.set(source.url, readSnapshot(source.url, controller.signal));
      const settle = (rows: Destination[]) => {
        if (!controller.signal.aborted) setFound(all => Object.assign([...all], { [index]: rows }));
      };
      reads.get(source.url)!.then(data => source.rows(data as never).map((row): Destination => ({
        id: source.page, icon: source.icon, group: source.group, label: row.label, record: source.group + ":" + row.id,
        keywords: [row.id, row.detail].join(" "), href: () => row.href,
      }))).catch(() => []).then(settle);
    });
    return () => controller.abort();
  }, [wanted]);
  return { found: found.flatMap(rows => rows ?? []), pending: wanted.some((_, index) => !found[index]) };
}

/**
 * The palette body: a Downshift combobox over the results. A query matches a result when every word appears in its
 * group, label or keywords (for a record, its ID and detail), ignoring case. Pages and sections come first, then,
 * once something is typed, records, at most `perGroup` per group. The first result is highlighted, so Enter opens
 * it; the arrow keys move the highlight.
 */
function PageResults({ pages, select, close }: { pages: Route[]; select: (page: Destination) => void; close: () => void }) {
  const { status, access } = useAuth();
  // An installation without sign-in edits freely; otherwise the active workspace's capability decides.
  const editor = status === "open" || access?.workspace_edit;
  const [query, setQuery] = useState("");
  const records = useRecords(pages);
  const terms = query.toLowerCase().trim().split(/\s+/);
  const destinations: Destination[] = pages.map(page => ({ ...page, keywords: keywords[page.id] }));
  for (const section of sections) {
    if (section.requiresEditor && !editor) continue;
    if (section.requiresStudio && site.research_components?.studio === false) continue;
    const parent = pages.find(page => page.id === section.id);
    if (parent) destinations.push({ ...section, group: parent.label, keywords: [parent.group, section.keywords].join(" ") });
  }
  const matches = ({ group, label, keywords }: Destination) => {
    const text = [group, label, keywords].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  };
  const shown = new Map<string, number>();
  // Records appear once something is typed, after every matching page.
  const items = [...destinations.filter(matches), ...(query.trim() ? records.found.filter(record => {
    if (!matches(record)) return false;
    const count = shown.get(record.group) ?? 0;
    shown.set(record.group, count + 1);
    return count < perGroup;
  }) : [])];
  const { getInputProps, getMenuProps, getItemProps, highlightedIndex } = useCombobox({
    items, isOpen: true, inputValue: query, defaultHighlightedIndex: 0,
    itemToString: item => item?.label ?? "",
    // Downshift also selects the highlighted item on blur. Dismissal must never navigate.
    onSelectedItemChange: ({ selectedItem, type }) => {
      const actions = useCombobox.stateChangeTypes;
      if (selectedItem && (type === actions.InputKeyDownEnter || type === actions.ItemClick)) select(selectedItem);
    },
  });
  return <div>
    <div className="finder-input">
      <Icon name="search" />
      <input {...getInputProps({ autoFocus: true, "aria-label": "Find a page or record", "aria-labelledby": undefined,
        // A controlled input needs the new value during the input event, before Downshift effects run.
        onChange: event => setQuery(event.currentTarget.value),
        placeholder: "Search pages and records…", onKeyDown: e => { if (e.key === "Escape") close(); } })} />
      <button className="icon-btn" aria-label="Close search" onClick={close}><Icon name="close" /></button>
    </div>
    <ul {...getMenuProps({ "aria-label": "Pages and records", "aria-labelledby": undefined })}>
      {items.map((item, index) => <li key={item.record ?? item.id + item.label} {...getItemProps({ item, index })}
        data-highlighted={index === highlightedIndex || undefined} data-record={item.record ? "" : undefined}>
        <Icon name={item.icon} size={18} /><span>{item.label}</span><small>{item.group}</small>
      </li>)}
    </ul>
    {query.trim() && records.pending && <p role="status" className="finder-note">Searching records…</p>}
    {!items.length && !records.pending && <p role="status">No matching pages or records<br />
      <small>Search by name or ID. Records come from the pages you can open.</small></p>}
  </div>;
}
