// Exercise the pure Home layout operations through the production module.
//
// Operator flow: arranging Home. Pins the default sections for members and administrators and the
// pure operations behind Customize (reorder, move between sections, drop unknown widgets, new
// section IDs), plus the sparkline path drawn by Home widgets and Compute. No browser or gateway: Vite
// loads src/start/layout.ts and src/start/spark.ts in SSR mode under a stubbed location and
// window.dozoSite. Run directly with `node workbench/tests/home-layout.mjs` (part of make test-browser).
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

globalThis.location = new URL("http://127.0.0.1:8765/workbench/");
globalThis.window = new EventTarget();
window.dozoSite = {
  ui: {catalog_poll_ms:60000, request_timeout_ms: 10000, report_concurrency:2, catalog_preview_ms:30000, response_cache_entries: 2, response_cache_bytes: 20, response_cache_item_bytes: 15},
};
const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false, appType: "custom", server: {middlewareMode: true, hmr: false},
});
try {
  const {defaultLayout, leading, known, step, place, locate, newSectionId} = await server.ssrLoadModule("/src/start/layout.ts");
  const {sparkPath, evenly} = await server.ssrLoadModule("/src/start/spark.ts");
  // A missing sample is a gap, never 0, and x follows the time given, not the index.
  assert.equal(sparkPath([{x: 0, v: 50}, {x: 0.25, v: null}, {x: 0.5, v: 50}, {x: 1, v: 100}]), "M50.00 20.50 L100.00 2.00");
  assert.equal(sparkPath([{x: 0, v: 0}, {x: 0.9, v: 100}]), "M0.00 39.00 L90.00 2.00");
  assert.equal(sparkPath([{x: 0, v: 5}, {x: 0.5, v: null}, {x: 1, v: 5}]), "", "single points are not drawn");
  assert.equal(sparkPath(evenly([0, 1, 0]), 1), "M0.00 39.00 L50.00 2.00 L100.00 39.00");
  const ids = layout => layout.sections.map(s => s.id);
  const widgets = (layout, section) => layout.sections.find(s => s.id === section).widgets.map(w => w.id);

  // Members get Activity, Results and Get started; administrators also get Compute. No widget appears twice.
  const d = defaultLayout(false);
  const admin = defaultLayout(true);
  assert.deepEqual(ids(d), ["activity", "results", "get-started"]);
  assert.deepEqual(ids(admin), ["activity", "compute", "results", "get-started"]);
  for (const layout of [d, admin]) {
    const all = layout.sections.flatMap(s => s.widgets.map(w => w.id));
    assert.equal(new Set(all).size, all.length, "no widget repeats");
  }
  assert.deepEqual(widgets(admin, "activity"), ["running", "activity", "runs"]);
  // Home keeps one set of entry points: the shortcut row. Get started holds only the next step.
  assert.deepEqual(widgets(admin, "get-started"), ["next"]);

  // An empty workspace leads with Get started, a busy one ends with it, and an unknown state or a
  // layout without Get started stays as it is.
  const before = structuredClone(d);
  assert.deepEqual(ids(leading(d, true)), ["get-started", "activity", "results"]);
  assert.deepEqual(ids(leading(d, false)), ["activity", "results", "get-started"]);
  assert.equal(leading(d, undefined), d);
  const noStart = {sections: [{id: "a", title: "A", widgets: []}]};
  assert.equal(leading(noStart, true), noStart);

  // A step moves a widget one place, across a section edge into the neighboring section, and leaves
  // the first widget or an unknown one where it is.
  assert.deepEqual(widgets(step(d, "runs", -1), "activity"), ["runs", "running", "activity"]);
  assert.deepEqual(step(d, "running", -1), d);
  assert.deepEqual(widgets(step(d, "checkpoints", -1), "activity"), ["running", "runs", "activity", "checkpoints"]);
  assert.deepEqual(widgets(step(d, "activity", 1), "results").slice(0, 2), ["activity", "checkpoints"]);
  assert.deepEqual(step(d, "start", 1), d);
  assert.deepEqual(step(d, "nope", 1), d);

  // Placing a widget removes it from its old section and clamps the index to the target's length.
  const toActivity = place(d, "gpu", "activity", 0);
  assert.equal(widgets(toActivity, "activity")[0], "gpu");
  assert.ok(!widgets(toActivity, "results").includes("gpu"));
  assert.equal(widgets(place(d, "gpu", "results", 99), "results").at(-1), "gpu");

  // A saved layout drops widgets this workbench does not know.
  const stray = {sections: [{id: "a", title: "A", widgets: [{id: "nope", size: "M"}, {id: "runs", size: "S"}]}]};
  assert.deepEqual(known(stray, new Set(["runs"])).sections[0].widgets, [{id: "runs", size: "S"}]);

  // New sections take the first free section-N ID, and locate finds a widget's section and index.
  assert.equal(newSectionId(d), "section-1");
  assert.equal(newSectionId({sections: [{id: "section-1", title: "", widgets: []}, {id: "section-2", title: "", widgets: []}]}), "section-3");
  assert.deepEqual(locate(d, "gpu"), {section: d.sections[1], index: 3});
  assert.equal(locate(d, "nope"), null);

  assert.deepEqual(d, before, "operations do not mutate their input");
  console.log("Home layout operations passed.");
} finally {
  await server.close();
}
