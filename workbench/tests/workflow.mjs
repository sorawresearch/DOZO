// Home, the sidebar, Getting started, Settings → Components and the World transfer entry, as researchers see them
// on a gateway without an Onboard Computer.
// Run via PYTHONPATH=. python3 workbench/tests/start_fixture.py, which runs start.mjs and then this file. The
// harness serves the built workbench from a temporary root on a loopback gateway with the workcell disabled and no
// accounts. Stubbed /api/auth/session replies stand in for a viewer or an editor of the "vision" workspace, outside
// the workcell workspace, and counts() stubs the list reads Home's widgets share, so each case decides what exists.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { openAccountItem } from "./account-menu.mjs";

const { origin } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ channel: "chrome" });
const now = Date.now() / 1000;
const researcher = {
  required: true, user: "researcher", admin: false, workspace: "vision", workspaces: [{ id: "vision", name: "Vision", role: "viewer" }],
  expires: now + 3600, mfa_enabled: true,
};
/**
 * A completed checkpoint record as /api/training/checkpoints lists it, saved now.
 * @param id checkpoint ID, also its label
 * @param scored whether it carries one benchmark result
 * @param kind checkpoint kind: "adapter" for a fine-tuned policy, "dynamics" for a state-dynamics model
 */
const checkpoint = (id, scored, kind = "adapter") => ({ id, label: id, recipe: "r", kind, state: "completed", created_at: now, saved_at: now,
  dataset: null, parent_id: null, base_model: null, digest: "d", bytes: 1, files: [], purge_blocked: null, metrics: {},
  card: { revision: 1, tags: [], starred: false, trashed: false },
  benchmarks: scored ? [{ id: "b", label: "b", suite: "s", kind: "k", saved_at: now, metrics: {}, episodes: 1, samples: 1 }] : [] });

/** Open a page in `context` that collects uncaught page errors in `page.errors`, and go to `path` when given. */
async function open(context, path) {
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  if (path) await page.goto(origin + path);
  return page;
}
// An empty notification feed and an empty compute state, so the bell and the machine reads stay quiet on Home.
const zeroCounts = { all: 0, runs: 0, compute: 0, reviews: 0 };
const notifications = { items: [], counts: zeroCounts, unread: zeroCounts, latest: 0, revision: 0,
  preferences: { kinds: Object.fromEntries(["finished", "failed", "machine", "review"].map((k) => [k, { app: true, browser: false }])),
    quiet_hours: { enabled: false, start: "22:00", end: "07:00" } } };
const compute = { machines: [], jobs: [], can_manage: false, now, hold: { on: false, by: null, at: null }, ca_fingerprint: null,
  clock: { weekday: 0, hour: 12, minute: 0 },
  config: { heartbeat_s: 10, offline_after_s: 60, join_code_ttl_s: 600, kinds: [], accepts: [], scheduled: [],
    night_window: { start_hour: 22, end_hour: 6, weekends: true }, revision: "r", placed: [], history_minutes: 60, job_silence_s: 300,
    max_upload_bytes: 1, max_machines: 8, usage_retention_days: 30 } };
/**
 * Serve the reads Home's widgets share from fixed counts, with a saved layout when given. A value of "fail" answers 500.
 * @param page the page whose routes are stubbed; call before navigating
 * @param options.runs simulation runs in Run history
 * @param options.scene scene recordings
 * @param options.versions dataset versions
 * @param options.checkpoints checkpoint records, see checkpoint()
 * @param options.operator whether the dataset read reports the session as an operator of the workspace's records
 * @param options.layout the account's saved Home layout; null keeps the default sections
 */
async function counts(page, { runs = 0, scene = 0, versions = 0, checkpoints = [], operator = true, layout = null }) {
  const reply = (value, json) => (route) => value === "fail" ? route.fulfill({ status: 500, json: { error: "down" } }) : route.fulfill({ json });
  const record = (_, i) => ({ id: "run-" + i, name: "Run " + i, task: "t", simulator: "s", method: "m", state: "completed", outcome: "success",
    updated_at: now - i, trashed: false, can_trash: false, preset: "p" });
  await page.route("**/api/runs/library?view=history&limit=8", reply(runs, { operator: true, records: Array.from({ length: runs }, record), page: 0,
    total: runs, counts: { runs, trash: 0 } }));
  await page.route("**/api/home/layout", (route) => route.fulfill({ json: { layout, revision: 0 } }));
  await page.route((url) => url.pathname === "/api/compute/state", (route) => route.fulfill({ json: compute }));
  await page.route("**/api/notifications?*", (route) => route.fulfill({ json: notifications }));
  await page.route("**/api/scenes/runs", reply(scene, { runs: Array.from({ length: scene }, (_, i) => ({ id: "scene-run-" + i, state: "completed" })) }));
  await page.route("**/api/data/versions", reply(versions, { operator, versions: Array.from({ length: versions }, (_, i) => ({ id: "v" + i, name: "Dataset " + i, version: 1,
    run_count: 3, sample_count: 120, splits: { train: 100, validation: 20 }, created_at: now - i })) }));
  await page.route("**/api/training/checkpoints", reply(checkpoints, { operator: true, revision: "r", checkpoints }));
}

try {
  // A researcher in another workspace lands on Home, not on the workcell 403, and never sees the workcell pages.
  const member = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await member.route("**/api/auth/session", (route) => route.fulfill({ json: researcher }));
  const workcellRequests = [];
  member.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (["/api/monitor", "/api/telemetry", "/api/calibration", "/api/workcell-controls"].includes(path)) workcellRequests.push(path);
  });
  // The gateway reports a viewer as not an operator of the workspace's records.
  let page = await open(member);
  await counts(page, { operator: false });
  await page.goto(origin + "/workbench/");
  await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
  assert.equal(await page.getByText("Workcell access required").count(), 0);
  const nav = page.getByRole("navigation", { name: "Workspace" });
  assert.deepEqual(await nav.locator(".nav-section[role=group]").evaluateAll((groups) => groups.map((g) => g.getAttribute("aria-label"))),
    ["Simulation", "Data", "Training", "Evaluation", "Loops", "Platform"]);
  for (const gone of ["Monitoring", "Spatial", "Hardware", "Depth camera"])
    assert.equal(await nav.getByRole("link", { name: gone, exact: true }).count(), 0);
  // Every page is one level deep: nothing in the sidebar is folded away.
  assert.equal(await nav.locator("details, summary").count(), 0);
  assert.equal(await nav.getByRole("link", { name: "Compare checkpoints", exact: true }).isVisible(), true);
  // Home offers each destination once: the shortcuts under the title and one suggested step. The workcell is not offered without access.
  const shortcuts = page.getByRole("navigation", { name: "Research shortcuts" });
  const next = page.getByRole("region", { name: "Next step", exact: true });
  await shortcuts.getByRole("link", { name: "Build a scene" }).waitFor();
  assert.equal(await shortcuts.getByRole("link", { name: "Inspect workcell" }).count(), 0);
  for (const gone of ["Start from", "Closed-loop tools"])
    assert.equal(await page.getByRole("region", { name: gone, exact: true }).count(), 0, gone + " repeated the shortcuts");
  // A viewer is told who can start the suggested step.
  await next.getByRole("link", { name: "Open Simulation" }).waitFor();
  await next.getByText("An editor of this workspace can start this step.", { exact: false }).waitFor();
  // The sidebar marks the current page. Annotation is a tab of a dataset version, so its old link lands on Datasets.
  await page.goto(origin + "/workbench/#annotation");
  const datasetsLink = nav.getByRole("link", { name: "Datasets", exact: true });
  await page.waitForURL(/#data$/);
  assert.equal(await datasetsLink.getAttribute("aria-current"), "page");
  assert.equal(await nav.getByRole("link", { name: "Annotation", exact: true }).count(), 0);
  // The collapsed sidebar keeps every page as an icon.
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await datasetsLink.waitFor();
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  // Getting started tells a member what each area is for and the common paths; the setup checklist is an administrator's.
  await page.goto(origin + "/workbench/#start");
  const paths = page.getByRole("region", { name: "Common paths" });
  await paths.getByRole("listitem").filter({ hasText: "Evaluate a checkpoint" }).getByRole("link", { name: "Benchmarks" }).waitFor();
  assert.match(await paths.getByRole("listitem").filter({ hasText: "Train a policy" }).getByRole("link", { name: "Manage runs" })
    .getAttribute("href"), /\?view=runs#training$/);
  await paths.getByRole("listitem").filter({ hasText: "Use the assistant" }).getByRole("link", { name: "Research assistant" }).waitFor();
  const areas = page.getByRole("region", { name: "What each area is for" });
  await areas.getByRole("listitem").filter({ hasText: "Platform" }).getByRole("link", { name: "Jobs" }).waitFor();
  assert.equal(await areas.getByText("Monitoring", { exact: true }).count(), 0, "No workcell area without workcell access");
  assert.equal(await page.getByRole("list", { name: "Setup checklist" }).count(), 0);
  // Moving the trigger to either toolbar must keep an open search focused.
  const desktopSize = page.viewportSize();
  const phoneSize = { width: 375, height: 812 };
  await page.getByRole("button", { name: "Search pages" }).click();
  const query = page.getByRole("combobox", { name: "Find a page" });
  await query.fill("metrics");
  for (const size of [phoneSize, desktopSize, phoneSize]) {
    await page.setViewportSize(size);
    await page.locator((size === phoneSize ? ".phone-bar" : ".workspace-bar") + " .page-search").waitFor();
    assert.equal(await query.inputValue(), "metrics");
    assert.ok(await query.evaluate(el => document.activeElement === el));
  }
  await page.keyboard.press("Escape");
  // On a phone the bottom bar starts at Home.
  await page.goto(origin + "/workbench/#data");
  assert.equal(await page.getByRole("navigation", { name: "Sections" }).getByRole("link").first().innerText(), "Home");
  assert.deepEqual(workcellRequests, []);
  assert.deepEqual(page.errors, []);
  await member.close();
  console.log("Home for a researcher without workcell access passed.");

  // The step-by-step suggestion follows the furthest stage reached.
  // The editor context keeps the gateway's own session: no accounts, so no saved Home layout.
  const editor = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // `area` is one row of the This workspace card; `steps` is the Next step card.
  const area = (page, name) => page.getByRole("region", { name: "This workspace", exact: true }).getByRole("listitem").filter({ hasText: name });
  const steps = (page) => page.getByRole("region", { name: "Next step", exact: true });
  // An account's saved layout: the workspace counts at the large size, Next step, and a widget this release does not know.
  const saved = { sections: [{ id: "a", title: "Mine", widgets: [{ id: "counts", size: "L" }, { id: "next", size: "M" }, { id: "nope", size: "S" }] }] };
  const account = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await account.route("**/api/auth/session", (route) => route.fulfill({ json: { ...researcher, workspaces: [{ id: "vision", name: "Vision", role: "editor" }] } }));
  // Each case: the workspace's counts, the Next step link it should offer, and that link's target.
  const cases = [
    [{}, "Run a scene", /studio=scene#simulation$/],
    [{ runs: 3 }, "Build a dataset", /#data$/],
    [{ scene: 2, checkpoints: [checkpoint("c1", false)] }, "Evaluate a checkpoint", /#benchmarks$/],
    // Training on the newest dataset opens its training form.
    [{ runs: 3, versions: 1 }, "Start a training run", /\?version=v0#training$/],
    // Benchmarks take fine-tuned policies, so state-dynamics models are compared in Metrics instead.
    [{ runs: 3, versions: 1, checkpoints: [checkpoint("d1", false, "dynamics")] }, "Compare in Metrics", /\?view=metrics#training$/],
    [{ runs: 1, versions: 1, checkpoints: [checkpoint("c1", true)] }, "Fine-tune another policy", /\?view=runs&launch=new#training$/],
    [{ runs: 1, versions: 1, checkpoints: [checkpoint("c1", true), checkpoint("c2", false)] }, "Compare checkpoints", /#compare$/],
  ];
  for (const [given, label, href] of cases) {
    page = await open(editor);
    await counts(page, given);
    await page.goto(origin + "/workbench/");
    const button = steps(page).getByRole("link", { name: label });
    await button.waitFor();
    assert.match(await button.getAttribute("href"), href);
    // Benchmark results offers the same evaluation step as Next step.
    const results = page.getByRole("region", { name: "Benchmark results", exact: true });
    if (label === "Compare in Metrics" || label === "Evaluate a checkpoint") {
      assert.match(await results.getByRole("link", { name: label }).getAttribute("href"), href);
    }
    if (label === "Compare in Metrics") {
      // With only a dynamics model there is nothing to benchmark: the Evaluation page's empty state points to
      // Metrics and to Checkpoints instead, and claims no checkpoint count.
      assert.equal(await results.getByRole("link", { name: "Evaluate a checkpoint" }).count(), 0);
      await page.route("**/api/training/vla?view=registry", route => route.fulfill({ json: { runs: [], suites: [] } }));
      await results.getByRole("link", { name: "View all" }).click();
      const empty = page.locator(".ev-page .empty");
      assert.match(await empty.getByRole("link", { name: "Compare in Metrics" }).getAttribute("href"), href);
      assert.match(await empty.getByRole("link", { name: "Test predictions in Checkpoints" }).getAttribute("href"), /#checkpoints$/);
      assert.equal(await page.getByRole("button", { name: "0 checkpoints" }).count(), 0);
    }
    await page.close();
  }
  // The workspace counts say what exists without judging it.
  page = await open(account);
  await counts(page, { scene: 2, checkpoints: [checkpoint("c1", false)], layout: saved });
  await page.goto(origin + "/workbench/");
  await page.getByRole("region", { name: "This workspace", exact: true }).waitFor();
  assert.equal(await page.locator("[data-widget=nope]").count(), 0);
  assert.equal(await page.locator("[data-widget]").count(), 2);
  assert.equal(await page.getByRole("region", { name: "This workspace", exact: true }).getAttribute("data-size"), "L");
  await area(page, "Runs").getByText("2 scene recordings", { exact: true }).waitFor();
  await area(page, "Datasets").getByText("No dataset yet.").waitFor();
  assert.match(await area(page, "Checkpoints").getByRole("link").getAttribute("href"), /#checkpoints$/);
  await page.close();
  // A failed read says so, and no step is guessed.
  page = await open(editor);
  await counts(page, { runs: 3, versions: "fail" });
  await page.goto(origin + "/workbench/");
  const datasets = page.getByRole("region", { name: "Datasets", exact: true });
  await datasets.getByText("Could not be read.").waitFor();
  // Only the Datasets card and the Data stage of Next step say so.
  assert.deepEqual(await page.getByText("Could not be read.", { exact: true })
    .evaluateAll(all => all.map(el => el.closest("[data-widget]")?.dataset.widget)), ["datasets", "next"]);
  await steps(page).getByText("Part of this workspace could not be read, so there is no suggestion.").waitFor();
  assert.equal(await steps(page).getByRole("link").count(), 0);
  assert.deepEqual(page.errors, []);
  await page.close();
  console.log("Home suggestion and workspace counts passed.");

  // Settings → Components names the command that installs a research component.
  page = await open(editor, "/workbench/");
  // Without accounts there is no saved layout to edit.
  await page.getByRole("region", { name: "Next step", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Customize", exact: true }).count(), 0);
  await openAccountItem(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Components" }).click();
  await settings.getByText("--research-components studio,usd,assistant,astra,rsi").waitFor();
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  // World transfer has its own entry and its own page over the scene editor's draft.
  const sidebar = page.getByRole("navigation", { name: "Workspace" });
  assert.equal(await sidebar.getByRole("link", { name: "RSI", exact: true }).count(), 0);
  await sidebar.getByRole("link", { name: "World transfer" }).click();
  await page.getByRole("region", { name: "World transfer" }).waitFor();
  await page.getByRole("heading", { level: 1, name: "World transfer", exact: true }).waitFor();
  assert.equal(await sidebar.getByRole("link", { name: "World transfer" }).getAttribute("aria-current"), "page");
  assert.deepEqual(page.errors, []);
  await editor.close();
  console.log("Components and World transfer passed.");

  // The default Home lists the sections in the order the workspace's state asks for.
  // `headings` reads the section titles of Home in page order.
  const headings = (page) => page.locator(".home-page h2").allInnerTexts();
  page = await open(account);
  await counts(page, {});
  await page.goto(origin + "/workbench/");
  await page.getByRole("region", { name: "Next step", exact: true }).getByRole("link", { name: "Run a scene" }).waitFor();
  assert.deepEqual(await headings(page), ["Get started", "Activity", "Results"]);
  await page.getByRole("button", { name: "Customize", exact: true }).waitFor();
  await page.close();
  page = await open(account);
  await counts(page, { runs: 3 });
  await page.goto(origin + "/workbench/");
  await page.getByRole("region", { name: "Next step", exact: true }).getByRole("link", { name: "Build a dataset" }).waitFor();
  assert.deepEqual(await headings(page), ["Activity", "Results", "Get started"]);
  // On a wide window the sections fill the page: no band of empty page to the right of the grid.
  await page.setViewportSize({ width: 2000, height: 1000 });
  const wide = await page.locator(".home-page").evaluate((el) => {
    const pane = el.parentElement.getBoundingClientRect(), grid = el.querySelector(".home-grid").getBoundingClientRect();
    return { unused: Math.round(pane.right - grid.right), pane: Math.round(pane.width) };
  });
  assert.ok(wide.unused <= 64, JSON.stringify(wide));
  // Navigation, text, controls and available space stay in proportion across desktop steps. `root` is the expected
  // root font size in px at each window size; the sidebar, icon, label and toggle sizes scale with it from 16 px.
  for (const [width, height, root] of [[1024, 768, 15], [1440, 900, 16], [1920, 1080, 17], [2560, 1440, 18], [1440, 900, 16]]) {
    await page.setViewportSize({ width, height });
    const layout = await page.locator(".home-page").evaluate((el) => {
      const side = document.querySelector(".app-sidebar"), link = side.querySelector(".nav-scroll .nav-link");
      return {
        root: parseFloat(getComputedStyle(document.documentElement).fontSize),
        sidebar: side.getBoundingClientRect().width,
        icon: link.querySelector(".icon").getBoundingClientRect().width,
        label: parseFloat(getComputedStyle(link).fontSize),
        toggle: side.querySelector(".sidebar-head button").getBoundingClientRect().width,
        unused: el.parentElement.getBoundingClientRect().right - el.querySelector(".home-grid").getBoundingClientRect().right,
      };
    });
    assert.deepEqual([layout.root, layout.sidebar, layout.icon, layout.label, layout.toggle],
      [16, 232, 18, 14, 28].map(size => size * root / 16), JSON.stringify({ width, ...layout }));
    assert.ok(layout.unused <= 64, JSON.stringify(layout));
  }
  await page.close();
  // On a phone every grid is one column and the page does not scroll sideways.
  page = await open(account);
  await page.setViewportSize({ width: 375, height: 812 });
  await counts(page, { runs: 3, versions: 1, checkpoints: [checkpoint("c1", true)] });
  await page.goto(origin + "/workbench/");
  await page.getByRole("region", { name: "Datasets", exact: true }).waitFor();
  const grids = await page.locator(".home-grid").evaluateAll((all) => all.map((g) => getComputedStyle(g).gridTemplateColumns.split(" ").length));
  assert.ok(grids.length > 0);
  assert.deepEqual(grids.filter((n) => n !== 1), []);
  assert.equal(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(page.errors, []);
  await account.close();
  console.log("Default Home passed.");
} finally {
  await browser.close();
}
