// Data and training as a researcher drives them: Training's empty states and recipe catalog, building and
// versioning a dataset from simulation runs, a version's episodes, signals, labels and augmentation recipe, a CPU
// training run and a CUDA fine-tune of its checkpoint, the Metrics explorer, the checkpoint registry with inference,
// tags, Trash and permanent deletion, stale-settings conflicts and links to missing versions. Every draft exit is
// refused once through decideDraft() before it is allowed.
// Run by workbench/tests/simulation_fixture.py (its default run and --research-only). The harness serves the
// built workbench from a temporary research root on a loopback gateway with disposable simulation runs (`ids`), the
// real dataset catalog and training queue, a CPU worker, and a portable worker that takes CUDA jobs with the
// reference math. Only a few routes are stubbed, each for one step: to hold, fail or replay a read.
import { choose, selectedValue } from "./controls.mjs";
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const { origin, ids } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ channel: "chrome" });
let page;
try {
  page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  // Count transition-page and replay reads, so lazy loading can be checked at each step.
  const previewReads = [];
  const replayPath = "/api/runs/" + ids.mujoco + "/replay";
  const replayReads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === replayPath) replayReads.push(request);
    if (url.pathname.endsWith("/preview") && url.pathname.startsWith("/api/data/versions/"))
      previewReads.push(url);
  });
  const settings = await (
    await page.request.get(origin + "/api/research/config")
  ).json();
  page.on("pageerror", (err) => errors.push(err.message));
  // With no training run yet, Manage runs says where to start: a dataset version, Foundation models, and scene
  // training from a Scene editor recording. The OpenVLA setup guide opens its handbook section.
  await page.goto(origin + "/workbench/?view=runs#training");
  const trainingInputs = page.locator(".tl-main");
  await trainingInputs.getByText("Train on this version", {exact:true}).waitFor();
  assert.match(await trainingInputs.getByRole("link", {name:"Foundation models"}).getAttribute("href"), /\?view=foundation#training$/);
  await trainingInputs.getByRole("link", {name:"scene training"}).click();
  await page.getByRole("link", {name:"Record a demonstration in the Scene editor"}).waitFor();
  await page.goBack();
  await page.getByRole("link", {name:"OpenVLA setup guide"}).click();
  await page.locator(".guide-content #reproduce-the-runtime").waitFor();
  assert.match(await page.locator(".guide-content").textContent(), /openvla_prepare/);
  await page.goBack();
  // Each dataset-channel recipe in the catalog opens Datasets filtered to its channel. The filter survives a
  // reload, and Create dataset proposes that channel without locking it.
  const trainingCatalog = page.getByRole("dialog", {name:"Recipe catalog"});
  const channelFilter = page.getByRole("combobox", {name:"Data channel", exact:true});
  const graspChannel = "grasp-telemetry-v1", jointChannel = "robodojo-joint-control-v1";
  for (const [label, channel] of [["Grasp telemetry", graspChannel], ["Joint control", jointChannel]]) {
    await page.getByRole("button", {name:"Recipes", exact:true}).click();
    const recipe = trainingCatalog.locator(".tl-catalog-item").filter({hasText:"Dataset channel · " + label});
    await recipe.getByRole("link", {name:"Open Datasets"}).click();
    await page.getByRole("heading", {name:"Build a dataset from runs"}).waitFor();
    assert.equal(await page.getByRole("button", {name:"Create dataset", exact:true}).count(), 1);
    await page.getByText(channel === graspChannel ? /Yellow cube grasp run in MuJoCo or Isaac Sim/ : /RoboDojo run with recorded joint commands/).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("channel"), channel);
    assert.equal(await selectedValue(channelFilter), channel);
    await page.reload();
    assert.equal(await selectedValue(channelFilter), channel);
    await page.locator("header").getByRole("button", { name: "Create dataset", exact: true }).click();
    const builder = page.getByRole("form", { name: "Create dataset" });
    const preferred = builder.getByRole("combobox", { name: "Data channel" });
    assert.equal(await selectedValue(preferred), channel);
    assert.ok(await preferred.isEnabled(), "A recipe suggests a channel without locking a new draft");
    await builder.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.goBack();
  }
  // With no usable trajectories the form says so before anything is filled in.
  await page.route("**/api/data/sources", r => r.fulfill({ json: { operator: true, sources: [] } }));
  await page.goto(origin + "/workbench/?create=new#data");
  const empty = page.getByRole("form", { name: "Create dataset" });
  await empty.getByText(/No completed runs with usable trajectories yet/).waitFor();
  assert.ok(await empty.getByLabel("Dataset name", { exact: true }).isDisabled());
  await page.unroute("**/api/data/sources");
  // A numerical recipe without a dataset version cannot be queued and links to Datasets; from there scene
  // training leads to a Scene editor recording, and Start fine-tuning stays disabled.
  await page.goto(origin + "/workbench/?view=runs&launch=new#training");
  await page.locator('label.tl-recipe').filter({hasText: "state-transition-linear"}).click();
  await page.getByRole("link", {name: "Create a dataset version"}).waitFor();
  assert.ok(await page.getByRole("button", {name: "Queue job"}).isDisabled());
  assert.equal(await page.locator(".tl-ready").count(), 0);
  await page.getByRole("link", {name: "Create a dataset version"}).click();
  const sceneLink = page.getByRole("link", {name: "scene training", exact: true});
  await sceneLink.waitFor();
  assert.match(await sceneLink.getAttribute("href"), /launch=scene#training$/);
  await sceneLink.click();
  await page.getByRole("link", {name: "Record a demonstration in the Scene editor"}).waitFor();
  assert.ok(await page.getByRole("button", {name:"Start fine-tuning"}).isDisabled());
  // Create dataset has its own entry: Cancel and Back return to Datasets, Forward reopens the form.
  await page.goBack();
  const createDataset = page.locator("header").getByRole("button", {name:"Create dataset", exact:true});
  await createDataset.click();
  const draft = page.getByRole("form", {name:"Create dataset", exact:true});
  const cancelDraft = draft.getByRole("button", {name:"Cancel", exact:true});
  assert.equal(new URL(page.url()).searchParams.get("create"), "new");
  await draft.getByLabel("Search eligible runs").fill("filter only");
  await cancelDraft.click();
  await createDataset.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("create"), null);
  await page.goForward();
  await draft.waitFor();
  // A clean form leaves without asking and reopens from its address.
  await page.getByRole("link", {name:"Run history", exact:true}).first().click();
  await page.waitForURL(url => url.hash === "#runs");
  await page.goBack();
  // A draft between two real history entries must survive cancelled traversal both ways.
  const source = draft.getByRole("checkbox").first();
  await source.check();
  /**
   * Leave the dirty dataset form with `action`, refuse, and wait until the page is back at the same address with
   * the form mounted.
   * @param action starts the navigation (history, reload, a link or an account change)
   * @param type "confirm" answers the workbench's discard prompt with Keep editing; "beforeunload" dismisses the
   *   browser's own unload prompt
   */
  async function keepDataset(action, type = "confirm") {
    const url = page.url();
    if (type === "beforeunload") {
      const response = page.waitForEvent("dialog").then(async dialog => {
        assert.equal(dialog.type(), "beforeunload");
        await dialog.dismiss();
      });
      await Promise.all([response, action()]);
    } else {
      await action();
      await decideDraft(page, "Discard unsaved dataset changes?");
    }
    await page.waitForFunction(expected => location.href === expected, url);
    await draft.waitFor();
  }
  await keepDataset(() => page.evaluate(() => history.back()));
  await keepDataset(() => page.evaluate(() => history.forward()));
  await keepDataset(() => page.evaluate(() => location.reload()), "beforeunload");
  await keepDataset(() => page.getByRole("link", {name:"Run history", exact:true}).first().click());
  await keepDataset(async () => assert.equal(await page.evaluate(() =>
    window.dispatchEvent(new Event("dozo:before-account-change", {cancelable:true}))), false));
  assert.ok(await source.isChecked());
  await draft.getByRole("button", {name:"Back to Datasets"}).click();
  // Leaving the form asks through the same navigation guard as Back and the sidebar.
  await decideDraft(page, "Discard unsaved dataset changes?");
  assert.ok(await source.isChecked());
  // Retry the cancelled traversal in the same direction. The original entry must still be usable.
  assert.ok(await page.evaluate(() => navigation.canGoForward));
  const beforeForward = await page.evaluate(() => ({ length: history.length, origin: performance.timeOrigin }));
  await page.evaluate(() => history.forward());
  await decideDraft(page, "Discard unsaved dataset changes?", "Discard changes");
  await page.waitForURL(url => url.hash === "#runs");
  assert.deepEqual(await page.evaluate(() => ({ length: history.length, origin: performance.timeOrigin })), beforeForward);
  await page.goBack();
  await draft.getByLabel("Dataset name", {exact:true}).fill("Unsaved draft");
  await cancelDraft.click();
  await decideDraft(page, "Discard unsaved dataset changes?", "Discard changes");
  await createDataset.waitFor();
  // A run's page starts the same form. Refusing to leave keeps the typed name; discarding and coming back
  // with Back starts it empty.
  await page.goto(
    origin +
      "/workbench/?run=" +
      encodeURIComponent(ids["isaac-grasp"]) +
      "#simulation",
  );
  await page.getByRole("link", { name: "Create dataset from run" }).click();
  let builder = page.getByRole("form", { name: "Create dataset" });
  const datasetName = builder.getByLabel("Dataset name", { exact: true });
  await datasetName.fill("Temporary name");
  const library = page.getByRole("link", {name:"Datasets", exact:true}).first();
  await keepDataset(() => library.click());
  assert.equal(await datasetName.inputValue(), "Temporary name");
  await library.click();
  await decideDraft(page, "Discard unsaved dataset changes?", "Discard changes");
  await createDataset.waitFor();
  await page.goBack();
  assert.equal(await datasetName.inputValue(), "");
  await datasetName.fill("Grasp calibration");
  // On a phone each source run shows its task, outcome, session field, method, counts and status without
  // sideways scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  const heading = builder.getByRole("heading", { name: "Source runs" });
  assert.ok((await heading.boundingBox()).width > 100, "Source heading must fit on mobile");
  await builder.getByRole("checkbox").first().waitFor();
  await builder.locator(".ds-run-count").filter({hasText:"On save"}).first().waitFor();
  await builder.locator(".ds-run-status").filter({hasText:"Unversioned"}).first().waitFor();
  assert.ok(await builder.locator(".ds-runs").evaluate(table => {
    const container = table.parentElement;
    const {left, right} = container.getBoundingClientRect();
    return container.scrollWidth <= container.clientWidth && left >= 0 && right <= innerWidth &&
      [...table.tBodies[0].rows].every(row =>
        ["input[type=checkbox]", ".ds-run-task", ".ds-run-outcome", ".ds-run-session input",
          ".ds-run-method", ".ds-run-count", ".ds-run-status"].every(selector => {
          const box = row.querySelector(selector).getBoundingClientRect();
          return box.width > 0 && box.height > 0 && box.left >= left && box.right <= right;
        }));
  }), "Each mobile source must show the task, outcome and controls without horizontal scrolling");
  const mobileSource = builder.getByRole("checkbox", {name:"Include " + ids["isaac-grasp"], exact:true});
  await mobileSource.uncheck();
  await mobileSource.check();
  await page.setViewportSize({ width: 1280, height: 900 });
  await builder.getByLabel("Search eligible runs").fill(ids["isaac-grasp"]);
  assert.equal(await builder.getByRole("checkbox").isChecked(), true);
  // A save sent with an outdated research-settings revision is refused (409) and the draft, including its capture
  // session label, survives. The retried save records the label on the source.
  const sessionLabel = "Recorded grasp session A";
  // Resolves with the next POST /api/data/versions response.
  const waitForDataset = () => page.waitForResponse(r => new URL(r.url()).pathname === "/api/data/versions" && r.request().method() === "POST");
  await builder.getByLabel("Capture session for " + ids["isaac-grasp"]).fill(sessionLabel);
  await page.route("**/api/data/versions", route => route.request().method() === "POST"
    ? route.continue({headers:{...route.request().headers(), "x-dozo-config":"stale"}}) : route.continue());
  const staleDataset = waitForDataset();
  await builder.getByRole("button", { name: "Save version" }).click();
  assert.equal((await staleDataset).status(), 409);
  await builder.getByText(/Research settings changed/).waitFor();
  await page.unroute("**/api/data/versions");
  await keepDataset(() => page.getByRole("link", {name:"Run history", exact:true}).first().click());
  assert.equal(await builder.getByLabel("Capture session for " + ids["isaac-grasp"]).inputValue(),sessionLabel);
  const firstSaved = waitForDataset();
  await builder.getByRole("button", { name: "Save version" }).click();
  const firstVersion = await (await firstSaved).json();
  assert.equal(firstVersion.sources[0].group_label,sessionLabel);
  const detail = page.getByRole("article", { name: "Dataset details" });
  await detail.getByRole("heading", { name: "Grasp calibration" }).waitFor();
  const graspCard = page.getByRole("link", {name:"Grasp calibration", exact:true});
  // A newer version under the same name can have a different input channel.
  const versionsUrl = origin + "/api/data/versions";
  const catalogRows = await (await page.request.get(versionsUrl)).json();
  const original = catalogRows.versions.find(v => v.name === "Grasp calibration");
  const newer = { ...original, version: original.version + 1, channel: jointChannel, id: "other-channel" };
  await page.route(versionsUrl, route => route.fulfill({ json: { ...catalogRows, versions: [...catalogRows.versions, newer] } }));
  await page.goto(origin + "/workbench/?channel=" + graspChannel + "#data");
  await graspCard.waitFor();
  assert.equal(new URL(await graspCard.evaluate(a => a.href)).searchParams.get("version"), original.id);
  assert.equal(await page.getByRole("button", {name: "Open Grasp calibration v" + newer.version}).count(), 0);
  await choose(channelFilter, jointChannel);
  await page.getByRole("button", {name: "Open Grasp calibration v" + newer.version}).waitFor();
  assert.equal(new URL(await graspCard.evaluate(a => a.href)).searchParams.get("version"), newer.id);
  await page.unroute(versionsUrl);
  // An unknown channel in the address is ignored. Clear filters drops the channel from the address, Back restores
  // it, and Back to Datasets from a version keeps the filter that was set.
  await page.goto(origin + "/workbench/?channel=unknown#data");
  await graspCard.waitFor();
  assert.equal(await selectedValue(channelFilter), "");
  await choose(channelFilter, jointChannel);
  const clearFilters = page.getByRole("button", {name:"Clear filters"});
  await clearFilters.waitFor();
  assert.equal(await graspCard.count(), 0);
  await clearFilters.click();
  await graspCard.waitFor();
  assert.equal(new URL(page.url()).searchParams.has("channel"), false);
  await page.goBack();
  await clearFilters.waitFor();
  assert.equal(await selectedValue(channelFilter), jointChannel);
  await choose(channelFilter, graspChannel);
  await graspCard.click();
  await detail.getByRole("button", {name:"Back to Datasets"}).click();
  assert.equal(await selectedValue(channelFilter), graspChannel);
  await choose(channelFilter, "");
  await graspCard.click();
  // Version details names the research-settings revision the version was built under; Escape returns focus to
  // the button that opened it.
  await detail.getByRole("button", { name: "Version details" }).click();
  await page
    .getByRole("dialog")
    .getByText(settings.revision, { exact: true })
    .waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(
    await detail
      .getByRole("button", { name: "Version details" })
      .evaluate((el) => el === document.activeElement),
    true,
  );
  // New version adds a second source and inherits the split plan: the request names the version it splits from
  // and sends no seed. The new version (v2) is selected and survives a reload.
  await detail.getByRole("button", { name: "Version details" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "New version" })
    .click();
  builder = page.getByRole("form", { name: "Create dataset version" });
  await builder.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("create"), "version");
  // Cancel returns to the existing parent entry even when its detail loaded after navigation.
  await builder.getByRole("button", { name: "Cancel", exact: true }).click();
  await detail.getByRole("button", { name: "Version details" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("create"), null);
  await page.goForward();
  await builder.waitFor();
  await builder.getByRole("checkbox").nth(0).check();
  await builder.getByRole("checkbox").nth(1).check();
  const splitSelector = builder.getByRole("combobox",{name:"Split plan",exact:true});
  await choose(splitSelector,"new");
  const seedInput = builder.getByRole("spinbutton",{name:"New split seed"});
  await seedInput.fill("29");
  await choose(splitSelector,"inherit");
  const extended = waitForDataset();
  await builder.getByRole("button", { name: "Save version" }).click();
  const extension = await extended;
  assert.equal(extension.request().postDataJSON().split_from,firstVersion.id);
  assert.equal(extension.request().postDataJSON().split_seed,undefined);
  const secondVersion = await extension.json();
  assert.equal(secondVersion.split_policy.plan_id,firstVersion.split_policy.plan_id);
  // Wait until the version picker shows v2.
  const showsV2 = () =>
    page.waitForFunction(
      () => document.querySelector('[role="combobox"][aria-label="Version"] .dozo-select-text')?.textContent === "v2",
    );
  await showsV2();
  const versionId = new URL(page.url()).searchParams.get("version");
  assert.match(versionId || "", /^ds-/);
  await page.reload();
  await showsV2();
  assert.equal(await page.getByRole("dialog").count(), 0);
  // Episodes show the recorded frame of each run or say that none was recorded.
  await detail.getByRole("button", { name: "Open pairs of episode " + ids["isaac-grasp"] }).waitFor();
  assert.equal(previewReads.length, 0, "Catalog, manifest and episode cards do not read transition files");
  assert.equal(replayReads.length,0,"Opening the episode grid must not download a replay");
  // The coverage chip explains itself on hover, stays open once clicked after the pointer leaves, and closes on Escape.
  const coverage = detail.getByRole("button", { name: /^state · 2 of 2 episodes recorded/ });
  await coverage.hover();
  await page.getByRole("tooltip").filter({ hasText: "state · 2 of 2 episodes recorded · 0 missing" }).waitFor();
  await coverage.click();
  await page.mouse.move(1, 1);
  assert.equal(await coverage.getAttribute("aria-pressed"), "true");
  await coverage.press("Escape");
  await page.getByRole("tooltip").filter({ hasText: /episodes recorded/ }).waitFor({ state: "hidden" });
  // Opening an episode's pairs reads one preview page at the playhead; End on the slider reads the next page.
  const pairButton = detail.getByRole("button",{name:"Open pairs of episode " + ids["isaac-grasp"]});
  const firstPage = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/preview") && r.status()===200);
  await pairButton.click();
  await firstPage;
  const requestsForPair = previewReads.filter(url => url.searchParams.get("run_id") === ids["isaac-grasp"]);
  assert.deepEqual(requestsForPair.map(url => [Number(url.searchParams.get("offset")),Number(url.searchParams.get("limit"))]),
    [[0,settings.dataset.preview_page_size]], "Opening a pair fetches only the playhead page");
  const nextPage = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/preview") &&
    Number(new URL(r.url()).searchParams.get("offset")) === settings.dataset.preview_page_size);
  await detail.getByRole("slider",{name:"Transition",exact:true}).focus();
  await page.keyboard.press("End");
  await nextPage;
  // Signals plots one signal of a source run per page of transitions. Hovering a marker shows its measured value,
  // and the transition table pages through every recorded signal.
  await detail.getByRole("tab", { name: "Signals" }).click();
  const samples = detail.getByRole("region", { name: "Trajectory explorer" });
  await choose(samples
    .getByRole("combobox", { name: "Source run", exact: true }), ids.mujoco);
  await choose(samples
    .getByRole("combobox", { name: "Signal", exact: true }), "2");
  // Table contact is constant in this fixture. Lift rises by 0.5 mm at each sample.
  await choose(samples.getByRole("combobox", { name: "Signal", exact: true }), "0");
  const trajectory = samples.getByRole("img", { name: /Page trajectory of lift_mm/ });
  await trajectory.locator("svg").waitFor();
  const measuredState = samples.getByRole("button", { name: "Measured state", exact: true });
  const finalReading = String(settings.dataset.preview_page_size / 2);
  const reading = measuredState.locator("b");
  assert.equal(await reading.innerText(), finalReading);
  const stroke = await trajectory.evaluate(el => getComputedStyle(el).getPropertyValue("--series-1").trim());
  const markers = trajectory.locator('svg path[fill="' + stroke + '"]');
  await markers.nth(1).hover();
  await measuredState.getByText("0.5", { exact: true }).waitFor();
  await markers.last().hover();
  await measuredState.getByText(finalReading, { exact: true }).waitFor();
  await samples.getByText("Transition values", { exact: true }).click();
  await samples.getByRole("button", { name: "Next transitions" }).click();
  await samples
    .getByRole("button", {
      name: "Inspect transition " + (1 + settings.dataset.preview_page_size),
      exact: true,
    })
    .click();
  await samples
    .getByRole("table", { name: "All transition signals" })
    .getByText("table_contact", { exact: true })
    .waitFor();
  assert.equal(
    await samples
      .getByRole("button", { name: "Next transitions" })
      .isDisabled(),
    true,
  );
  await samples.getByRole("button", { name: "Previous transitions" }).click();
  await samples
    .getByRole("button", { name: "Inspect transition 1", exact: true })
    .waitFor();
  // Version changes lists the added run, and Sources links to it.
  await detail.getByRole("tab", { name: "Version changes" }).click();
  await detail.getByText(ids.mujoco, { exact: true }).waitFor();
  await detail.getByRole("tab", { name: "Sources", exact: true }).click();
  await detail.getByRole("link", { name: ids.mujoco }).waitFor();
  // Train on this version and Back return to the same Sources tab. After a reload, Cancel on the edited training
  // form asks first and then goes back to the version.
  const sourceUrl = page.url();
  const trainFromDataset = detail.getByRole("link", { name: "Train on this version" });
  const sourceTab = detail.getByRole("tab", { name: "Sources", exact: true, selected: true });
  await trainFromDataset.click();
  const backToVersion = page.getByRole("button", { name: "Back to dataset version" });
  await backToVersion.waitFor();
  await page.goBack();
  await sourceTab.waitFor();
  assert.equal(page.url(), sourceUrl);
  await trainFromDataset.click();
  await backToVersion.waitFor();
  await page.reload();
  const cancelTraining = page.getByRole("complementary", { name: "Summary" }).getByRole("button", { name: "Cancel" });
  const sourceEpochs = page.locator("#training-launch").getByLabel("Epochs", { exact: true });
  await sourceEpochs.fill("19");
  await cancelTraining.click();
  await decideDraft(page, "Discard unsaved training changes?");
  assert.equal(await sourceEpochs.inputValue(), "19");
  await cancelTraining.click();
  await decideDraft(page, "Discard unsaved training changes?", "Discard changes");
  await sourceTab.waitFor();
  assert.equal(page.url(), sourceUrl);
  // Source file links and the version's manifest and JSONL export all download.
  for (const name of ["Native data", "Result"]) {
    const url = await detail
      .getByRole("link", { name, exact: true })
      .first()
      .getAttribute("href");
    assert.equal(
      (await page.request.get(new URL(url, origin).href)).status(),
      200,
    );
  }
  await detail.getByRole("button", { name: "Version details" }).click();
  const details = page.getByRole("dialog");
  for (const name of ["Manifest", "Download JSONL"]) {
    const url = await details
      .getByRole("link", { name, exact: true })
      .getAttribute("href");
    assert.equal(
      (await page.request.get(new URL(url, origin).href)).status(),
      200,
    );
  }
  await page.keyboard.press("Escape");

  // Label one episode, then save an augmentation recipe for the same version.
  const versionUrl = origin + "/api/data/versions/" + versionId;
  // Keep a genuine label read pending to guard against exposing a blank editable form.
  const labelGet = url => url.pathname.startsWith("/api/data/versions/" + versionId + "/annotations/");
  let releaseGet;
  const blocked = new Promise(resolve => { releaseGet = resolve; });
  await page.route(labelGet, async route => { await blocked; await route.continue(); });
  const beforeAnnotation = replayReads.length;
  // An old Annotation link without a version opens that tab of the newest version.
  await page.goto(origin + "/workbench/#annotation");
  await page.getByText("Loading episode labels…", {exact:true}).waitFor();
  assert.equal(await page.getByPlaceholder("Anything a reviewer should know").count(), 0);
  releaseGet();
  const labels = page.getByRole("complementary", { name: "Episode labels" });
  await labels.waitFor();
  await page.unroute(labelGet);
  // A selected episode shows its recorded frame and loads no video. Hovering a signal lane reads values from the
  // loaded page only; a frame beyond it says "Select to load". Play is the first read of the replay.
  await page.getByRole("button",{name:new RegExp(ids.mujoco)}).click();
  const stage = page.getByRole("region",{name:"Episode " + ids.mujoco,exact:true});
  await stage.getByRole("button",{name:"Load recorded frame"}).waitFor();
  assert.equal(await stage.locator("video").count(),0);
  const liftLane = stage.getByRole("slider", { name: "lift_mm" });
  await stage.locator('.ds-signal[aria-valuetext="Frame 0 · lift_mm · 0 mm"]').waitFor();
  const laneWidth = (await liftLane.boundingBox()).width;
  const readsBeforeHover = previewReads.length;
  await liftLane.hover({ position: { x: laneWidth / 16, y: 8 } });
  await page.getByRole("tooltip").filter({ hasText: "Frame 1 · lift_mm · 0.5 mm" }).waitFor();
  await liftLane.hover({ position: { x: laneWidth - 1, y: 8 } });
  await page.getByRole("tooltip").filter({ hasText: "Frame 16 · lift_mm · Select to load" }).waitFor();
  assert.equal(await liftLane.getAttribute("aria-valuenow"), "0");
  assert.equal(previewReads.length, readsBeforeHover, "Hovering a signal never loads another page");
  assert.equal(replayReads.length,beforeAnnotation,"Automatic episode selection must show a poster without reading the recording");
  await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === replayPath && r.ok()),
    stage.getByRole("button",{name:"Play",exact:true}).click(),
  ]);
  await page.waitForFunction(() => {const v=document.querySelector(".ds-stage video");return v?.readyState>=2 && v.videoWidth>0 && v.currentTime>0;});
  await stage.getByRole("button",{name:"Pause",exact:true}).click();
  // A click on the lane moves the playhead there, and arrow keys step one frame.
  await stage.getByRole("button",{name:"Next frame"}).click();
  await liftLane.click({ position: { x: (await liftLane.boundingBox()).width - 1, y: 8 } });
  await stage.locator('.ds-signal[aria-valuetext="Frame 16 · lift_mm · 8 mm"]').waitFor();
  await liftLane.press("ArrowLeft");
  assert.equal(await liftLane.getAttribute("aria-valuetext"), "Frame 15 · lift_mm · 7.5 mm");
  // Unsaved labels hold the page: leaving, switching tab or switching queue asks first, and the address stays on
  // the version's Data page. Save and next writes them; the Done queue shows the saved label and the export has it.
  await page.getByRole("button",{name:new RegExp(ids["isaac-grasp"])}).click();
  await labels.getByRole("group", { name: "Outcome" }).getByRole("button", { name: "Success", exact: true }).click();
  await labels.getByRole("button", { name: "regrasp" }).click();
  assert.deepEqual([new URL(page.url()).hash, new URL(page.url()).searchParams.get("version")], ["#data", versionId]);
  await page.getByRole("link", {name:"Run history", exact:true}).first().click();
  await decideDraft(page, "Discard unsaved labels?");
  // Another tab of the version asks before it drops the labels.
  await detail.getByRole("tab", {name:/^Episodes/}).click();
  await page.getByRole("dialog", {name:"Discard unsaved labels?"}).getByRole("button", {name:"Cancel"}).click();
  await labels.getByRole("button", {name:"regrasp", pressed:true}).waitFor();
  await labels.getByRole("button", {name:"regrasp", pressed:true}).waitFor();
  const queues = page.getByRole("group", {name:"Queue"});
  await queues.getByRole("button", {name:/Review/}).click();
  const discard = page.getByRole("dialog", {name:"Discard unsaved labels?"});
  await discard.getByRole("button", {name:"Cancel"}).click();
  assert.equal(await queues.getByRole("button", {name:/To do/}).getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "Split segment at playhead (S)" }).click();
  await labels.getByRole("button", { name: /Save and next/ }).click();
  await page.getByText("1 / 2 labeled").waitFor();
  await queues.getByRole("button", {name:/Review/}).click();
  assert.equal(await labels.count(), 0, "An empty queue cannot edit an episode from another queue");
  await queues.getByRole("button", {name:/Done/}).click();
  await labels.getByRole("button",{name:"regrasp",pressed:true}).waitFor();
  const saved = await (await page.request.get(versionUrl + "/annotations/export")).json();
  assert.equal(saved.labels.length, 1);
  assert.equal(saved.labels[0].label.outcome, "success");
  assert.deepEqual(saved.labels[0].label.tags, ["regrasp"]);

  // Annotation and Augmentation are tabs of the version, not pages of their own. Select the
  // older version so a silent fallback to the newest one fails this round trip.
  const dataDocument = await page.evaluate(() => performance.timeOrigin);
  const sidebar = page.getByRole("navigation", {name:"Workspace", exact:true});
  const dataLink = name => sidebar.getByRole("link", {name, exact:true});
  assert.equal(await dataLink("Annotation").count() + await dataLink("Augmentation").count(), 0);
  const versionSelect = detail.getByRole("combobox", {name:"Version", exact:true});
  await choose(versionSelect, firstVersion.id);
  await queues.waitFor();
  // Collects repeated reads of the older version's manifest while its tabs are switched.
  const repeatedManifests = [];
  const trackManifest = request => {
    if (request.url() === origin + "/api/data/versions/" + firstVersion.id + "/manifest") repeatedManifests.push(request.url());
  };
  page.on("request", trackManifest);
  for (const name of ["Augmentation", "Annotation"]) {
    await detail.getByRole("tab", {name, exact:true}).click();
    await detail.getByRole("region", {name, exact:true}).waitFor();
    const url = new URL(page.url());
    assert.deepEqual([url.hash, url.searchParams.get("version"), url.searchParams.get("tab")], ["#data", firstVersion.id, name.toLowerCase()]);
    assert.equal(await page.evaluate(() => performance.timeOrigin), dataDocument);
  }
  await queues.waitFor();
  page.off("request", trackManifest);
  assert.deepEqual(repeatedManifests, [], "A warm version keeps its immutable manifest between tabs");
  // Old page links land on the same tab of the linked version, with Datasets highlighted.
  for (const name of ["Augmentation", "Annotation"]) {
    await page.goto(origin + "/workbench/?version=" + firstVersion.id + "#" + name.toLowerCase());
    await detail.getByRole("tab", {name, exact:true, selected:true}).waitFor();
    assert.equal(await selectedValue(versionSelect), firstVersion.id);
    assert.equal(new URL(page.url()).hash, "#data");
    assert.equal(await dataLink("Datasets").getAttribute("aria-current"), "page");
  }
  await dataLink("Datasets").click();
  await graspCard.waitFor();
  assert.equal(page.url(), origin + "/workbench/#data");
  // From the library, a version opens in the same document. Hovering an episode card loads its replay preview.
  const libraryDocument = await page.evaluate(() => performance.timeOrigin);
  await graspCard.click();
  const hoverVideo = detail.getByRole("button",{name:"Open pairs of episode " + ids.mujoco});
  await hoverVideo.hover();
  await hoverVideo.locator("video").evaluate(v => v.readyState >= 2 || new Promise(resolve => v.addEventListener("loadeddata", resolve, {once:true})));
  await detail.getByRole("tab", {name:"Augmentation", exact:true}).click();
  assert.equal(new URL(page.url()).searchParams.get("version"), versionId);
  assert.equal(await page.evaluate(() => performance.timeOrigin), libraryDocument);
  // Shorten only this disposable browser's polling interval so a real concurrent
  // save arrives while the first operator has a draft open.
  const quickPoll = route => route.fulfill({json:{...settings, ui:{...settings.ui, detail_poll_ms:350}}});
  await page.route("**/api/research/workspace-defaults", quickPoll);
  await page.goto(origin + "/workbench/#runs");
  await dataLink("Datasets").click();
  await graspCard.click();
  await detail.getByRole("tab", {name:"Augmentation", exact:true}).click();
  assert.equal(new URL(page.url()).searchParams.get("version"), versionId);
  assert.equal(await page.getByRole("switch", { name: "Mirror left / right" }).isDisabled(), true);
  await page.getByRole("switch", { name: "Gaussian noise" }).click();
  /**
   * Leave the unsaved augmentation recipe with `action` and refuse, then check the draft (Gaussian noise on) and
   * its Save button are still there.
   * @param action starts the navigation
   * @param type "tab" cancels the tab-switch prompt, "confirm" keeps editing in the discard prompt, and
   *   "beforeunload" dismisses the browser's unload prompt
   */
  async function keepRecipe(action, type) {
    if (type === "beforeunload") {
      const asked = page.waitForEvent("dialog", {timeout:8000}).then(async dialog => {
        assert.equal(dialog.type(), "beforeunload");
        await dialog.dismiss();
      });
      await Promise.all([asked, action()]);
    } else if (type === "tab") {
      await action();
      await page.getByRole("dialog", {name:"Discard unsaved recipe changes?"}).getByRole("button", {name:"Cancel"}).click();
    } else {
      await action();
      await decideDraft(page, "Discard unsaved recipe changes?");
    }
    assert.equal(await page.getByRole("switch", {name:"Gaussian noise"}).getAttribute("aria-checked"), "true");
    assert.equal(await page.getByRole("button", {name:"Save recipe"}).isEnabled(), true);
  }
  await keepRecipe(() => detail.getByRole("tab", {name:"Annotation", exact:true}).click(), "tab");
  await keepRecipe(() => page.getByRole("link", {name:"Run history",exact:true}).first().click(), "confirm");
  await keepRecipe(() => page.evaluate(() => history.back()), "confirm");
  await keepRecipe(() => page.evaluate(() => location.reload()), "beforeunload");
  const [writeRecipe] = await Promise.all([
    page.waitForResponse(r => r.url() === versionUrl + "/augmentation" && r.request().method() === "PUT"),
    page.getByRole("button", { name: "Save recipe" }).click(),
  ]);
  assert.equal(writeRecipe.status(), 200, await writeRecipe.text());

  await page.getByRole("button", { name: "Save recipe" }).and(page.locator(":disabled")).waitFor();
  const recipe = await (await page.request.get(versionUrl + "/augmentation")).json();
  assert.equal(recipe.saved.recipe.image.noise.enabled, true);
  // A second page saves another recipe while this one holds a draft. This page offers to discard the draft and
  // load the saved recipe, with Save disabled until it does.
  const noise = page.getByRole("switch", {name:"Gaussian noise"});
  await noise.click();
  const second = await browser.newPage();
  try {
    await second.goto(origin + "/workbench/?version=" + versionId + "#augmentation");
    await second.getByText("Saved recipe " + recipe.saved.revision.slice(0, 12), {exact:false}).waitFor();
    await second.getByRole("switch", {name:"Camera shift"}).click();
    await second.getByRole("button", {name:"Save recipe"}).click();
    await second.getByText("Recipe saved", {exact:true}).waitFor();
    await page.getByRole("button", {name:"Discard draft and load saved recipe"}).waitFor();
    assert.equal(await noise.getAttribute("aria-checked"), "false");
    assert.equal(await page.getByRole("button", {name:"Save recipe", exact:true}).isDisabled(), true);
    const peer = await (await page.request.get(versionUrl + "/augmentation")).json();
    assert.equal(peer.saved.recipe.image.camera_shift.enabled, false);
    assert.equal(peer.saved.recipe.image.noise.enabled, true);
    await page.getByRole("button", {name:"Discard draft and load saved recipe"}).click();
    assert.equal(await noise.getAttribute("aria-checked"), "true");
    assert.equal(await page.getByRole("switch", {name:"Camera shift"}).getAttribute("aria-checked"), "false");
  } finally {
    await second.close();
  }
  await page.unroute("**/api/research/workspace-defaults",quickPoll);
  // No training loader applies the image transforms and a saved recipe creates no version; the page shows both
  // server notes and offers no training-time option. Discarding a later draft leaves the saved recipe unchanged.
  assert.equal(recipe.training.applied, false);
  assert.match(recipe.training.reason, /scene editor/);
  await page.getByText(recipe.training.reason, { exact: true }).waitFor();
  await page.getByText(recipe.save_as_version.reason, { exact: true }).waitFor();
  assert.equal(await page.getByRole("radio", { name: /At training time/i }).count(), 0);
  assert.equal(await detail.getByRole("link", { name: "Train on this version" }).count(), 1);
  await noise.click();
  await page.getByRole("link", {name:"Run history", exact:true}).first().click();
  await decideDraft(page, "Discard unsaved recipe changes?", "Discard changes");
  await page.getByRole("heading", {name:"Run history",exact:true}).waitFor();
  const restored = await (await page.request.get(versionUrl + "/augmentation")).json();
  assert.equal(restored.saved.recipe.image.noise.enabled, true);
  await page.goto(origin + "/workbench/?version=" + versionId + "#data");
  await detail.getByRole("link", { name: "Train on this version" }).click();
  // Training opens on its launch page with the version selected.
  let form = page.locator("#training-launch");
  let summary = page.getByRole("complementary", { name: "Summary" });
  await page.getByRole("heading", { name: "New training run" }).waitFor();
  assert.equal(
    await form.getByLabel("Epochs", { exact: true }).inputValue(),
    String(settings.training.default_epochs),
  );
  assert.equal(
    await form.getByLabel("Learning rate").inputValue(),
    String(settings.training.default_learning_rate),
  );
  // On a phone the selected recipe is on the first screen. Back to dataset version asks before dropping an edit.
  await page.setViewportSize({width:390, height:844});
  const selectedRecipe = form.getByRole("radio", {checked:true}).first();
  const selectedBox = await selectedRecipe.boundingBox();
  assert.ok(selectedBox.y > 0 && selectedBox.y + selectedBox.height < 770, "The selected CPU recipe is visible on the first screen");
  await form.getByLabel("Epochs", { exact: true }).fill("19");
  await backToVersion.click();
  await decideDraft(page, "Discard unsaved training changes?");
  assert.equal(await form.getByLabel("Epochs", { exact:true }).inputValue(), "19");
  await page.setViewportSize({width:1280,height:800});
  // Zero epochs cannot be queued. Three are admitted (202) for this version, and the notice names the CPU worker.
  await form.getByLabel("Epochs", { exact: true }).fill("0");
  assert.ok(await summary.getByRole("button", {name:"Queue job"}).isDisabled());
  await form.getByLabel("Epochs", { exact: true }).fill("3");
  const [admission] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + "/api/training/jobs" && r.request().method() === "POST"),
    summary.getByRole("button", {name:"Queue job"}).click(),
  ]);
  const admitted = await admission.json();
  assert.equal(admission.status(), 202, JSON.stringify(admitted));
  assert.equal(admitted.version_id, versionId);
  assert.equal(admitted.epochs, 3);
  await page.getByRole("status").filter({ hasText: "Run submitted" }).filter({ hasText: "CPU worker" }).waitFor();
  const job = page.getByRole("article", { name: "Job details" });
  /**
   * Poll GET /api/training/jobs/{id} every 100 ms for up to 20 s until the submitted run leaves queued and running,
   * then check that it completed every epoch on `device` with a checkpoint and the submitted dataset digest, and
   * that Job details offers Fine-tune. On failure, throw with the queue's worker health, the URL and page text.
   * @param submission the admission reply of POST /api/training/jobs
   * @param device "CPU" or "CUDA", the compute device the run must report
   * @returns the terminal job record
   */
  const verifyComplete = async (submission, device) => {
    const deadline = Date.now() + 20000;
    let terminal;
    try {
      // A clickable button alone cannot distinguish queue admission, worker
      // execution and rendering. Check the same submitted ID at each boundary.
      while (Date.now() < deadline) {
        const response = await page.request.get(origin + "/api/training/jobs/" + submission.id, {timeout:Math.max(1,deadline-Date.now())});
        assert.equal(response.status(), 200);
        terminal = await response.json();
        if (!["queued","running"].includes(terminal.state)) break;
        await new Promise(resolve => setTimeout(resolve,100));
      }
      assert.equal(terminal?.state, "completed", terminal?.error ?? device + " worker did not finish");
      assert.equal(terminal.epoch, submission.epochs);
      assert.equal(terminal.history.length, submission.epochs);
      assert.equal(terminal.compute_device, device);
      assert.equal(terminal.has_checkpoint, true);
      assert.equal(terminal.dataset_digest, submission.dataset_digest);
      await job.getByRole("button", {name:"Fine-tune", exact:true}).waitFor({timeout:Math.max(1,deadline-Date.now())});
      return terminal;
    } catch (e) {
      const registry = await page.request.get(origin + "/api/training/jobs", {timeout:2000})
        .then(response => response.json()).catch(reason => ({health:String(reason)}));
      throw Error(JSON.stringify({id:submission.id,state:terminal?.state,epoch:terminal?.epoch,error:terminal?.error,
        worker:registry.health,url:page.url(),pageErrors:errors,
        screen:(await page.locator("body").innerText()).slice(-1600)}), {cause:e});
    }
  };
  /** Whether a table's scroll container fits the window and every cell, button, input and link of its body fits inside. */
  const fitsPhone = table => table.evaluate(element => {
    const container = element.parentElement;
    const { left, right } = container.getBoundingClientRect();
    return left >= 0 && right <= innerWidth && container.scrollWidth <= container.clientWidth &&
      [...element.tBodies[0].querySelectorAll("th, td, button, input, a")].every(cell => {
        const box = cell.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.left >= left && box.right <= right;
      });
  });
  const completedJob = await verifyComplete(admitted, "CPU");
  // A dynamics checkpoint is compared in Metrics, not benchmarked. With one run, Metrics says how to get a second.
  const compareMetrics = page.getByRole("link", { name: "Compare in Metrics" });
  await compareMetrics.waitFor();
  assert.equal(await page.getByRole("button", { name: "Run benchmark", exact: true }).count(), 0);
  await compareMetrics.click();
  await page.getByRole("region", { name: "Metrics explorer" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("job"), admitted.id);
  await page.getByText(/To compare curves, train another run with the same recipe and dataset version/).waitFor();
  // On a phone, Manage training runs is a 40 px main action on the first screen. The run's log shows each attempt,
  // the prediction evaluation fits with both splits, and the same values reflow into columns on a desktop.
  await page.setViewportSize({ width: 390, height: 844 });
  // Metrics scrolls to its curves on entry. Check the header from the top of the page.
  await page.locator(".app-main").evaluate(el => { el.scrollTop = 0; window.scrollTo(0, 0); });
  const manageRun = page.locator("header").getByRole("button", { name: "Manage training runs", exact: true });
  await manageRun.waitFor();
  const manageBox = await manageRun.boundingBox();
  assert.ok(manageBox.y >= 0 && manageBox.y + manageBox.height < 770 && manageBox.height >= 40);
  await manageRun.click();
  const attemptLog = job.locator('section[aria-label="Log"]');
  await attemptLog.getByText(/completed · attempt 1 · epoch/).waitFor();
  await attemptLog.getByText(/claimed · attempt 1 · epoch 0/).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("job"), admitted.id);
  const evaluation = job.getByRole("region", { name: "Prediction evaluation" }).getByRole("table");
  await evaluation.getByRole("rowheader", { name: "Loss reduction" }).waitFor();
  assert.deepEqual(await evaluation.getByRole("columnheader").allTextContents(), ["Metric", "Training", "Validation"]);
  assert.ok(await fitsPhone(evaluation), "Both splits and their loss reductions must fit without horizontal scrolling");
  const epochLog = attemptLog.locator("pre");
  assert.match(await epochLog.innerText(), completedJob.history.some(row => row.validation_loss != null)
    ? /validation_loss [0-9]/ : /validation_loss —/);
  assert.ok(await epochLog.evaluate(el => el.scrollWidth <= el.clientWidth), "Validation values must fit on a phone");
  const phoneLosses = await evaluation.locator("tbody tr").evaluateAll(rows =>
    rows.map(row => [...row.querySelectorAll("td")].map(cell => cell.textContent)));
  await page.setViewportSize({ width: 1280, height: 800 });
  await evaluation.getByRole("columnheader", { name: "Loss reduction" }).waitFor();
  assert.deepEqual(await evaluation.locator("tbody td").allTextContents(),
    [0, 1].flatMap(split => phoneLosses.map(metric => metric[split])));
  // The log downloads as JSON with the same events and history the API returns. The loss chart reads epochs on
  // hover, its legend toggles a series, and Run details links the checkpoint download.
  const [logDownload] = await Promise.all([
    page.waitForEvent("download"),
    attemptLog.getByRole("button", { name: "Download log (JSON)" }).click(),
  ]);
  assert.equal(logDownload.suggestedFilename(), admitted.id + "-log.json");
  const rawLog = JSON.parse(await readFile(await logDownload.path(), "utf8"));
  assert.equal(rawLog.job_id, admitted.id);
  assert.deepEqual(rawLog.events, completedJob.events);
  assert.deepEqual(rawLog.history, completedJob.history);
  const loss = job.getByRole("img", { name: /Epoch loss/ });
  await loss.locator("svg").hover();
  await job.locator(".tc-x").filter({ hasText: /^epoch / }).first().waitFor();
  const legend = job.getByRole("button", {
    name: "Training loss",
    exact: true,
  });
  await legend.click();
  assert.equal(await legend.getAttribute("aria-pressed"), "false");
  await legend.click();
  assert.equal(await legend.getAttribute("aria-pressed"), "true");
  await job.getByRole("button", { name: "Run details" }).click();
  const ckpt = await page
    .getByRole("dialog", { name: "Run details" })
    .getByRole("link", { name: "Download checkpoint" })
    .getAttribute("href");
  assert.equal(new URL(ckpt, origin).pathname, "/api/training/jobs/" + admitted.id + "/checkpoint");
  assert.equal(
    (await page.request.get(new URL(ckpt, origin).href)).status(),
    200,
  );
  await page.keyboard.press("Escape");
  // Fine-tune opens the launch form with this run as the parent checkpoint and the fine-tune learning rate.
  await job.getByRole("button", { name: "Fine-tune", exact: true }).click();
  form = page.locator("#training-launch");
  summary = page.getByRole("complementary", { name: "Summary" });
  const parentChoice = form.getByRole("group", { name: "Parent checkpoint" }).locator("input:checked");
  assert.equal(await parentChoice.inputValue(), admitted.id);
  // Checkpoints outlive the recent jobs page. Reopen this link with the parent only in the detail API.
  const jobsUrl = origin + "/api/training/jobs";
  const recent = await (await page.request.get(jobsUrl)).json();
  await page.route(jobsUrl, route => route.fulfill({ json: { ...recent, jobs: [] } }));
  await page.reload();
  await form.waitFor();
  assert.equal(await parentChoice.count(), 1, "An older checkpoint must not open a training job from scratch");
  assert.equal(await parentChoice.inputValue(), admitted.id);
  await page.unroute(jobsUrl);
  assert.equal(
    await form.getByLabel("Learning rate").inputValue(),
    String(settings.training.finetune_learning_rate),
  );
  // The child run is admitted against its parent and runs on the CUDA worker.
  await form.getByLabel("Epochs", { exact: true }).fill("2");
  const [childAdmission] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + "/api/training/jobs" && r.request().method() === "POST"),
    summary.getByRole("button", {name:"Queue job"}).click(),
  ]);
  const submittedChild = await childAdmission.json();
  assert.equal(childAdmission.status(),202,JSON.stringify(submittedChild));
  assert.equal(submittedChild.parent_job_id,admitted.id);
  assert.equal(submittedChild.compute_device,"CUDA");
  assert.equal(submittedChild.epochs,2);
  await verifyComplete(submittedChild,"CUDA");
  // The child's Run details links its parent.
  const parentId = admitted.id;
  await job.getByRole("button", { name: "Run details" }).click();
  await page
    .getByRole("dialog", { name: "Run details" })
    .getByRole("link", { name: new RegExp("Fine-tune · " + parentId) })
    .waitFor();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 844 });
  // Name the elements that push the page wider than a phone, not just the overflow.
  assert.deepEqual(
    await page.evaluate(() => {
      const width = document.documentElement.clientWidth;
      const clipped = (el) => {
        for (let p = el.parentElement; p; p = p.parentElement)
          if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return true;
        return false;
      };
      return [...document.querySelectorAll("body *")]
        .filter((el) => el.getBoundingClientRect().right > width + 1 && !clipped(el))
        .slice(0, 5)
        .map((el) => el.tagName.toLowerCase() + "." + String(el.className).split(" ")[0]);
    }),
    [],
  );
  // The run search and the recipe catalog stay reachable on a phone.
  assert.ok(
    await page.getByRole("searchbox", { name: "Find a job" }).isVisible(),
  );
  await page.getByRole("button", { name: "Recipes", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Recipe catalog" })
    .getByText("Measured-state dynamics", { exact: true })
    .waitFor();
  await page.keyboard.press("Escape");

  // A matching numerical training run enables curve comparison. Simulation trials belong to policy runs.
  await compareMetrics.click();
  await page.getByRole("region", { name: "Metrics explorer" }).waitFor();
  assert.equal(await selectedValue(page.getByRole("combobox", { name: "Primary run" })), submittedChild.id);
  assert.equal(await selectedValue(page.getByRole("combobox", { name: "Compare run" })), parentId);
  await page.goto(origin + "/workbench/?view=overview&job=" + parentId + "#training");
  await page.getByRole("region", { name: "Feed", exact: true }).waitFor();
  assert.equal(await page.getByRole("region", { name: "Trials", exact: true }).count(), 0);

  // Follow the numerical prediction entry point from Benchmarks.
  await page.goto(origin + "/workbench/#benchmarks");
  await page.getByRole("link", { name: "Test predictions in Checkpoints" }).click();
  const checkpointList = page.getByRole("region", { name: "Checkpoint list" });
  await checkpointList.getByRole("button", { name: /^Manage / }).first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const registry = checkpointList.getByRole("table", { name: "Checkpoint registry" });
  assert.ok(await fitsPhone(registry), "Checkpoint metrics and controls must fit without horizontal scrolling");
  assert.match(await registry.locator("tbody").innerText(), /Validation loss/);
  await checkpointList.getByText(/same recipe and dataset version.*policy checkpoints/).waitFor();
  const parentRow = registry.getByRole("row").filter({ hasText: parentId.slice(-6) });
  assert.equal(await parentRow.getByRole("checkbox").count(), 0);
  await parentRow.getByRole("link", { name: "View in Training" }).click();
  await page.getByRole("region", { name: "Metrics explorer" }).waitFor();
  assert.equal(await selectedValue(page.getByRole("combobox", { name: "Primary run" })), parentId);
  assert.equal(await selectedValue(page.getByRole("combobox", { name: "Compare run" })), submittedChild.id);
  await page.goBack();
  await registry.waitFor();
  // The child checkpoint's file downloads with the listed SHA-256 and names its parent, CUDA and the dataset digest.
  // `catalog` reads the checkpoint registry as /api/training/checkpoints returns it.
  const catalog = async () => (await (await page.request.get(origin + "/api/training/checkpoints")).json()).checkpoints;
  const models = await catalog();
  const child = models.find(r => r.parent_id === parentId);
  assert.ok(child && child.bytes > 0);
  const downloaded = await page.request.get(origin + child.files[0].url);
  assert.equal(downloaded.status(),200);
  const bytes = await downloaded.body(), envelope = JSON.parse(bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"),child.files[0].sha256);
  assert.equal(envelope.parent_job_id,parentId);
  assert.equal(envelope.compute_device,"CUDA");
  assert.equal(envelope.dataset_digest,admitted.dataset_digest);
  /** Open the Manage dialog of the checkpoint whose button names the last six characters of `id`, and return it. */
  const manage = async id => {
    await page.getByRole("button", {name:new RegExp("Manage .*" + id.slice(-6))}).click();
    return page.getByRole("dialog");
  };
  // Test predictions runs one prediction from the parent checkpoint. On a phone each signal row labels its
  // prediction, measurement and error.
  const testPredictions = checkpointList.getByRole("button", { name: new RegExp("Test predictions with .*" + parentId.slice(-6)) });
  await testPredictions.click();
  const direct = page.getByRole("dialog", { name: "Checkpoint inference" });
  await direct.getByRole("button", { name: "Predict next state" }).click();
  const directResult = await direct.getByRole("link", { name: "Result JSON" }).getAttribute("href");
  assert.equal(new URL(directResult, origin).pathname, "/api/training/jobs/" + parentId + "/prediction");
  const mobilePrediction = direct.getByRole("table", { name: "Checkpoint prediction" });
  assert.ok(await fitsPhone(mobilePrediction), "Each signal must show the prediction, measurement and error together");
  const signal = mobilePrediction.getByRole("row", { name: /lift_mm/ });
  for (const label of ["Predicted", "Measured next", "Signed error"]) {
    const value = signal.locator(`td[data-label="${label}"]`);
    assert.match(await value.innerText(), /\d/);
    assert.equal(await value.evaluate(cell => getComputedStyle(cell, "::before").content), JSON.stringify(label));
  }
  await direct.getByRole("button", { name: "Close", exact: true }).click();
  // Inference from Manage: refreshing the same transition keeps its measurements while the read is pending, a
  // temporary failure (503) keeps the last prediction and says so, and a gone result (410) removes it.
  await page.setViewportSize({ width: 1500, height: 1000 });
  let card = await manage(parentId);
  await card.getByLabel("Checkpoint tags").fill("baseline, checked");
  await card.getByRole("button", {name:"Run inference"}).click();
  const inference = page.getByRole("dialog", {name:"Checkpoint inference"});
  await inference.getByRole("button", {name:"Predict next state"}).click();
  await inference.getByRole("table", {name:"Checkpoint prediction"}).getByRole("rowheader", {name:"lift_mm"}).waitFor();
  const result = await page.request.get(new URL(await inference.getByRole("link", {name:"Result JSON"}).getAttribute("href"), origin).href);
  assert.equal((await result.json()).job_id, parentId);
  const predictionUrl = result.url();
  const table = inference.getByRole("table", {name:"Checkpoint prediction"});
  const measured = await table.innerText();
  let releasePrediction;
  const waitPrediction = new Promise(done => { releasePrediction = done; });
  let predictionStatus = 503;
  await page.route(predictionUrl, async route => {
    await waitPrediction;
    return route.fulfill({status:predictionStatus, json:{error:"Prediction temporarily unavailable."}});
  });
  const readingPrediction = page.waitForRequest(predictionUrl);
  await inference.getByRole("button", {name:"Predict next state"}).click();
  await readingPrediction;
  assert.equal(await table.innerText(), measured, "Refreshing the same transition retains its measurements");
  releasePrediction();
  await inference.getByText(/Showing the last prediction/).waitFor();
  assert.equal(await table.innerText(), measured);
  predictionStatus = 410;
  await inference.getByRole("button", {name:"Predict next state"}).click();
  await table.waitFor({state:"detached"});
  assert.equal(await inference.getByRole("link", {name:"Result JSON"}).count(), 0);
  await page.unroute(predictionUrl);

  // Closing inference returns to the unsaved tags. Escape asks before dropping them, Save tags writes them, and the
  // Favorites collection and tag filter find the checkpoint after a reload. Lineage starts it from scratch.
  await inference.getByRole("button", {name:"Close", exact:true}).click();
  assert.equal(await card.getByLabel("Checkpoint tags").inputValue(), "baseline, checked");
  await card.getByLabel("Favorite checkpoint").check();
  await page.keyboard.press("Escape");
  await card.getByRole("button", {name:"Keep editing"}).click();
  await card.getByRole("button", {name:"Save tags"}).click();
  await card.waitFor({state:"hidden"});
  await page.reload();
  await choose(page.getByLabel("Checkpoint collection"), "favorites");
  await choose(page.getByLabel("Filter by tag"), "baseline");
  assert.equal(await page.getByRole("button", {name:/^Manage /}).count(),1);
  await page.getByText("Checkpoint lineage", { exact: true }).click();
  const lineage = page.getByRole("region", { name: "Lineage", exact: true });
  await lineage.getByText("From scratch", { exact: true }).waitFor();
  assert.match(await lineage.innerText(), new RegExp(parentId.slice(-6)));
  assert.match(await lineage.innerText(), /Validation loss/);
  assert.doesNotMatch(await lineage.innerText(), /more checkpoint|not benchmarked/);
  // A checkpoint in Trash offers no predictions or Training link. The parent's weights cannot be deleted while a
  // child depends on them, so it is restored.
  card = await manage(parentId);
  await card.getByRole("button", {name:"Move to Trash"}).click();
  await card.getByRole("button", {name:"Confirm Trash"}).click();
  await card.waitFor({state:"hidden"});
  await choose(page.getByLabel("Checkpoint collection"), "trash");
  await checkpointList.getByRole("button", {name:new RegExp("Manage .*" + parentId.slice(-6))}).waitFor();
  assert.equal(await testPredictions.count(), 0);
  assert.equal(await checkpointList.getByRole("link", {name:"View in Training"}).count(), 0);
  card = await manage(parentId);
  assert.equal(await card.getByRole("button", {name:"Delete weights permanently"}).isDisabled(),true);
  await card.getByRole("button", {name:"Restore checkpoint"}).click();
  await card.waitFor({state:"hidden"});
  await choose(page.getByLabel("Filter by tag"), "");
  await choose(page.getByLabel("Checkpoint collection"), "active");
  // The child's weights are deleted from Trash only after its ID is typed. The record stays under Deleted with its
  // lineage and metrics, zero bytes and no Restore, and a Training link to it says the checkpoint is unavailable.
  card=await manage(child.id);
  await card.getByRole("button", {name:"Move to Trash"}).click();
  await card.getByRole("button", {name:"Confirm Trash"}).click();
  await card.waitFor({state:"hidden"});
  await choose(page.getByLabel("Checkpoint collection"), "trash");
  card=await manage(child.id);
  await card.getByRole("button", {name:"Delete weights permanently"}).click();
  const remove=card.getByRole("button", {name:"Permanently delete weights"});
  assert.equal(await remove.isDisabled(),true);
  await card.getByLabel("Confirm checkpoint ID").fill(child.id);
  await remove.click();
  await card.waitFor({state:"hidden"});
  await choose(page.getByLabel("Checkpoint collection"), "deleted");
  await checkpointList.getByRole("button", {name:new RegExp("Manage .*" + child.id.slice(-6))}).waitFor();
  if (!await lineage.isVisible()) await page.getByText("Checkpoint lineage", { exact: true }).click();
  await lineage.getByText("Parent · " + parentId.slice(-6), { exact: true }).waitFor();
  assert.doesNotMatch(await lineage.innerText(), /From scratch/);
  card=await manage(child.id);
  assert.ok((await card.innerText()).includes("logical bytes removed"));
  assert.equal(await card.getByRole("button",{name:"Restore checkpoint"}).count(),0);
  const tomb = (await catalog()).find(r=>r.id===child.id);
  assert.equal(tomb.card.removed_bytes,child.bytes);
  assert.equal(tomb.bytes,0);
  assert.deepEqual(tomb.metrics,child.metrics);
  await page.keyboard.press("Escape");
  await page.goto(origin + "/workbench/?view=runs&launch=new&job=" + child.id + "#training");
  await page.getByText(/The linked checkpoint is unavailable/).waitFor();
  assert.equal(await form.count(), 0, "A deleted checkpoint must not open a training form");

  // An older open form must surface a server conflict, even if its controls
  // display a plausible set of limits. The persisted queue must stay unchanged.
  await page.route("**/api/research/workspace-defaults", (route) =>
    route.fulfill({
      json: {
        ...settings,
        revision: "0".repeat(64),
        training: { ...settings.training, default_epochs: 7, max_epochs: 13 },
      },
    }),
  );
  await page.goto(origin + "/workbench/?version=" + versionId + "#training");
  form = page.locator("#training-launch");
  summary = page.getByRole("complementary", { name: "Summary" });
  assert.equal(
    await form.getByLabel("Epochs", { exact: true }).inputValue(),
    "7",
  );
  assert.equal(
    await form.getByLabel("Epochs", { exact: true }).getAttribute("max"),
    "13",
  );
  const submitted = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/training/jobs") && r.request().method() === "POST",
  );
  await summary.getByRole("button", { name: "Queue job" }).click();
  assert.equal((await submitted).status(), 409);
  await page.locator(".toast-stack").getByRole("alert").waitFor();
  assert.equal(
    (await (await page.request.get(origin + "/api/training/jobs")).json()).jobs
      .length,
    2,
  );
  await page.unroute("**/api/research/workspace-defaults");
  // A new split plan needs a seed in range that differs from the current split's seed. The new version keeps the
  // declared capture session (read-only), takes its labels from the open version, draws a new plan with the same
  // session group, and leaves the open version's digest and plan unchanged.
  await page.goto(origin + "/workbench/?version=" + versionId + "#data");
  await detail.getByRole("button",{name:"Version details"}).click();
  await page.getByRole("dialog").getByRole("button",{name:"New version"}).click();
  await choose(splitSelector,"new");
  const saveVersion = builder.getByRole("button",{name:"Save version"});
  assert.ok(await saveVersion.isDisabled());
  await seedInput.fill("2147483648");
  assert.ok(await saveVersion.isDisabled());
  await seedInput.fill(String(secondVersion.split_policy.seed));
  assert.ok(await saveVersion.isDisabled());
  await seedInput.fill("29");
  const newGroup = builder.getByLabel("Capture session for "+ids["isaac-grasp"]);
  assert.equal(await newGroup.inputValue(),sessionLabel);
  assert.ok(await newGroup.evaluate(el => el.readOnly));
  const resplit = waitForDataset();
  await saveVersion.click();
  const resampled = await resplit;
  assert.equal(resampled.status(),201,await resampled.text());
  const resampleBody = resampled.request().postDataJSON();
  assert.equal(resampleBody.labels_from,versionId);
  assert.equal(resampleBody.split_from,undefined);
  assert.equal(resampleBody.split_seed,29);
  assert.equal(resampleBody.split_groups[ids["isaac-grasp"]],sessionLabel);
  const freshVersion = await resampled.json();
  assert.equal(freshVersion.split_policy.seed,29);
  assert.notEqual(freshVersion.split_policy.plan_id,secondVersion.split_policy.plan_id);
  // The manifest's source entry for the Isaac grasp run.
  const sourceFor = manifest => manifest.sources.find(s => s.run_id === ids["isaac-grasp"]);
  assert.equal(sourceFor(freshVersion).group_label,sessionLabel);
  assert.equal(sourceFor(freshVersion).group_origin,"declared_session");
  assert.equal(sourceFor(freshVersion).split_group,sourceFor(secondVersion).split_group);
  const previous = await (await page.request.get(versionUrl)).json();
  assert.equal(previous.digest, secondVersion.digest);
  assert.equal(previous.split_policy.plan_id,secondVersion.split_policy.plan_id);
  // A link to a missing dataset version says so on Training and on Datasets, and opens neither a form nor a detail.
  await page.goto(origin + "/workbench/?version=ds-missing#training");
  await page
    .getByRole("alert")
    .filter({ hasText: /linked dataset version is unavailable/ })
    .waitFor();
  assert.equal(await page.locator("#training-launch").count(), 0);
  await page.goto(origin + "/workbench/?version=ds-missing#data");
  await page.getByRole("alert").first().waitFor();
  assert.equal(
    await page.getByRole("article", { name: "Dataset details" }).count(),
    0,
  );
  assert.deepEqual(errors, []);
  console.log(
    "Passed data version, lineage, export, training, checkpoint and fine-tuning browser checks",
  );
} catch (failure) {
  // FAILURE_SHOT=path keeps a picture of the page at the failing step.
  if (process.env.FAILURE_SHOT && page) await page.screenshot({ path: process.env.FAILURE_SHOT, fullPage: true }).catch(() => {});
  throw failure;
} finally {
  await browser.close();
}
