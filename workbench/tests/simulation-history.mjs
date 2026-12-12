import { choices, choose, selectedValue } from "./controls.mjs";
// Run via npm run test:simulation. The Python harness supplies an isolated loopback archive.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const { origin, ids } = JSON.parse(process.argv[2]);
const target = ids["isaac-grasp"], other = ids.mujoco, active = ids.preview;
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const link = (name) => page.getByRole("link", { name, exact: true });
  const monitor = page.getByLabel("Selected run", { exact: true });
  const frame = page.getByAltText("Selected run observation");
  const frameUrl = (id) => origin + "/api/runs/" + encodeURIComponent(id) + "/frame";
  const simulation = origin + "/workbench/#simulation", history = origin + "/workbench/#runs";
  const setup = page.getByRole("heading", { name: "Workspace tasks" });
  // The browser can deliver a second fragment before the application subscribes.
  // Trigger it at the first post-render layout write so the timing is deterministic.
  const opening = await browser.newPage();
  await opening.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith("dozo.layout.") && location.hash === "#runs") {
        Storage.prototype.setItem = write;
        location.hash = "simulation";
      }
      return write.call(this, key, value);
    };
  });
  await opening.goto(history);
  await opening.waitForURL(simulation);
  await opening.getByRole("heading", {name:"Workspace tasks"}).waitFor();
  await opening.close();
  await page.goto(origin + "/api/sim/catalog");
  await page.evaluate((id) => {
    localStorage.setItem("phai.sim.run", JSON.stringify(id));
    localStorage.setItem("phai.layout.4", "[]");
    localStorage.setItem("phai.chart.hidden.rtx", '["GPU"]');
    localStorage.setItem("cyphai.chart.hidden.rtx", '["CPU"]');
  }, other);
  const initialReads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    initialReads.push(url.pathname + url.search);
  });
  await page.goto(simulation);
  await setup.waitFor();
  await page.getByRole("link", { name: "DOZO home" }).first().waitFor();
  assert.equal(await page.title(), "DOZO · An Open Platform for Physical AI Research");
  // Run history is its own page; the monitor links to it.
  assert.ok((await page.getByRole("link", { name: "Run history" }).count()) > 0);
  await page.waitForFunction((id) => document.querySelector('[role="combobox"][aria-label="Selected run"]')?.value === id, other);
  assert.deepEqual(await page.evaluate(() => [
    localStorage.getItem("phai.sim.run"), localStorage.getItem("dozo.layout.4"),
    localStorage.getItem("dozo.chart.hidden.rtx"),
  ]), [null, "[]", '["CPU"]']);
  // Simulate an older tab saving its obsolete key after the user removed the preference.
  await page.evaluate(() => {
    localStorage.removeItem("dozo.chart.hidden.rtx");
    localStorage.setItem("cyphai.chart.hidden.rtx", '["CPU"]');
    localStorage.setItem("phai.chart.hidden.rtx", '["GPU"]');
  });
  await page.reload();
  await setup.waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("dozo.chart.hidden.rtx")), null);

  await page.getByAltText("Selected run observation").waitFor();
  assert.ok(initialReads.some(path => path.startsWith("/api/runs/library?view=selector&")));
  assert.ok(!initialReads.includes("/api/runs/library") && !initialReads.some(path => path.endsWith("/trajectory")),
    "Opening the monitor only needs the compact selector and selected run status");

  // A user who had CyPhAI Labs installed has already retired the first namespace.
  const upgraded = await browser.newPage();
  await upgraded.goto(origin + "/api/sim/catalog");
  await upgraded.evaluate(() => {
    localStorage.setItem("cyphai.migrated.settings.1", "1");
    localStorage.setItem("phai.task", '"obsolete"');
    localStorage.setItem("cyphai.layout.4", "[]");
    localStorage.setItem("cyphai.instrument.tab", '"arms"');
    localStorage.setItem("dozo.instrument.tab", '"status"');
  });
  await upgraded.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({response, body:await response.text() + "\nwindow.dozoSite.ui.history_page_size=1;"});
  });
  await upgraded.goto(simulation);
  await upgraded.getByRole("link", { name: "DOZO home" }).first().waitFor();
  assert.deepEqual(await upgraded.evaluate(() => ["task", "layout.4", "instrument.tab"].map(
    (name) => localStorage.getItem("dozo." + name))), [null, "[]", '"status"']);
  const older = upgraded.getByRole("button", {name:"Older runs"});
  await older.waitFor();
  const selectedBeforePaging = await selectedValue(upgraded.getByLabel("Selected run", {exact:true}));
  await older.click();
  await upgraded.getByText(/^Page 2 of /).waitFor();
  assert.equal(await selectedValue(upgraded.getByLabel("Selected run", {exact:true})), selectedBeforePaging);
  await upgraded.getByRole("button", {name:"Newer runs"}).click();
  await upgraded.getByText(/^Page 1 of /).waitFor();
  await upgraded.close();

  // Another job can occupy the GPU without a Simulation run owning it. Show the
  // operator's full reason in the setup panel while the phone toolbar stays usable.
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let gpuReason;
  await phone.route("**/api/launch", (route) => route.fulfill({json:{
    operator: true, run: {}, gpu: {ready:false, message:gpuReason},
  }}));
  for (gpuReason of ["GPU busy · 1 compute processes. A simulation requires a free GPU.", "GPU status unavailable"]) {
    await phone.goto(simulation);
    if (!await phone.locator("details[open] > #launch-title").count()) await phone.locator("#launch-title").click();
    await phone.locator(".page-header [role=status]").getByText("GPU not ready", {exact:true}).waitFor();
    await phone.getByText(gpuReason, {exact:true}).waitFor();
    const widths = await phone.locator("html").evaluate(html => [html.clientWidth, html.scrollWidth]);
    assert.deepEqual(widths, [390, 390], gpuReason);
  }
  await phone.close();

  // A fresh installation may have an idle GPU before an operator configures a model.
  const unconfigured = await browser.newPage();
  await unconfigured.route("**/api/sim/catalog", async route => {
    const response = await route.fetch();
    const menu = await response.json();
    for (const simulator of menu.simulators) for (const task of simulator.tasks) {
      for (const method of task.methods) Object.assign(method, {models:[], default_model:null});
    }
    await route.fulfill({json:menu});
  });
  await unconfigured.route("**/api/launch", route => route.fulfill({
    json:{operator:true, run:{}, gpu:{ready:true, message:"GPU ready"}},
  }));
  await unconfigured.goto(simulation);
  await unconfigured.locator("#launch-title").click();
  await unconfigured.getByText("No vision model configured", {exact:true}).waitFor();
  assert.ok(await unconfigured.getByRole("button", {name:"Start simulation"}).isDisabled());
  await unconfigured.close();

  // Run history: the simulator filter narrows both the runs table and the archive analysis.
  const archiveReads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) archiveReads.push(url.pathname + url.search);
  });
  await page.goto(history);
  await page.getByRole("heading", { name: "Run history", exact: true }).waitFor();
  await link("Open " + target).waitFor();
  assert.ok(archiveReads.some(path => path.startsWith("/api/runs/library?view=history&")));
  assert.ok(!archiveReads.includes("/api/runs/insights") && !archiveReads.includes("/api/data/sources"),
    "Opening the history table must not scan analytics or the dataset version registry.");
  await page.getByRole("button", {name:"Open analysis"}).click();
  const analysis = page.getByRole("region", { name: "Archive analysis" });
  const filter = page.getByLabel("Filter by simulator");
  const all = await selectedValue(filter);
  await filter.focus();
  await filter.press("ArrowDown");
  const menu = page.getByRole("listbox");
  await menu.waitFor();
  assert.ok(await menu.getByRole("option").count() > 1);
  await menu.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.equal(await selectedValue(filter), all);
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Filter by simulator");
  await choose(filter, "isaac");
  await analysis.getByRole("cell", { name: /Yellow cube grasp/ }).first().waitFor();
  await link("Open " + target).waitFor();
  assert.equal(await link("Open " + other).count(), 0);
  await choose(filter, "mujoco");
  await link("Open " + other).waitFor();
  await page.getByRole("table", { name: "Simulation records" }).getByText("Grasp failed", { exact: true }).waitFor();
  assert.equal(await link("Open " + target).count(), 0);
  await choose(filter, "robodojo");
  await link("Open " + ids.cli).waitFor();
  assert.equal(await link("Open " + target).count(), 0);
  await page.getByRole("row").filter({ has: link("Open " + ids.cli) }).getByText("RoboDojo (archive)", {exact:true}).waitFor();
  await choose(filter, all);
  await analysis.getByRole("tab", { name: "Field coverage" }).click();
  await analysis.getByRole("cell", { name: "native_control_steps", exact: true }).waitFor();
  const downloaded = page.waitForEvent("download");
  await analysis.getByRole("button", { name: "Export run data (CSV)" }).click();
  const csvDownload = await downloaded;
  assert.equal(csvDownload.suggestedFilename(), "dozo-run-measurements.csv");
  const csv = await readFile(await csvDownload.path(), "utf8");
  assert.match(csv, /minimum_hold_lift_mm/);
  assert.ok(csv.includes(target) && csv.includes(active));
  await analysis.getByRole("tab", { name: "Task outcomes" }).click();
  const search = page.getByLabel("Search runs");
  await search.fill("unmatched");
  await page.getByText("No runs match these filters", { exact: true }).waitFor();
  await search.fill(target);

  // Opening a run shows its replay page with outcome facts, stage history and run files.
  const trajectoryUrl = origin + "/api/runs/" + target + "/trajectory";
  let timelineReads = 0;
  await page.route(trajectoryUrl, route => {
    timelineReads += 1;
    return timelineReads === 1 ? route.fulfill({status:503, body:"Temporarily unavailable"})
      : route.fulfill({body:[{stage:"approach",t:0},{stage:"hold",t:1},{stage:"hold",t:2}].map(row => JSON.stringify(row)).join("\n")});
  });
  await link("Open " + target).click();
  await page.waitForURL((url) => url.searchParams.get("run") === target && url.hash === "#simulation");
  await frame.waitFor();
  await frame.evaluate((img) => img.decode());
  assert.ok((await frame.getAttribute("src")).includes(target));
  await page.getByRole("heading", { name: "Yellow cube grasp", level: 1 }).waitFor();
  await page.getByText(/^Isaac Sim · /).waitFor();
  await page.getByText("Minimum hold (mm)", { exact: true }).waitFor();
  await page.getByText("100.0%", { exact: true }).waitFor();
  await page.getByText("agentic_policy_base", { exact: true }).waitFor();
  const unavailable = page.getByRole("alert").filter({hasText:"HTTP 503"});
  assert.equal(timelineReads, 0, "Opening a run does not read its trajectory");
  await page.getByText("Stage history", {exact:true}).click();
  await unavailable.waitFor();
  await unavailable.getByRole("button", {name:"Retry stage history"}).click();
  await page.locator(".stage-history").getByText("approach", {exact:true}).waitFor();
  await page.locator(".stage-history").getByText("hold", {exact:true}).waitFor();
  assert.equal(timelineReads, 2);
  await page.unroute(trajectoryUrl);
  assert.equal(await monitor.count(), 0);
  const resultUrl = await link("Result JSON").getAttribute("href");
  const result = await (await page.request.get(new URL(resultUrl, origin).href)).json();
  assert.equal(result.minimum_hold_lift_mm, 62);
  const manifestUrl = await link("Recording manifest").getAttribute("href");
  const receipt = await (await page.request.get(new URL(manifestUrl, origin).href)).json();
  assert.equal(receipt.manifest.id, target);
  assert.equal(receipt.manifest.outcome, result.status);
  assert.match(receipt.manifest.artifacts.trajectory.sha256, /^[a-f0-9]{64}$/);
  const shareable = await link("Run link").getAttribute("href");
  const shared = await browser.newPage();
  await shared.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({response, body:await response.text() + "\nwindow.dozoSite.ui.run_poll_ms=100;window.dozoSite.ui.catalog_poll_ms=5000;"});
  });
  let statusReads = 0, interruptStatus = false;
  const selectedStatus = origin + "/api/runs/" + target + "/status";
  await shared.route(selectedStatus, route => {
    statusReads++;
    return interruptStatus ? route.fulfill({status:503,json:{error:"Temporary interruption"}}) : route.continue();
  });
  await shared.goto(shareable);
  await shared.getByText("Minimum hold (mm)", { exact: true }).waitFor();
  await shared.getByText("Stage history", {exact:true}).click();
  await shared.getByText("This run's trajectory has no stage labels.", {exact:true}).waitFor();
  await shared.waitForTimeout(320);
  assert.equal(statusReads, 1, "A finished run must not poll at live speed");
  interruptStatus = true;
  const delayedStatus = shared.waitForResponse(r => r.url() === selectedStatus && r.status() === 503);
  await shared.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await delayedStatus;
  await shared.getByText("Minimum hold (mm)", {exact:true}).waitFor();
  assert.ok((await shared.getByAltText("Selected run observation").getAttribute("src")).includes(target));
  await shared.goto(shareable.replace(target, "web-isaac-grasp-ffffffffffff"));
  await shared.getByText("This run is unavailable", { exact: true }).waitFor();
  await shared.getByText("Check Run history or Trash.", { exact: true }).waitFor();
  await shared.close();
  await link("Back to Run history").click();
  await page.getByRole("heading", { name: "Run history", exact: true }).waitFor();

  // The monitor keeps the run last opened.
  await page.goto(simulation);
  await page.waitForFunction((id) => document.querySelector('[role="combobox"][aria-label="Selected run"]')?.value === id, target);
  await frame.waitFor();
  await page.locator("#launch-title").click();
  const engine = page.getByLabel("Simulator", { exact: true });
  const task = page.getByLabel("Experimental task", { exact: true });
  await choose(engine, "mujoco");
  assert.equal(await selectedValue(task), "yellow_cube_grasp");
  const method = page.getByLabel("Method", { exact: true });
  const model = page.getByLabel("Model", { exact: true });
  await choose(method, "open-jaw");
  await page.getByLabel("Example template name").fill("Workspace control");
  await page.getByLabel("Template seed").fill("27");
  await page.getByRole("button",{name:"Save example template"}).click();
  await page.getByText("Example template saved.",{exact:true}).waitFor();
  await page.getByLabel("Saved task template").selectOption({label:"Workspace control"});
  await page.getByRole("button",{name:"Open saved example"}).click();
  assert.equal(await page.getByLabel("Template seed").inputValue(),"27");
  await choose(model, "fixture-alternate-vision");
  assert.deepEqual(
    (await choices(task)).map((item) => item.value),
    ["yellow_cube_grasp"],
  );
  assert.deepEqual((await choices(engine)).map(option => option.value).sort(), ["isaac", "mujoco"]);
  await choose(engine, "isaac");
  await choose(task, "d455_reconstruction");
  await choose(method, "visual-target");
  const inspected = page.getByRole("region", { name: "Run monitor" });
  await inspected.getByText("Yellow cube grasp", { exact: true }).waitFor();
  await inspected.getByText(/^Isaac Sim · /).waitFor();
  await page.getByText("Minimum hold (mm)", { exact: true }).waitFor();
  assert.equal(await selectedValue(monitor), target);
  assert.ok((await frame.getAttribute("src")).includes(target));
  await page.getByText("Run files", { exact: true }).click();
  assert.equal(await link("Result JSON").getAttribute("href"), resultUrl);
  await page.reload();
  await frame.waitFor();
  assert.equal(await selectedValue(monitor), target);

  // A running writer owns the lock. Even a direct operator request must be rejected.
  const rejected = await page.request.post(origin + "/api/runs/" + active + "/trash", {
    headers: { Origin: origin, "X-Workcell-Action": "trash" },
  });
  assert.equal(rejected.status(), 409);
  await page.goto(history);
  await search.fill(active);
  await link("Open " + active).waitFor();
  const activeAction = button("Move " + active + " to Trash");
  assert.ok((await activeAction.count()) === 0 || !(await activeAction.isEnabled()));
  await search.fill(target);
  await button("Move " + target + " to Trash").click();
  const dialog = page.getByRole("dialog", { name: "Move run to Trash?" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await link("Open " + target).waitFor();
  assert.equal((await page.request.get(frameUrl(target))).status(), 200);

  // The same history controls must work for the original flat and nested native layouts.
  const runsTab = page.getByRole("button", { name: /^Runs/ }), trashTab = page.getByRole("button", { name: /^Trash/ });
  for (const id of [target, ids.cli]) {
    if (id === ids.cli) {
      const open = link("Open " + id);
      await search.fill("command line");
      await open.waitFor();
      assert.equal(await link("Open " + target).count(), 0);
      await search.fill("cli build_tower");
      const row = page.getByRole("row").filter({ has: open });
      await row.getByText("Engineering smoke test · Model unrecorded · CLI", { exact: true }).waitFor();
      await row.getByText("build_tower", { exact: true }).waitFor();
      await open.click();
      await page.getByRole("heading", { name: "build_tower", level: 1 }).waitFor();
      await page.getByText(/Engineering smoke test · .*\bCLI\b/).waitFor();
      await frame.evaluate((img) => img.decode());
      await page.goto(history);
    }
    const url = frameUrl(id);
    const before = await page.request.get(url);
    assert.equal(before.status(), 200);
    await search.fill(id);
    const action = button("Move " + id + " to Trash");
    await action.click();
    await dialog.getByRole("button", { name: "Move to Trash", exact: true }).click();
    await action.waitFor({ state: "detached" });
    assert.equal((await page.request.get(url)).status(), 404);
    const toast = page.getByRole("status").filter({ hasText: "Moved to Trash" }).last();
    await toast.waitFor();
    if (id === target) {
      // Undo restores straight from the notice.
      await toast.getByRole("button", { name: "Undo" }).click();
      await link("Open " + id).waitFor();
      assert.equal((await page.request.get(url)).status(), 200);
      await action.click();
      await dialog.getByRole("button", { name: "Move to Trash", exact: true }).click();
      await action.waitFor({ state: "detached" });
    }
    // The monitor never keeps a trashed run selected.
    await page.goto(simulation);
    await setup.waitFor();
    await page.waitForFunction((id) => {
      const value = document.querySelector('[role="combobox"][aria-label="Selected run"]')?.value;
      return value && value !== id;
    }, id);
    await page.goto(history);
    await trashTab.click();
    const restore = button("Restore " + id);
    await restore.waitFor();
    await page.reload();
    await trashTab.click();
    await restore.click();
    await restore.waitFor({ state: "detached" });
    await page.getByRole("status").filter({ hasText: "Restored to Runs" }).last().waitFor();
    await runsTab.click();
    await search.fill(id);
    await link("Open " + id).click();
    await frame.waitFor();
    const after = await page.request.get(url);
    assert.equal(after.status(), 200);
    assert.deepEqual(await after.body(), await before.body());
    await page.goto(history);
  }

  // Simulate a ready launcher to check the submitted task/method and error feedback.
  // Active-writer and history checks above exercised the real backend without a GPU.
  let payload, launchAvailable = true;
  await page.route("**/api/launch", async (route) => {
    if (route.request().method() === "POST") {
      payload = route.request().postDataJSON();
      return route.fulfill({ status: 409, json: { error: "Fixture queue occupied" } });
    }
    if (!launchAvailable) return route.fulfill({status:503,json:{error:"Launch service briefly unavailable"}});
    return route.fulfill({
      json: { operator: true, run: {}, gpu: { ready: true, message: "GPU ready" } },
    });
  });
  await page.goto(simulation);
  await page.locator("#launch-title").click();
  await setup.waitFor();
  await choose(engine, "mujoco");
  await choose(task, "yellow_cube_grasp");
  await choose(method, "visual-target");
  await choose(model, "fixture-alternate-vision");
  launchAvailable = false;
  const checkLaunch = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await checkLaunch();
  await page.getByText("Host unavailable", {exact:true}).waitFor();
  assert.ok(await button("Start simulation").isDisabled(), "A stale GPU-ready sample cannot authorize a launch");
  assert.equal(await selectedValue(task), "yellow_cube_grasp", "The selected experiment survives an availability refresh");
  launchAvailable = true;
  await checkLaunch();
  await page.getByText("GPU ready", {exact:true}).first().waitFor();
  await button("Start simulation").click();
  await page.getByText(/Fixture queue occupied/).waitFor();
  await page.getByText("Launch failed", { exact: true }).waitFor();
  assert.deepEqual(payload, { preset: "mujoco", task: "yellow_cube_grasp", method: "visual-target", model: "fixture-alternate-vision" });
  await choose(engine, "isaac");
  await choose(task, "yellow_cube_grasp");
  await choose(method, { label: "Agentic Policy Base" });
  await choose(model, "fixture-alternate-vision");
  const submitted = page.waitForResponse(response => response.url().endsWith("/api/launch") && response.request().method() === "POST");
  await button("Start simulation").click();
  await submitted;
  assert.deepEqual(payload, { preset: "isaac-grasp", task: "yellow_cube_grasp", method: "agentic_policy_base", model: "fixture-alternate-vision" });
  assert.equal(await selectedValue(monitor), ids.cli);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.goto(history);
  await link("Open " + target).waitFor();
  assert.ok(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  // Render the same public diagnostics on the live monitor and direct history link.
  await page.route("**/api/runs/" + target + "/status", async route => {
    const response = await route.fetch();
    await route.fulfill({json:{...await response.json(), diagnostics:[
      {code:"action_rejected",decision_index:0,native_step:0},
      {code:"provider_rate_limited",decision_index:1,native_step:0,attempt:2,retry_scheduled:true,retry_after_s:15},
    ]}});
  });
  await page.goto(simulation);
  await setup.waitFor();
  await choose(monitor,target);
  const diagnostics = page.getByRole("region", {name:"Recent policy diagnostics"});
  await diagnostics.getByText("Provider rate limit (HTTP 429)").waitFor();
  await diagnostics.getByText(/Decision 2 · native step 0 · retry attempt 2 · retry scheduled after 15 s/).waitFor();
  await page.goto(origin + "/workbench/?run=" + target + "#simulation");
  await diagnostics.getByText("Action rejected").waitFor();
  await diagnostics.getByText(/Decision 1 · native step 0/).waitFor();
  assert.deepEqual(errors, []);
  console.log("Passed simulator/task selection, run history filters and analysis, run replay page, active protection, cancellation, trash, undo and restore.");
} finally {
  await browser.close();
}
