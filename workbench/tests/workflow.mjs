// Run via PYTHONPATH=. python3 workbench/tests/start_fixture.py. Home, the sidebar and empty states.
// The gateway has no Onboard Computer. A stubbed session stands in for a researcher outside the workcell workspace.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const { origin } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ channel: "chrome" });
const now = Date.now() / 1000;
const researcher = {
  required: true, user: "researcher", admin: false, workspace: "vision", workspaces: [{ id: "vision", name: "Vision", role: "viewer" }],
  expires: now + 3600, mfa_enabled: true,
};
const checkpoint = (id, scored, kind = "adapter") => ({ id, label: id, recipe: "r", kind, state: "completed", created_at: now, saved_at: now,
  dataset: null, parent_id: null, base_model: null, digest: "d", bytes: 1, files: [], purge_blocked: null, metrics: {},
  card: { revision: 1, tags: [], starred: false, trashed: false },
  benchmarks: scored ? [{ id: "b", label: "b", suite: "s", kind: "k", saved_at: now, metrics: {}, episodes: 1, samples: 1 }] : [] });

async function open(context, path) {
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(error.message));
  if (path) await page.goto(origin + path);
  return page;
}
const zeroCounts = { all: 0, runs: 0, compute: 0, reviews: 0 };
const notifications = { items: [], counts: zeroCounts, unread: zeroCounts, latest: 0, revision: 0,
  preferences: { kinds: Object.fromEntries(["finished", "failed", "machine", "review"].map((k) => [k, { app: true, browser: false }])),
    quiet_hours: { enabled: false, start: "22:00", end: "07:00" } } };
const compute = { machines: [], jobs: [], can_manage: false, now, hold: { on: false, by: null, at: null }, ca_fingerprint: null,
  clock: { weekday: 0, hour: 12, minute: 0 },
  config: { heartbeat_s: 10, offline_after_s: 60, join_code_ttl_s: 600, kinds: [], accepts: [], scheduled: [],
    night_window: { start_hour: 22, end_hour: 6, weekends: true }, revision: "r", placed: [], history_minutes: 60, job_silence_s: 300,
    max_upload_bytes: 1, max_machines: 8, usage_retention_days: 30 } };
/** Serve the reads Home's widgets share from fixed counts, with a saved layout when given. A value of "fail" answers 500. */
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
  await page.route("**/api/data/versions", reply(versions, { operator, versions: Array.from({ length: versions }, (_, i) => ({ id: "v" + i, created_at: now - i })) }));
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
  assert.equal(await nav.getByRole("link", { name: "Annotation", exact: true }).isVisible(), true);
  // Fine-tuning and the scene editor are equal ways in; the workcell is not offered without access.
  const starts = page.getByRole("region", { name: "Start from", exact: true });
  const next = page.getByRole("region", { name: "Next step", exact: true });
  await starts.getByRole("link", { name: "Foundation models" }).waitFor();
  assert.match(await starts.getByRole("link", { name: "Import from Hugging Face" }).getAttribute("href"), /\?tab=hub&import=dataset#integrations$/);
  await starts.getByRole("link", { name: "Scene editor" }).waitFor();
  assert.equal(await starts.getByRole("link", { name: "Set up a demonstration" }).count(), 0);
  assert.equal(await starts.getByText("Start from the workcell").count(), 0);
  // A viewer is told who can start the suggested step.
  await next.getByRole("link", { name: "Open Simulation" }).waitFor();
  await next.getByText("An editor of this workspace can start this step.", { exact: false }).waitFor();
  // The sidebar marks the current page. Its empty state leads to the prerequisite.
  await page.goto(origin + "/workbench/#annotation");
  const annotation = nav.getByRole("link", { name: "Annotation", exact: true });
  await annotation.waitFor();
  assert.equal(await annotation.getAttribute("aria-current"), "page");
  await page.getByRole("link", { name: "Open Datasets" }).click();
  await page.waitForURL(/#data$/);
  assert.equal(await annotation.getAttribute("aria-current"), null);
  // The collapsed sidebar keeps every page as an icon.
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await annotation.waitFor();
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  // A member's checklist leaves out the installation steps only an administrator can do.
  await page.goto(origin + "/workbench/#start");
  const setup = page.getByRole("list", { name: "Setup checklist" });
  await setup.getByRole("listitem").first().waitFor();
  assert.equal(await setup.getByText("Connect an Onboard Computer", { exact: false }).count(), 0);
  // On a phone the bottom bar starts at Home.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(origin + "/workbench/#data");
  assert.equal(await page.getByRole("navigation", { name: "Sections" }).getByRole("link").first().innerText(), "Home");
  assert.deepEqual(workcellRequests, []);
  assert.deepEqual(page.errors, []);
  await member.close();
  console.log("Home for a researcher without workcell access passed.");

  // The step-by-step suggestion follows the furthest stage reached.
  const editor = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const area = (page, name) => page.getByRole("region", { name: "This workspace", exact: true }).getByRole("listitem").filter({ hasText: name });
  const steps = (page) => page.getByRole("region", { name: "Next step", exact: true });
  // An account's saved layout: the workspace counts at the large size, Next step, and a widget this release does not know.
  const saved = { sections: [{ id: "a", title: "Mine", widgets: [{ id: "counts", size: "L" }, { id: "next", size: "M" }, { id: "nope", size: "S" }] }] };
  const account = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await account.route("**/api/auth/session", (route) => route.fulfill({ json: { ...researcher, workspaces: [{ id: "vision", name: "Vision", role: "editor" }] } }));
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
    const results = page.getByRole("region", { name: "Benchmark results", exact: true });
    if (label === "Compare in Metrics" || label === "Evaluate a checkpoint") {
      assert.match(await results.getByRole("link", { name: label }).getAttribute("href"), href);
    }
    if (label === "Compare in Metrics") {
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
  assert.equal(await page.getByText("Could not be read.", { exact: true }).count(), 1);
  await steps(page).getByText("Part of this workspace could not be read, so there is no suggestion.").waitFor();
  assert.equal(await steps(page).getByRole("link").count(), 0);
  assert.deepEqual(page.errors, []);
  await page.close();
  console.log("Home suggestion and workspace counts passed.");

  // A tool that is not installed opens Components, which names the command that installs it.
  page = await open(editor, "/workbench/");
  const tools = page.getByRole("region", { name: "Closed-loop tools", exact: true });
  // Without accounts there is no saved layout to edit.
  await tools.waitFor();
  assert.equal(await page.getByRole("button", { name: "Customize", exact: true }).count(), 0);
  await tools.getByRole("button", { name: "Not installed · Components" }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  assert.equal(await settings.getByRole("button", { name: "Components" }).getAttribute("aria-pressed"), "true");
  await settings.getByText("--research-components studio,usd,assistant,astra,rsi").waitFor();
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  // World transfer has its own entry, which opens the scene editor with its dialog.
  const sidebar = page.getByRole("navigation", { name: "Workspace" });
  assert.equal(await sidebar.getByRole("link", { name: "RSI", exact: true }).count(), 0);
  await sidebar.getByRole("link", { name: "World transfer" }).click();
  await page.getByRole("dialog", { name: "World transfer" }).waitFor();
  assert.equal(await sidebar.getByRole("link", { name: "World transfer" }).getAttribute("aria-current"), "page");
  assert.deepEqual(page.errors, []);
  await editor.close();
  console.log("Closed-loop tools passed.");

  // The default Home lists the sections in the order the workspace's state asks for.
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
  // A larger window gives its room to the page: type, controls and the sidebar keep their size.
  await page.setViewportSize({ width: 2560, height: 1440 });
  const large = await page.locator(".home-page").evaluate((el) => {
    const pane = el.parentElement.getBoundingClientRect(), grid = el.querySelector(".home-grid").getBoundingClientRect();
    return { root: getComputedStyle(document.documentElement).fontSize, sidebar: Math.round(document.querySelector(".app-sidebar").getBoundingClientRect().width),
      unused: Math.round(pane.right - grid.right) };
  });
  assert.deepEqual([large.root, large.sidebar, large.unused <= 64], ["16px", 232, true], JSON.stringify(large));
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
