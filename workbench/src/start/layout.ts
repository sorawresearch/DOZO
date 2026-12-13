import { readJson } from "../access/api";
import { site } from "../site";

export type Size = "S" | "M" | "L";
export type Placed = { id: string; size: Size };
export type Section = { id: string; title: string; widgets: Placed[] };
export type Layout = { sections: Section[] };
type Stored = { layout: Layout | null; revision: number };

export const layoutPath = "/api/home/layout";

const section = (id: string, title: string, widgets: [string, Size][]): Section =>
  ({ id, title, widgets: widgets.map(([widget, size]) => ({ id: widget, size })) });

export function defaultLayout(admin: boolean): Layout {
  // Each destination appears once on Home: the shortcuts under the title, and one suggested next step here.
  const start = section("get-started", "Get started", [["next", "L"]]);
  return admin
    ? { sections: [
        section("activity", "Activity", [["running", "L"], ["activity", "M"], ["runs", "M"]]),
        section("compute", "Compute", [["gpu", "M"], ["machines", "M"]]),
        section("results", "Results", [["checkpoints", "M"], ["benchmarks", "M"], ["datasets", "L"]]),
        start,
      ] }
    : { sections: [
        section("activity", "Activity", [["running", "L"], ["runs", "M"], ["activity", "M"]]),
        section("results", "Results", [["checkpoints", "M"], ["benchmarks", "M"], ["datasets", "M"], ["gpu", "M"]]),
        start,
      ] };
}

export function leading(layout: Layout, empty: boolean | undefined): Layout {
  const start = layout.sections.find(s => s.id === "get-started");
  if (empty === undefined || !start) return layout;
  const rest = layout.sections.filter(s => s !== start);
  return { sections: empty ? [start, ...rest] : [...rest, start] };
}

export function known(layout: Layout, ids: ReadonlySet<string>): Layout {
  return { sections: layout.sections.map(s => ({ ...s, widgets: s.widgets.filter(w => ids.has(w.id)) })) };
}

export function locate(layout: Layout, widget: string): { section: Section; index: number } | null {
  for (const s of layout.sections) {
    const index = s.widgets.findIndex(w => w.id === widget);
    if (index >= 0) return { section: s, index };
  }
  return null;
}

export function place(layout: Layout, widget: string, target: string, index: number): Layout {
  const found = locate(layout, widget);
  if (!found || !layout.sections.some(s => s.id === target)) return layout;
  const item = found.section.widgets[found.index];
  const sections = layout.sections.map(s => ({ ...s, widgets: s.widgets.filter(w => w.id !== widget) }));
  const into = sections.find(s => s.id === target)!;
  into.widgets.splice(Math.max(0, Math.min(index, into.widgets.length)), 0, item);
  return { sections };
}

export function step(layout: Layout, widget: string, delta: -1 | 1): Layout {
  const found = locate(layout, widget);
  if (!found) return layout;
  const at = layout.sections.indexOf(found.section);
  const to = found.index + delta;
  if (to >= 0 && to < found.section.widgets.length) return place(layout, widget, found.section.id, to);
  const next = layout.sections[at + delta];
  if (!next) return layout;
  return place(layout, widget, next.id, delta < 0 ? next.widgets.length : 0);
}

export function newSectionId(layout: Layout): string {
  const used = new Set(layout.sections.map(s => s.id));
  let n = 1;
  while (used.has("section-" + n)) n++;
  return "section-" + n;
}

export function readLayout() {
  return readJson<Stored>(layoutPath);
}

export function saveLayout(layout: Layout | null, revision: number) {
  return readJson<Stored>(layoutPath, {
    method: "POST",
    signal: AbortSignal.timeout(site.ui.action_timeout_ms),
    headers: { "Content-Type": "application/json", "X-Workcell-Action": "home" },
    body: JSON.stringify({ layout, revision }),
  });
}
