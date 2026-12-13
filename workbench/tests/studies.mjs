// The Studies page from an empty installation through an upgrade that retires its recipe. The harness passes the
// gateway origin, the installed study registry path, a registry that adds the coin-flip fixture recipe (`withCoin`),
// the component receipt path and the components to enable in it. Covered: the blank registration form and study JSON
// loading, phase launches with validated parameters, charts and SVG export, pinned files and write guards, parent
// phases, one active run per study, cancellation, failure, queueing, sweeps, run comparison and CSV export, run notes
// with edit conflicts, registering, revising and archiving a workspace study, registry filters and scroll
// restoration, and read-only history once the recipe is gone.
import { choices, choose } from "./controls.mjs";
// Run via PYTHONPATH=. python3 workbench/tests/studies_fixture.py. The harness registers the coin-flip study.
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { openAccountItem } from "./account-menu.mjs";

const { origin, registry, withCoin, receipt, components } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // Locators for the open run, a phase card, a phase's launch form, a run in a given state and the registration form.
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const run = page.getByRole("region", { name: "Study run" });
  const phase = (id) => page.locator(`.study-pipeline [data-phase="${id}"]`);
  const form = (title) => page.getByRole("form", { name: "Run " + title });
  const finished = (state) => page.locator(`[aria-label="Study run"][data-state="${state}"]`);
  const editor = page.getByRole("form", { name: "Register a study" });
  const field = name => editor.getByRole("textbox", { name, exact: true });
  const catalogURL = origin + "/api/studies/catalog";

  // Open a new installation with its actual release registry and no component receipt.
  await page.goto(origin + "/workbench/#studies");
  await page.getByRole("heading", { name: "No study is registered" }).waitFor();
  assert.deepEqual((await (await page.request.get(catalogURL)).json()).studies, []);
  assert.equal(await page.locator(".study-pipeline, .study-launch").count(), 0);
  await button("Register a study").click();
  await editor.waitFor();
  for (const name of ["Study ID", "Title", "Recipe module", "Description", "Phase 1 ID", "Phase 1 title", "Phase 1 description"]) {
    assert.equal(await field(name).inputValue(), "", name + " starts blank");
  }
  assert.equal(await editor.getByRole("group", { name: /^Phase / }).count(), 1);
  assert.equal(await editor.getByRole("group", { name: /^Parameter / }).count(), 0);
  assert.ok(await button("Save revision 1", editor).isDisabled());
  // A local file offers choices only. Even one definition needs a deliberate selection.
  const local = {
    id: "local-pilot", title: "Local pilot", description: "A local study.", module: "example.pilot", needs_gpu: false,
    phases: [{ id: "pilot", title: "Pilot", description: "Run a pilot.", requires: [] }], parameters: [],
  };
  const variant = {
    ...local, id: "local-compare", title: "Local comparison", needs_gpu: true, gpu_memory_gb: 4,
    phases: [...local.phases, { id: "compare", title: "Compare", description: "Compare results.", requires: ["pilot"] }],
    parameters: [{ name: "method", type: "choice", choices: ["first", "second"], default: "second", doc: "Which method?", phases: ["compare"] }],
  };
  // Choose a study JSON file (text or an object to serialize) through the editor's file chooser.
  const load = button("Load study JSON", editor);
  const picker = editor.getByRole("combobox", { name: "Study from file" });
  const useDraft = button("Use draft", editor);
  async function loadFile(value) {
    const opened = page.waitForEvent("filechooser");
    await load.click();
    await (await opened).setFiles({ name: "studies.json", mimeType: "application/json",
      buffer: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) });
  }
  // Loading files never writes: every POST under /api/studies is recorded and must stay empty.
  const writes = [];
  const trackWrite = req => {
    if (req.method() === "POST" && req.url().includes("/api/studies")) writes.push(req.url());
  };
  page.on("request", trackWrite);
  // Unparseable JSON, a managed study, a choice containing a comma and an RSI parameter without the RSI component are
  // all refused before anything is saved.
  await loadFile("{");
  await editor.getByText(/Cannot load this study JSON/).waitFor();
  await loadFile({ ...local, managed_by: "rsi" });
  await editor.getByText(/no workspace studies/).waitFor();
  await loadFile({ ...variant, parameters: [{ ...variant.parameters[0], choices: ["first, second", "second"] }] });
  await editor.getByText(/Cannot load this study JSON/).waitFor();
  await loadFile({...local, parameters: [{name: "revision", type: "rsi_revision", default: "", doc: "Input revision."}]});
  await choose(picker, local.id);
  await useDraft.click();
  await editor.getByText(/This study requires the RSI component/).waitFor();
  assert.ok(await button("Save revision 1", editor).isDisabled());
  await button("Cancel", editor).click();
  await decideDraft(page, "Discard the study you are editing?", "Discard changes");
  // A file with several studies lists only the workspace ones, needs an explicit pick, and fills every field; once the
  // form is edited, loading another file is no longer offered.
  await button("Register a study").click();
  await loadFile({ studies: [local, { ...local, id: "managed", managed_by: "rsi" }, variant] });
  assert.deepEqual((await choices(picker)).map(o => o.value), ["", local.id, variant.id]);
  assert.ok(await useDraft.isDisabled());
  await choose(picker, variant.id);
  assert.equal(await field("Study ID").inputValue(), "");
  await useDraft.click();
  assert.equal(await field("Study ID").inputValue(), variant.id);
  assert.equal(await field("GPU memory needed").inputValue(), "4");
  assert.equal(await field("Phase 2 requires").inputValue(), "pilot");
  assert.equal(await field("Parameter 1 choices").inputValue(), "first, second");
  assert.equal(await field("Parameter 1 phases").inputValue(), "compare");
  await field("Title").fill("Edited locally");
  assert.equal(await load.count(), 0);
  assert.deepEqual(writes, []);
  page.off("request", trackWrite);
  await button("Cancel", editor).click();
  await decideDraft(page, "Discard the study you are editing?", "Discard changes");
  await page.getByText("No study is currently registered.").waitFor();

  // Add a launchable release recipe after the managed RSI entry. Only touch the disposable installation.
  await page.goto("about:blank");
  const originalRegistry = await readFile(registry);
  await rename(withCoin, registry);
  await writeFile(receipt, JSON.stringify({ schema_version: 1, enabled: components }));

  await page.goto(origin + "/workbench/#studies");
  await page.getByRole("heading", { name: "Studies", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Two-arm coin flip" }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Workspace" })
    .getByRole("link", { name: "Studies", exact: true }).getAttribute("aria-current"), "page");
  const emptyRuns = page.getByText("No run of this study has been started in this workspace.");
  await emptyRuns.waitFor();
  await page.setViewportSize({width: 360, height: 800});
  assert.ok(await emptyRuns.evaluate(el => {
    const card = el.closest(".card");
    return el.scrollWidth <= el.clientWidth && card.scrollWidth <= card.clientWidth && card.getBoundingClientRect().right <= innerWidth;
  }), "the empty run list fits on a phone");
  await page.setViewportSize({width: 1440, height: 1000});
  assert.equal(await phase("pilot").getByText("Not run").count(), 1);
  // A phase stays locked until its required phase has a completed run in this workspace.
  assert.ok(await button("Run phase", phase("confirm")).isDisabled());

  // The pilot form validates its parameter (range, then whole number) and a started run gets a study-run ID in the URL.
  await button("Run phase", phase("pilot")).click();
  const pilot = form("Pilot");
  const flips = pilot.getByRole("textbox", { name: /^flips/ });
  assert.equal(await flips.inputValue(), "40");
  await flips.fill("0");
  await pilot.getByText("Enter a value from 1 to 100000 flips.").waitFor();
  assert.ok(await button("Start run", pilot).isDisabled());
  await flips.fill("2.5");
  await pilot.getByText("Enter a whole number.").waitFor();
  await flips.fill("30");
  await button("Start run", pilot).click();
  await finished("completed").waitFor();
  const first = await run.getAttribute("data-run");
  assert.match(first, /^study-run-[0-9a-f]{32}$/);
  assert.equal(new URL(page.url()).searchParams.get("run"), first);
  await run.getByText(/The biased coin landed heads \d+ of 30 times\./).waitFor();
  // Summary metrics report the interval and sample size of the head-rate difference.
  const summary = run.getByRole("group", { name: "Summary metrics" });
  const difference = summary.getByRole("article", { name: "Head-rate difference" });
  await difference.waitFor();
  assert.match(await difference.innerText(), /-?\d[\s\S]* to -?\d[\s\S]*n = 30/);
  await run.getByText("Headline").waitFor();
  const chart = run.getByRole("img", { name: "Running head rate: Head rate by Flips" });
  // Reading a point does not move the chart on a desktop, nor change the card's height on a phone.
  await chart.locator("svg").waitFor();
  await chart.scrollIntoViewIfNeeded();
  const top = (await chart.boundingBox()).y;
  await chart.locator("svg").hover();
  await run.locator(".tc-x").filter({ hasText: /^flips / }).waitFor();
  assert.equal((await chart.boundingBox()).y, top, "inspecting a point must not shift the chart");
  await page.mouse.move(0, 0);
  await page.setViewportSize({ width: 390, height: 844 });
  await chart.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const card = run.locator(".tc-card").filter({ has: page.getByRole("img", { name: /Running head rate/ }) });
  const mobileHeight = (await card.boundingBox()).height;
  await chart.locator("svg").hover();
  await run.locator(".tc-x").filter({ hasText: /^flips / }).waitFor();
  assert.equal((await card.boundingBox()).height, mobileHeight, "mobile chart stays still while reading");
  await page.setViewportSize({ width: 1440, height: 1000 });
  // A hidden series is left out of the SVG export, which must parse as a standalone image; hiding every series
  // disables the export.
  await button("fair", run).click();
  assert.equal(await button("fair", run).getAttribute("aria-pressed"), "false");
  const [svgDownload] = await Promise.all([
    page.waitForEvent("download"),
    run.getByRole("button", { name: /Download SVG of Running head rate/ }).click(),
  ]);
  const svg = await readFile(await svgDownload.path(), "utf8");
  assert.equal(await page.evaluate(source => {
    const file = new DOMParser().parseFromString(source, "image/svg+xml");
    return !file.querySelector("parsererror") && !!file.querySelector("svg svg path");
  }, svg), true, "an exported chart must be a standalone, parseable vector image");
  assert.match(svg, /<path /);
  assert.match(svg, /Running head rate: Head rate by Flips/);
  assert.match(svg, />biased<\/text>/);
  assert.doesNotMatch(svg, />fair<\/text>|parsererror|NaN/);
  await button("biased", run).click();
  await run.getByText(/All curves are hidden/).waitFor();
  assert.ok(await run.getByRole("button", { name: /Download SVG of Running head rate/ }).isDisabled());
  await button("fair", run).click();
  await button("biased", run).click();
  await chart.locator("svg").waitFor();
  // An OS appearance change recolors the same mounted chart.
  const instance = await chart.getAttribute("_echarts_instance_");
  await page.emulateMedia({colorScheme:"light"});
  const nextStroke = await chart.evaluate(el => getComputedStyle(el).getPropertyValue("--series-1").trim());
  await chart.locator('svg path[stroke="' + nextStroke + '"]').first().waitFor();
  assert.equal(await chart.getAttribute("_echarts_instance_"), instance, "OS appearance changes keep the same chart mounted");
  await page.emulateMedia({colorScheme:"dark"});
  // The run record shows its sections, its description and the seed both as requested and as pinned.
  await run.getByRole("heading", { name: "Heads by arm" }).waitFor();
  await run.getByText("A fixture. It measures nothing about a robot.").waitFor();
  assert.equal(await run.locator(".study-facts dt", { hasText: /^seed$/ }).count(), 2);
  // A pinned file downloads with the digest shown in the run record.
  const detail = await (await page.request.get(origin + "/api/studies/runs/" + first)).json();
  const file = await page.request.get(origin + await run.getByRole("link", { name: "flips.json" }).getAttribute("href"));
  assert.equal(file.status(), 200);
  assert.equal(createHash("sha256").update(await file.body()).digest("hex"), detail.artifact_sha256["flips.json"]);
  assert.equal((await page.request.get(origin + "/api/studies/runs/" + first + "/files/job.json")).status(), 404);
  // A write without the action header or the catalog revision is refused.
  assert.equal((await page.request.post(origin + "/api/studies/runs", {
    headers: { Origin: origin, "Content-Type": "application/json" },
    data: { study_id: "coin-flip", phase: "pilot" } })).status(), 403);
  assert.equal((await page.request.post(origin + "/api/studies/runs", {
    headers: { Origin: origin, "Content-Type": "application/json", "X-Workcell-Action": "study" },
    data: { study_id: "coin-flip", phase: "pilot" } })).status(), 428);

  // Two disjoint reported intervals with a gap and negative lower bounds.
  const reportURL = origin + "/api/studies/runs/" + first;
  const withIntervals = structuredClone(detail);
  withIntervals.report.series[0].lines[0].points = [
    [1, 0, -1, 1], [2, 1, 0, 2], [3, 0], [4, -1, -2, 0], [5, 0, -1, 1],
  ];
  await page.route(reportURL, route => route.fulfill({ json: withIntervals }));
  await page.reload();
  await run.getByText(/Shading shows the intervals/).waitFor();
  await chart.locator("svg").waitFor();
  assert.equal(await chart.locator('svg path[fill-opacity="0.16"]').count(), 2);
  await page.unroute(reportURL);

  // The saved record reopens from its link after a reload and after leaving the page.
  await page.reload();
  await finished("completed").waitFor();
  assert.equal(await run.getAttribute("data-run"), first);
  await run.getByText(/The biased coin landed heads \d+ of 30 times\./).waitFor();
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Run history", exact: true }).click();
  await page.getByRole("heading", { name: "Run history", exact: true }).waitFor();
  await page.goBack();
  await finished("completed").waitFor();
  assert.equal(await run.getAttribute("data-run"), first);

  // The next phase builds on the open pilot and records it as its parent.
  await button("Run phase", phase("confirm")).click();
  const confirm = form("Confirmation");
  const parent = confirm.getByRole("radiogroup", { name: "Pilot run to build on" });
  assert.ok((await parent.innerText()).includes(first.slice(-8)));
  assert.equal(await parent.getByRole("radio", { checked: true }).getAttribute("value"), first);
  assert.equal(await confirm.getByRole("textbox", { name: /^bias/ }).count(), 0);
  // Editing the open pilot after submission must prevent a late launch from replacing the draft.
  const launchURL = origin + "/api/studies/runs";
  let releaseLaunch;
  const heldLaunch = new Promise(resolve => { releaseLaunch = resolve; });
  await page.route(launchURL, async route => {
    if (route.request().method() === "POST") await heldLaunch;
    await route.continue();
  });
  const launched = page.waitForResponse(r => r.url() === launchURL && r.request().method() === "POST");
  const pilotNotes = run.getByRole("region", { name: "Notes" });
  const pilotDraft = pilotNotes.getByRole("textbox", { name: "Note" });
  await button("Start run", confirm).click();
  try {
    await button("Submitting…", confirm).waitFor();
    await button("Edit", pilotNotes).click();
    await pilotDraft.fill("Keep this pilot note");
  } finally { releaseLaunch(); }
  const { id: second } = await (await launched).json();
  await page.unroute(launchURL);
  await confirm.waitFor({ state: "detached" });
  assert.equal(await run.getAttribute("data-run"), first);
  assert.equal(await pilotDraft.inputValue(), "Keep this pilot note");
  await button("Cancel", pilotNotes).click();
  await page.locator(`tr[data-run="${second}"]`).getByRole("button").click();
  await page.locator(`[aria-label="Study run"][data-state="completed"][data-run="${second}"]`).waitFor();
  await run.getByRole("heading", { name: "Parent runs" }).waitFor();
  await button("Pilot · " + first.slice(-8), run).click();
  await page.locator(`[aria-label="Study run"][data-run="${first}"]`).waitFor();
  assert.equal(await page.getByRole("table", { name: "Study runs" }).locator("tbody tr").count(), 2);
  assert.equal(await page.locator(`tr[data-run="${first}"]`).getAttribute("aria-selected"), "true");

  // An unsent draft asks before it is discarded.
  await button("Run phase", phase("pilot")).click();
  await form("Pilot").getByRole("textbox", { name: /^seed/ }).fill("99");
  // Studies writes a canonical query without remounting. Closing Settings must keep that editor.
  const settingsOverlay = page.getByRole("dialog", { name: "Settings", exact: true });
  await openAccountItem(page, "Settings");
  await button("Close", settingsOverlay).last().click();
  await settingsOverlay.waitFor({ state: "hidden" });
  await page.waitForFunction(() => !history.state?.dozoSettings);
  assert.equal(await form("Pilot").getByRole("textbox", { name: /^seed/ }).inputValue(), "99");
  await button("Close", form("Pilot")).click();
  await decideDraft(page, "Discard the parameters you entered for this run?", "Escape");
  assert.equal(await form("Pilot").getByRole("textbox", { name: /^seed/ }).inputValue(), "99");
  // One run per study is active at a time, and an active run can be cancelled.
  await choose(form("Pilot").getByRole("combobox", { name: "behavior" }), "slow");
  await button("Start run", form("Pilot")).click();
  await finished("running").waitFor();
  const slow = await run.getAttribute("data-run");
  assert.ok(![first, second].includes(slow));
  await run.getByRole("status", { name: "Waiting" }).waitFor();
  // Another run of the study can only be queued behind the active one.
  await button("Run phase", phase("pilot")).click();
  assert.ok(await button("Start run", form("Pilot")).isDisabled());
  await form("Pilot").getByText("Queue this run").waitFor();
  await button("Close", form("Pilot")).click();
  assert.equal((await page.request.post(origin + "/api/studies/runs", {
    headers: { Origin: origin, "Content-Type": "application/json", "X-Workcell-Action": "study",
               "X-Dozo-Study-Config": (await (await page.request.get(origin + "/api/studies/catalog")).json()).revision },
    data: { study_id: "coin-flip", phase: "pilot" } })).status(), 409);
  await button("Cancel run", run).click();
  await finished("cancelled").waitFor();
  await run.getByText("Cancelled by an operator.").first().waitFor();
  await run.getByText("Files are pinned when a run completes.").waitFor();

  // A failed recipe keeps its exit status and log.
  await button("Run phase", phase("pilot")).click();
  await choose(form("Pilot").getByRole("combobox", { name: "behavior" }), "exit_nonzero");
  await button("Start run", form("Pilot")).click();
  await finished("failed").waitFor();
  await run.getByText(/The recipe exited with an error\..*Exit status 3\./).waitFor();
  await run.getByText("Log", { exact: true }).click();
  await run.getByText(/the recipe failed on purpose/).waitFor();
  // The earlier completed record is unchanged by the later failures.
  await page.locator(`tr[data-run="${first}"]`).getByRole("button").click();
  await page.locator(`[aria-label="Study run"][data-run="${first}"][data-state="completed"]`).waitFor();
  await run.getByText(/The biased coin landed heads \d+ of 30 times\./).waitFor();

  // A queued run starts by itself when the active run of the study ends.
  await button("Run phase", phase("pilot")).click();
  await choose(form("Pilot").getByRole("combobox", { name: "behavior" }), "slow");
  await button("Start run", form("Pilot")).click();
  await finished("running").waitFor();
  const blocker = await run.getAttribute("data-run");
  await button("Run phase", phase("pilot")).click();
  await form("Pilot").getByRole("textbox", { name: /^flips/ }).fill("7");
  await form("Pilot").getByText("Queue this run").click();
  await button("Queue run", form("Pilot")).click();
  await page.locator('[aria-label="Study run"][data-state="waiting"]').waitFor();
  const queued = await run.getAttribute("data-run");
  await page.locator(`tr[data-run="${blocker}"]`).getByRole("button").click();
  await button("Cancel run", run).click();
  await page.locator(`tr[data-run="${queued}"]`).getByRole("button").click();
  await page.locator(`[aria-label="Study run"][data-run="${queued}"][data-state="completed"]`).waitFor({ timeout: 60000 });

  // A sweep starts one run per combination, at most two at a time, and reports its progress.
  await button("Run phase", phase("pilot")).click();
  await form("Pilot").getByRole("button", { name: "Sweep", exact: true }).click();
  await form("Pilot").getByRole("textbox", { name: /^seed/ }).fill("1, 2, 3");
  await form("Pilot").getByRole("textbox", { name: /^flips/ }).fill("5");
  await form("Pilot").getByRole("textbox", { name: "Runs at once" }).fill("2");
  await button("Start 3 runs", form("Pilot")).click();
  const sweep = page.locator(".study-sweep").first();
  await sweep.waitFor();
  assert.equal(await sweep.getByRole("table", { name: "Sweep runs" }).locator("tbody tr").count(), 3);
  await page.locator('.study-sweep[data-state="completed"]').waitFor({ timeout: 90000 });
  const sweepRuns = await sweep.locator("tbody tr").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-run")));

  // Two runs of the sweep compare side by side, and one can be run again with its parameters.
  for (const id of sweepRuns.slice(0, 2)) await page.locator(`tr[data-run="${id}"]`).getByRole("checkbox").check();
  await button("Compare 2").click();
  const compare = page.getByRole("region", { name: "Run comparison" });
  await compare.getByRole("table", { name: "Across the runs" }).waitFor();
  assert.ok(await compare.locator('tr[data-differs]').filter({ hasText: "seed" }).count() >= 1);
  await compare.getByRole("button", { name: "Run again" }).first().click();
  assert.equal(await form("Pilot").getByRole("textbox", { name: /^seed/ }).inputValue(), "1");
  await button("Close", form("Pilot")).click();
  await button("Close", compare).click();

  // Replay nested conditions and colliding labels only in the browser. Object key order is immaterial.
  const comparisonRoute = url => sweepRuns.slice(0, 2).some(id => url.pathname === "/api/studies/runs/" + id);
  const replay = await Promise.all(sweepRuns.slice(0, 2).map(async id =>
    (await page.request.get(origin + "/api/studies/runs/" + id)).json()));
  for (const [i, record] of replay.entries()) {
    record.report.pins.conditions = i ? { axes: [1, 2], calibration: true } : { calibration: true, axes: [1, 2] };
    record.report.pins.calibrated = true;
    const series = record.report.series[0];
    series.lines = ["A", "A", "A (2)"].map(name => ({ ...series.lines[0], name }));
  }
  await page.route(comparisonRoute, route => route.fulfill({
    json: replay.find(r => route.request().url().endsWith("/" + r.id)),
  }));
  await button("Compare 2").click();
  await compare.getByRole("table", { name: "Across the runs" }).waitFor();
  const labels = await compare.locator(".tc-name").allTextContents();
  assert.ok(labels.length >= 6 && new Set(labels).size === labels.length);
  await button("Close", compare).click();
  replay[1].report.pins.calibrated = false;
  await button("Compare 2").click();
  await compare.getByText(/Runs differ in calibrated\./).waitFor();
  assert.equal(await compare.getByRole("table", { name: "Across the runs" }).count(), 0);
  await button("Close", compare).click();
  await page.unroute(comparisonRoute);

  // An editor's note and tags stay with the run; its pinned files download as one verified archive.
  await page.locator(`tr[data-run="${sweepRuns[0]}"]`).getByRole("button").first().click();
  const notes = run.getByRole("region", { name: "Notes" });
  // Editing waits for a current catalog read; under load the poll can lag behind for a moment.
  await button("Edit", notes).click({ timeout: 60000 });
  await notes.getByRole("textbox", { name: "Note" }).fill("First sweep run.");
  await notes.getByRole("textbox", { name: "Tags" }).fill("baseline");
  for (const target of [page.locator('tr[data-run="' + sweepRuns[1] + '"]').getByRole("button").first(),
    button("Compare 2"), page.getByRole("group", {name:"Studies view"}).getByRole("button", {name:"Registry"})]) {
    await target.click();
    await decideDraft(page, "Discard your unsaved run note and tags?");
    assert.equal(await notes.getByRole("textbox", { name: "Note" }).inputValue(), "First sweep run.");
  }
  // A late read still has revision 0. The reply to Save must be visible and editable immediately.
  const runURL = origin + "/api/studies/runs/" + sweepRuns[0];
  const beforeSave = await (await page.request.get(runURL)).json();
  await page.route(runURL, route => route.fulfill({ json: beforeSave }));
  await button("Save note", notes).click();
  await notes.getByText("First sweep run.").waitFor();
  await button("Edit", notes).click();
  assert.equal(await notes.getByRole("textbox", { name: "Note" }).inputValue(), "First sweep run.");
  await button("Cancel", notes).click();
  await page.unroute(runURL);
  await page.locator(`tr[data-run="${sweepRuns[0]}"]`).getByText("baseline").waitFor();
  assert.equal((await page.request.get(origin + `/api/studies/runs/${sweepRuns[0]}/archive.zip`)).status(), 200);

  // A note saved by another editor in the meantime is a conflict: the local draft stays until the editor cancels.
  await button("Edit", notes).click();
  const draft = notes.getByRole("textbox", { name: "Note" });
  await draft.fill("Local changes");
  const peer = await page.request.post(origin + "/api/studies/runs/" + sweepRuns[0] + "/notes", {
    headers: { Origin: origin, "X-Workcell-Action": "study",
      "X-Dozo-Study-Config": (await (await page.request.get(origin + "/api/studies/catalog")).json()).revision },
    data: {note: "Peer edit", tags: [], base_revision: 1},
  });
  assert.equal(peer.status(), 200);
  await button("Save note", notes).click();
  await notes.getByText(/Another editor saved/).waitFor();
  assert.equal(await draft.inputValue(), "Local changes");
  await button("Cancel", notes).click();
  await notes.getByText("Peer edit").waitFor();

  // At a fixed seed, changing the bias changes the experiment. Preserve the three individual reports.
  await button("Clear").click();
  await button("Run phase", phase("pilot")).click();
  await button("Sweep", pilot).click();
  await pilot.getByText(/Separate values with commas/).waitFor();
  assert.ok(await button("Start sweep", pilot).isDisabled());
  await pilot.getByRole("textbox", { name: /^bias/ }).fill("0.2, 0.5, 0.8");
  await pilot.getByRole("textbox", { name: /^seed/ }).fill("7");
  await button("Start 3 runs", pilot).click();
  await page.locator('.study-sweep[data-state="completed"]').nth(1).waitFor({timeout: 90000});
  const biasRuns = await sweep.locator("tbody tr").evaluateAll(rows => rows.map(r => r.dataset.run));
  const studyRows = page.getByRole("table", {name:"Study runs"});
  for (const id of biasRuns) await studyRows.locator('tr[data-run="' + id + '"]').getByRole("checkbox").check();
  await button("Compare 3").click();
  await compare.getByText(/Runs differ in bias\./).waitFor();
  assert.equal(await compare.getByRole("table", {name: "Across the runs"}).count(), 0);
  assert.equal(await compare.locator("tr[data-differs]").count(), 1);
  // On a laptop screen panels open in view after a reload. With no single pilot open, the confirmation asks for a
  // parent; with one open, it is preselected and selecting another row does not change it.
  await page.setViewportSize({width: 1366, height: 768});
  await page.reload();
  await compare.getByText(/Runs differ in bias\./).waitFor();
  const headingInView = async locator => {
    const top = (await locator.boundingBox()).y;
    assert.ok(top >= 0 && top < 400, "Opened panel starts in the viewport, got " + top);
  };
  await headingInView(compare);
  await button("Run phase", phase("confirm")).click();
  await confirm.getByText("Choose the run to build on.").waitFor();
  assert.equal(await parent.getByRole("radio", { checked: true }).count(), 0);
  assert.ok(await button("Start run", confirm).isDisabled());
  await button("Close", confirm).click();
  await button(biasRuns[0].slice(-8), compare).click();
  await page.locator('[aria-label="Study run"][data-run="' + biasRuns[0] + '"]').waitFor();
  await page.reload();
  await page.locator('[aria-label="Study run"][data-run="' + biasRuns[0] + '"]').waitFor();
  await headingInView(run);
  await button("Run phase", phase("confirm")).click();
  await headingInView(confirm);
  assert.equal(await parent.getByRole("radio", {checked:true}).getAttribute("value"), biasRuns[0]);
  assert.match(await parent.innerText(), /bias=0\.2/);
  await studyRows.locator('tr[data-run="' + biasRuns[2] + '"]').getByRole("button").first().click();
  assert.equal(await parent.getByRole("radio", {checked:true}).getAttribute("value"), biasRuns[0]);
  await button("Close", confirm).click();

  // Repeating an old confirmation must not substitute the newest pilot for the original parent.
  for (const id of [second, biasRuns[2]]) await studyRows.locator('tr[data-run="' + id + '"]').getByRole("checkbox").check();
  await button("Compare 2").click();
  await compare.getByText("Pilot · " + first.slice(-8), { exact: true }).waitFor();
  await compare.getByText("Pinned · 0.7", {exact:true}).waitFor();
  const [download] = await Promise.all([page.waitForEvent("download"), button("Export CSV", compare).click()]);
  const [header, childRow, pilotRow] = (await readFile(await download.path(), "utf8")).split("\n");
  assert.ok(header.startsWith("run,phase,state,Parent pilot,"));
  assert.ok(childRow.startsWith(second + ",confirm,completed," + first + ","));
  assert.ok(pilotRow.startsWith(biasRuns[2] + ",pilot,completed,,"));
  assert.ok(header.includes(",Pinned bias,"));
  // Run again keeps the original parent, while Run Confirmation from a pilot builds on that pilot.
  await button("Run again", compare).first().click();
  assert.equal(await parent.getByRole("radio", { checked: true }).getAttribute("value"), first);
  await button("Close", confirm).click();
  await button("Run Confirmation", compare).click();
  assert.equal(await parent.getByRole("radio", { checked: true }).getAttribute("value"), biasRuns[2]);
  await button("Close", confirm).click();

  // The original and inherited bias have the same value even though their sources differ.
  await button("Clear").click();
  for (const id of [first, second]) await studyRows.locator('tr[data-run="' + id + '"]').getByRole("checkbox").check();
  await button("Compare 2").click();
  await compare.getByText("Pinned · 0.7", {exact:true}).waitFor();
  const biasRow = compare.getByRole("row").filter({has: page.getByRole("rowheader", {name: "bias", exact: true})});
  assert.equal(await biasRow.getAttribute("data-differs"), null);
  const differences = await compare.getByText(/Runs differ in/).innerText();
  assert.doesNotMatch(differences, /bias/);
  // Check both independent conditions even if a concurrent backend edit also changed the pinned code.
  const confirmation = await (await page.request.get(origin + "/api/studies/runs/" + second)).json();
  const codeChanged = detail.code_revision?.revision !== confirmation.code_revision?.revision;
  assert.ok(differences.includes(codeChanged ? "phase, code revision, parent runs" : "phase, parent runs"));
  await button("Close", compare).click();

  // An editor registers a workspace study, revises it, and archives it; runs keep the revision they used.
  await page.getByRole("group", { name: "Studies view" }).getByRole("button", { name: "Registry" }).click();
  await button("Register a study").click();
  assert.ok(await editor.getByRole("textbox", { name: "Phase 1 requires" }).isDisabled());
  assert.ok(await editor.getByRole("textbox", { name: "Recipe module" }).evaluate(el => el.required));
  await loadFile(local);
  assert.ok(await useDraft.isDisabled());
  await choose(picker, local.id);
  await useDraft.click();
  assert.equal(await field("Study ID").inputValue(), local.id);
  assert.equal(await field("Phase 1 ID").inputValue(), "pilot");
  await field("Phase 1 title").fill("Pilot");
  await field("Phase 1 description").fill("Flip both coins.");
  // New parameter fields start blank.
  await button("Add parameter", editor).click();
  for (const [name, value] of Object.entries({
    name: "seed", default: "31", minimum: "0", maximum: "1000000", description: "Seed for both coins.",
  })) {
    const input = field("Parameter 1 " + name);
    assert.equal(await input.inputValue(), "");
    await input.fill(value);
  }
  // At laptop and phone widths, the parameter limit stays readable, every control fits the editor and the release
  // study's Open button needs no horizontal scrolling.
  const maximum = editor.getByRole("textbox", { name: "Parameter 1 maximum" });
  const release = page.locator("tr[data-study]").filter({hasText: "Two-arm coin flip"}).first();
  for (const size of [{ width: 1366, height: 768 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await maximum.waitFor();
    assert.equal(await maximum.inputValue(), "1000000");
    assert.ok(await maximum.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "The seed limit is fully readable");
    assert.ok(await editor.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      return [...el.querySelectorAll("input, textarea, button")].every(control => {
        const rect = control.getBoundingClientRect();
        return rect.left >= bounds.left && rect.right <= bounds.right;
      });
    }), "All phase and parameter controls fit the editor at " + size.width);
    assert.ok(await button("Open Two-arm coin flip", release).evaluate(el => {
      const box = el.getBoundingClientRect();
      const panel = el.closest(".table-scroll").getBoundingClientRect();
      return box.left >= panel.left && box.right <= panel.right && box.right <= innerWidth;
    }), "Open is visible without horizontal scrolling at " + size.width);
    assert.ok(await release.getByText("—", { exact: true }).isHidden());
  }
  // Switching the parameter type disables fields the type does not use, and Tab order follows the visible fields.
  const type = editor.getByRole("combobox", { name: "Parameter 1 type" });
  await choose(type, "rsi_revision");
  assert.ok(await field("Parameter 1 default").isDisabled());
  assert.equal(await field("Parameter 1 default").inputValue(), "");
  assert.ok(await field("Parameter 1 unit").isDisabled());
  await choose(type, "choice");
  await editor.getByRole("textbox", { name: "Parameter 1 choices" }).fill("one, two");
  await choose(type, "int");
  await field("Parameter 1 default").fill("31");
  assert.equal(await maximum.inputValue(), "1000000");
  await page.getByRole("listbox").waitFor({ state: "hidden" });
  await maximum.click();
  await page.keyboard.press("Tab");
  assert.ok(await editor.getByRole("textbox", { name: "Parameter 1 unit" }).evaluate(el => el === document.activeElement));
  await page.setViewportSize({ width: 1366, height: 768 });
  // Phase dependencies and parameter phase lists must name existing earlier phases, each once.
  await editor.getByRole("textbox", { name: "Study ID", exact: true }).fill("coin-lab");
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Lab coin flip");
  await editor.getByRole("textbox", { name: "Recipe module", exact: true }).fill("fixture_study_coin_flip");
  await editor.getByRole("textbox", { name: "Description", exact: true }).fill("The fixture recipe, registered by this workspace.");
  await button("Add phase", editor).click();
  const needs = editor.getByRole("textbox", {name: "Phase 2 requires"});
  await needs.fill("future");
  await editor.getByText(/Not an earlier phase ID/).waitFor();
  assert.ok(await button("Save revision 1", editor).isDisabled());
  await needs.fill("pilot, pilot");
  await editor.getByText(/List each phase only once/).waitFor();
  await needs.fill("pilot");
  assert.equal(await needs.getAttribute("aria-invalid"), "false");
  const scope = editor.getByRole("textbox", {name: "Parameter 1 phases"});
  await editor.getByRole("textbox", {name:"Phase 2 ID", exact:true}).fill("main");
  await scope.fill("main, typo");
  await editor.getByText("Unknown phase ID: typo.").waitFor();
  assert.ok(await button("Save revision 1", editor).isDisabled());
  await scope.fill("main");
  assert.equal(await scope.getAttribute("aria-invalid"), "false");
  await button("Remove phase 2", editor).click();
  await editor.getByText("Unknown phase ID: main.").waitFor();
  await scope.fill("");
  // A module check makes the form inert but does not save the draft.
  const checkURL = origin + "/api/studies/registry";
  const holdCheck = Promise.withResolvers();
  await page.route(checkURL, async route => {
    if (route.request().method() === "POST") await holdCheck.promise;
    await route.continue();
  });
  const beforeCheck = page.url();
  try {
    const [check] = await Promise.all([
      page.waitForRequest(req => req.url() === checkURL && req.method() === "POST"),
      button("Check module", editor).click(),
    ]);
    assert.equal(check.postDataJSON().action, "check");
    await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Studies", exact: true }).click();
    await decideDraft(page, "Discard the study you are editing?");
  } finally {
    holdCheck.resolve();
  }
  assert.equal(page.url(), beforeCheck);
  await editor.getByText("Module imports on the Simulation Computer").waitFor();
  await page.unroute(checkURL);
  assert.equal(await field("Title").inputValue(), "Lab coin flip");
  // Saving creates revision 1; its page and registry row fit a phone.
  await button("Save revision 1", editor).click();
  await page.getByRole("heading", { name: "Lab coin flip" }).waitFor();
  await page.getByText("Workspace study · r1").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator(".study-meta").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.getByRole("group", { name: "Studies view" }).getByRole("button", { name: "Registry" }).click();
  const registered = page.locator('tr[data-study="coin-lab"]');
  assert.ok(await registered.evaluate(el => el.parentElement.scrollWidth <= el.closest(".table-scroll").clientWidth + 1));
  const action = await button("Open Lab coin flip", registered).boundingBox();
  assert.ok(action.x >= 0 && action.x + action.width <= 390);
  await page.setViewportSize({ width: 1280, height: 800 });
  // Revising: no file loading, and a catalog outage keeps the draft but blocks Save until the catalog is current.
  await button("Edit", registered).click();
  const revise = page.getByRole("form", { name: "Edit Lab coin flip" });
  assert.equal(await button("Load study JSON", revise).count(), 0);
  const revisedTitle = revise.getByRole("textbox", { name: "Title", exact: true });
  await revisedTitle.fill("Lab coin flip, revised");
  const refreshCatalog = () => page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("dozo:catalog-write", { detail: "/api/studies/registry" })));
  await page.route(catalogURL, route => route.fulfill({ status: 503, json: { error: "Catalog offline" } }));
  await refreshCatalog();
  const retained = page.getByText(/Showing the last verified study catalog/);
  await retained.waitFor();
  assert.equal(await revisedTitle.inputValue(), "Lab coin flip, revised");
  assert.ok(await button("Save revision 2", revise).isDisabled());
  await page.unroute(catalogURL);
  await refreshCatalog();
  await retained.waitFor({ state: "hidden" });
  assert.equal(await revisedTitle.inputValue(), "Lab coin flip, revised");
  assert.ok(await button("Save revision 2", revise).isEnabled());
  // Leaving an unsaved revision asks first; staying keeps the URL, history entry and draft.
  const views = page.getByRole("group", { name: "Studies view" });
  for (const target of [button("Open Two-arm coin flip", release), button("Phases", views)]) {
    const before = page.url();
    const entry = await page.evaluate(() => history.state);
    await target.click();
    await decideDraft(page, "Discard the study you are editing?");
    assert.equal(page.url(), before);
    assert.deepEqual(await page.evaluate(() => history.state), entry);
    assert.equal(await revisedTitle.inputValue(), "Lab coin flip, revised");
  }
  await button("Save revision 2", revise).click();
  await page.getByText("Workspace study · r2").waitFor();
  await headingInView(page.getByRole("heading", { name: "Lab coin flip, revised" }));
  // Unqualified visits prefer this workspace's recipe. An explicit managed-study link stays read-only.
  await page.goto(origin + "/workbench/?study=rsi-generation#studies");
  await page.getByRole("heading", { name: "RSI generation", exact: true }).waitFor();
  assert.equal(await button("Run phase").count(), 0);
  await page.goto(origin + "/workbench/#studies");
  await page.getByRole("heading", { name: "Lab coin flip, revised" }).waitFor();
  await page.waitForURL(url => url.searchParams.get("study") === "coin-lab");
  await button("Run phase", phase("pilot")).click();
  assert.equal(await form("Pilot").getByRole("textbox", { name: /^seed/ }).inputValue(), "31");
  await button("Close", form("Pilot")).click();
  // Archiving keeps the study listed as archived.
  await page.getByRole("group", { name: "Studies view" }).getByRole("button", { name: "Registry" }).click();
  await button("Archive", registered).click();
  await registered.getByText("Archived").waitFor();

  // A stale bookmark must not silently open or offer to run the first recipe.
  await page.setViewportSize({ width: 390, height: 844 });
  const missing = origin + "/workbench/?study=missing-example#studies";
  await page.goto(missing);
  const unavailable = page.getByRole("heading", { name: "Study unavailable" });
  await unavailable.waitFor();
  assert.equal(page.url(), missing);
  assert.equal(await page.locator(".study-intro, .study-pipeline, .study-launch").count(), 0);
  assert.equal(await page.locator(".study-page").getByRole("button", { name: /^Run / }).count(), 0);
  await button("Open registry").click();
  await release.waitFor();
  await page.goBack();
  await unavailable.waitFor();
  assert.equal(page.url(), missing);

  // Put the real release row at the bottom of a long phone registry.
  const catalog = await (await page.request.get(catalogURL)).json();
  const coin = catalog.studies.find(study => study.id === "coin-flip");
  catalog.studies.unshift(...Array.from({ length: 12 }, (_, i) => ({
    ...coin, id: "fixture-" + i, title: "Fixture study " + i,
  })));
  await page.route(catalogURL, route => route.fulfill({ json: catalog }));
  await page.reload();
  await unavailable.waitFor();
  await button("Registry", views).click();
  await release.waitFor();
  // The "Only studies with runs" filter survives a reload and a visit to a study, and focus returns to where it was.
  const studiesHeading = page.getByRole("heading", { name: "Studies", exact: true });
  const onlyWithRuns = page.getByRole("checkbox", {name: "Only studies with runs in this workspace"});
  await onlyWithRuns.check();
  await release.waitFor();
  assert.match(await release.innerText(), /[1-9]\d* runs/);
  assert.equal(await page.locator('tr[data-study^="fixture-"]').count(), 0);
  await page.reload();
  await release.waitFor();
  assert.ok(await studiesHeading.evaluate(el => {
    const { top, bottom } = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return el === document.activeElement && top >= 0 && bottom < innerHeight
      && bottom + parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) < el.nextElementSibling.getBoundingClientRect().top;
  }), "A fresh registry starts at the heading with room for its focus ring");
  assert.ok(await onlyWithRuns.isChecked());
  const filteredRegistry = page.url();
  await button("Open Two-arm coin flip", release).click();
  await page.getByRole("heading", { name: "Two-arm coin flip", exact: true }).waitFor();
  await page.goBack();
  await release.locator("button:focus").waitFor();
  assert.equal(page.url(), filteredRegistry);
  assert.ok(await onlyWithRuns.isChecked());
  assert.equal(await page.locator('tr[data-study^="fixture-"]').count(), 0);
  // If the run listing is unavailable, the filter shows nothing and offers to clear itself.
  const listing = origin + "/api/studies/runs";
  await page.route(listing, route => route.fulfill({ status: 503, json: { error: "Listing offline" } }));
  await page.reload();
  await page.getByText("Clear the filter", { exact: false }).waitFor();
  assert.equal(await page.locator("tr[data-study]").count(), 0);
  await onlyWithRuns.uncheck();
  await release.waitFor();
  assert.equal(await page.locator('tr[data-study^="fixture-"]').count(), 12);
  await page.unroute(listing);
  await page.reload();
  await release.waitFor();
  // A long phone registry keeps its scroll position across reload, and Back from a study returns focus to its Open
  // button; Forward and reload return to the study with its heading in view.
  const registryURL = page.url();
  assert.equal(new URL(registryURL).searchParams.get("view"), "registry");
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  assert.ok(await page.evaluate(() => window.scrollY > innerHeight));
  await page.waitForFunction(() => history.state?.registryStudy);
  await page.reload();
  await page.locator("tr[data-study] button:focus").waitFor();
  assert.ok(await page.evaluate(() => window.scrollY > innerHeight), "Reload preserves the visible part of a long registry");
  await button("Open Two-arm coin flip", release).click();
  const coinHeading = page.getByRole("heading", { name: "Two-arm coin flip", exact: true });
  await coinHeading.waitFor();
  await headingInView(coinHeading);
  await page.getByRole("button", {name: /^Workspace runs ·/}).click();
  assert.ok(await page.getByRole("heading", { name: "Runs in this workspace" }).evaluate(el => {
    const { top, bottom } = el.getBoundingClientRect();
    return el === document.activeElement && top >= 0 && bottom <= innerHeight;
  }));
  const phasesURL = page.url();
  assert.equal(new URL(phasesURL).searchParams.get("study"), "coin-flip");
  await page.goBack();
  await release.waitFor();
  assert.equal(page.url(), registryURL);
  await release.locator("button:focus").waitFor();
  assert.ok(await button("Open Two-arm coin flip", release).evaluate(el => {
    const { top, bottom } = el.getBoundingClientRect();
    return document.activeElement === el && top >= 0 && bottom <= innerHeight && scrollY > innerHeight;
  }), "Back reveals the same Open button near the end of the phone registry");
  await page.goForward();
  await coinHeading.waitFor();
  assert.equal(page.url(), phasesURL);
  await page.reload();
  await coinHeading.waitFor();
  await headingInView(coinHeading);

  // A fresh catalog read updates the page in place and leaves the reader alone.
  const reading = await page.evaluate(() => { window.scrollTo(0, 500); return window.scrollY; });
  assert.ok(reading > 300);
  coin.title = "Updated coin flip";
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("dozo:catalog-write", { detail: "/api/studies/registry" })));
  await page.getByRole("heading", { name: coin.title }).waitFor();
  assert.equal(await page.evaluate(() => window.scrollY), reading);
  assert.equal(page.url(), phasesURL);
  // A disabled Run phase names its own cause: a missing interpreter, then a catalog that could not be read again.
  const runPilot = button("Run phase", phase("pilot"));
  const rereadCatalog = () => page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("dozo:catalog-write", { detail: "/api/studies/registry" })));
  assert.equal(await runPilot.getAttribute("title"), null);
  catalog.interpreter = { ...catalog.interpreter, available: false };
  await rereadCatalog();
  await page.getByText(/The study interpreter is not installed on this host/).waitFor();
  assert.ok(await runPilot.isDisabled());
  assert.equal(await runPilot.getAttribute("title"), "The study interpreter is not installed on the Simulation Computer.");
  catalog.interpreter.available = true;
  const offline = route => route.fulfill({ status: 503, json: { error: "Catalog offline" } });
  await page.route(catalogURL, offline);
  await rereadCatalog();
  await page.getByText(/Showing the last verified study catalog/).waitFor();
  assert.ok(await runPilot.isDisabled());
  assert.equal(await runPilot.getAttribute("title"),
    "The study catalog could not be read again. Starting a run waits until it is current.");
  await page.unroute(catalogURL, offline);
  await rereadCatalog();
  await page.getByText(/Showing the last verified study catalog/).waitFor({ state: "detached" });
  assert.ok(await runPilot.isEnabled());
  await page.unroute(catalogURL);

  // Simulate an upgrade that retires the fixture recipe and disables RSI but preserves all workspace data.
  await page.goto("about:blank");
  await rm(receipt);
  await writeFile(registry, originalRegistry);
  await page.goto(origin + "/workbench/#studies");
  await page.getByRole("heading", { name: "No study is registered" }).waitFor();
  const historyTable = page.getByRole("table", { name: "Runs from unlisted studies" });
  const previous = historyTable.locator(`tr[data-run="${first}"]`);
  await previous.getByText("Two-arm coin flip").waitFor();
  await previous.getByRole("link").click();
  await page.locator(`[aria-label="Study run"][data-run="${first}"]`).waitFor();
  await run.getByText(/The biased coin landed heads \d+ of 30 times\./).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("run"), first);
  assert.equal(await page.locator(".study-pipeline, .study-launch").count(), 0);
  assert.equal(await page.locator(".study-page").getByRole("button", { name: /^Run |^Cancel run$|^Edit$/ }).count(), 0);
  const retired = await (await page.request.get(catalogURL)).json();
  assert.equal((await page.request.post(origin + "/api/studies/runs", {
    headers: { Origin: origin, "X-Workcell-Action": "study", "X-Dozo-Study-Config": retired.revision },
    data: { study_id: "coin-flip", phase: "pilot" },
  })).status(), 404);
  await button("Registry", views).click();
  await previous.waitFor();
  assert.equal(await page.locator('tr[data-study="coin-flip"]').count(), 0);

  // A retired recipe can still have admitted work. Only ordinary live runs can be cancelled here.
  const liveURL = origin + "/api/studies/runs/" + first;
  await page.route(liveURL, route => route.fulfill({json: {
    ...detail, state: "running", needs_gpu: true, report: null, finished_at: null,
  }}));
  await previous.getByRole("link").click();
  await run.getByRole("heading", {name: "Pilot", exact: true}).waitFor();
  await run.getByText("Simulation Computer · GPU", {exact: true}).waitFor();
  await button("Cancel run", run).waitFor();
  assert.deepEqual(errors, []);
  console.log("Verified empty registration, launch, parent phase, queue, sweep, compare, notes, archive, workspace priority and read-only history after upgrade.");
} finally {
  await browser.close();
}
