// What the research assistant may read from the page you are on. Design: design/prototype/RAWidget.dc.html.
// The window shows this before sending. Pages that hold credentials are never read.
import { routeById, type RouteId } from "../routes";
import type { PageContext } from "./raApi";

export const NEVER_READ: RouteId[] = ["access", "settings", "assistant"];
const SECRET = /(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Fa-f0-9]{40,})/g;
const clean = (text: string | null | undefined, limit = 200) =>
  (text ?? "").replace(/\s+/g, " ").trim().replace(SECRET, "[removed]").slice(0, limit);

const PRIVATE = ".ra-window,.ra-pill,dialog,[role=dialog],form,input,textarea,select,[contenteditable=true]";
export function safeSelection(main: Element, selection: Selection | null) {
  if (!selection?.rangeCount) return "";
  const range = selection.getRangeAt(0);
  if (!main.contains(range.commonAncestorContainer)) return "";
  const node = range.commonAncestorContainer;
  const el = node instanceof Element ? node : node.parentElement;
  if (!el || el.closest(PRIVATE) || [...main.querySelectorAll(PRIVATE)].some(privateNode => range.intersectsNode(privateNode))) return "";
  return clean(selection.toString(), 2000);
}

function visible(el: Element) {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight * 3;
}

/** The page's own text, never form fields, from the main area outside the assistant. */
export function capture(page: RouteId, options: { tables: boolean; selection: boolean }): PageContext | null {
  if (NEVER_READ.includes(page)) return null;
  const main = document.querySelector("main.app-main") ?? document.querySelector("main");
  if (!main) return null;
  const outside = (el: Element) => !el.closest(PRIVATE);
  const items: string[] = [];
  const headings = [...main.querySelectorAll("h1, h2")].filter(h => outside(h) && visible(h)).map(h => clean(h.textContent, 120)).filter(Boolean);
  items.push(...[...new Set(headings)].slice(0, 6));
  const tabs = [...main.querySelectorAll('[aria-current="page"], [role="tab"][aria-selected="true"], [aria-pressed="true"]')]
    .filter(outside).map(t => clean(t.textContent, 60)).filter(Boolean);
  if (tabs.length) items.push("Selected: " + [...new Set(tabs)].slice(0, 10).join(" · "));
  const tables = options.tables ? [...main.querySelectorAll("table")].filter(t => outside(t) && visible(t)).slice(0, 3).map(t => {
    const head = [...(t.querySelector("thead tr:last-child") ?? t.querySelector("tr"))?.querySelectorAll("th, td") ?? []].map(c => clean(c.textContent, 60));
    // A single cell spanning the table is an empty, loading or error message.
    const rows = [...t.tBodies].flatMap(body => [...body.rows])
      .filter(row => row.cells.length && !(row.cells.length === 1 && row.cells[0].colSpan > 1) && visible(row))
      .slice(0, 40).map(row =>
        [...row.cells].slice(0, 14).map(c => clean(c.getAttribute("aria-label") || c.textContent, 160)));
    const caption = clean(t.getAttribute("aria-label") || t.querySelector("caption")?.textContent ||
      document.getElementById(t.getAttribute("aria-labelledby") ?? "")?.textContent || "Table", 120);
    return { caption, columns: head.slice(0, 14), rows };
  }) : [];
  const selection = options.selection ? safeSelection(main, getSelection()) : "";
  return {
    label: routeById[page].label + (headings[0] && headings[0] !== routeById[page].label ? " · " + headings[0] : ""),
    items, tables, selection: selection || undefined, url: location.pathname,
  };
}

export const rowCount = (n: number) => n === 1 ? "1 row" : n + " rows";

/** A short line per item for "What is sent". */
export function describe(context: PageContext) {
  return [
    ...context.items,
    ...(context.tables ?? []).map(t => `${t.caption} · ${rowCount(t.rows.length)} × ${t.columns.length} ${t.columns.length === 1 ? "column" : "columns"}`),
    ...(context.selection ? ["Selection · " + context.selection.slice(0, 80) + (context.selection.length > 80 ? "…" : "")] : []),
  ];
}
