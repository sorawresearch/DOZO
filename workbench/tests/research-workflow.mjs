import { choose } from "./controls.mjs";
// Browser regression against the actual dataset registry, job queue and CPU worker in a disposable deployment.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  await page.goto(
    origin +
      "/workbench/?run=" +
      encodeURIComponent(ids["isaac-grasp"]) +
      "#simulation",
  );
  await page.getByRole("link", { name: "Create dataset from run" }).click();
  let builder = page.getByRole("form", { name: "Create dataset" });
  await builder
    .getByLabel("Dataset name", { exact: true })
    .fill("Grasp calibration");
  await builder.getByLabel("Search eligible runs").fill(ids["isaac-grasp"]);
  assert.equal(await builder.getByRole("checkbox").isChecked(), true);
  const sessionLabel = "Recorded grasp session A";
  const waitForDataset = () => page.waitForResponse(r => new URL(r.url()).pathname === "/api/data/versions" && r.request().method() === "POST");
  await builder.getByLabel("Capture session for " + ids["isaac-grasp"]).fill(sessionLabel);
  const firstSaved = waitForDataset();
  await builder.getByRole("button", { name: "Save version" }).click();
  const firstVersion = await (await firstSaved).json();
  assert.equal(firstVersion.sources[0].group_label,sessionLabel);
  const detail = page.getByRole("article", { name: "Dataset details" });
  await detail.getByRole("heading", { name: "Grasp calibration" }).waitFor();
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
  await detail.getByRole("button", { name: "Version details" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "New version" })
    .click();
  builder = page.getByRole("form", { name: "Create dataset version" });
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
  await detail.getByRole("tab", { name: "Signals" }).click();
  const samples = detail.getByRole("region", { name: "Trajectory explorer" });
  await choose(samples
    .getByRole("combobox", { name: "Source run", exact: true }), ids.mujoco);
  await choose(samples
    .getByRole("combobox", { name: "Signal", exact: true }), "2");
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
  await detail.getByRole("tab", { name: "Version changes" }).click();
  await detail.getByText(ids.mujoco, { exact: true }).waitFor();
  await detail.getByRole("tab", { name: "Sources", exact: true }).click();
  await detail.getByRole("link", { name: ids.mujoco }).waitFor();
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
  await page.goto(origin + "/workbench/?version=" + versionId + "#annotation");
  await page.getByText("Loading episode labels…", {exact:true}).waitFor();
  assert.equal(await page.getByPlaceholder("Anything a reviewer should know").count(), 0);
  releaseGet();
  const labels = page.getByRole("complementary", { name: "Episode labels" });
  await labels.waitFor();
  await page.unroute(labelGet);
  await page.getByRole("button",{name:new RegExp(ids.mujoco)}).click();
  const stage = page.getByRole("region",{name:"Episode " + ids.mujoco,exact:true});
  await stage.getByRole("button",{name:"Load recorded frame"}).waitFor();
  assert.equal(await stage.locator("video").count(),0);
  assert.equal(replayReads.length,beforeAnnotation,"Automatic episode selection must show a poster without reading the recording");
  await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === replayPath && r.ok()),
    stage.getByRole("button",{name:"Play",exact:true}).click(),
  ]);
  await page.waitForFunction(() => {const v=document.querySelector(".ds-stage video");return v?.readyState>=2 && v.videoWidth>0 && v.currentTime>0;});
  await stage.getByRole("button",{name:"Pause",exact:true}).click();
  await stage.getByRole("button",{name:"Next frame"}).click();
  await page.getByRole("button",{name:new RegExp(ids["isaac-grasp"])}).click();
  await labels.getByRole("group", { name: "Outcome" }).getByRole("button", { name: "Success", exact: true }).click();
  await labels.getByRole("button", { name: "regrasp" }).click();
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
  await page.goto(origin + "/workbench/?version=" + versionId + "#data");
  const hoverVideo = detail.getByRole("button",{name:"Open pairs of episode " + ids.mujoco});
  await hoverVideo.hover();
  await hoverVideo.locator("video").evaluate(v => v.readyState >= 2 || new Promise(resolve => v.addEventListener("loadeddata", resolve, {once:true})));
  // Shorten only this disposable browser's polling interval so a real concurrent
  // save arrives while the first operator has a draft open.
  const quickPoll = route => route.fulfill({json:{...settings, ui:{...settings.ui, detail_poll_ms:350}}});
  await page.route("**/api/research/workspace-defaults", quickPoll);
  await page.goto(origin + "/workbench/#runs");
  await page.getByRole("link", {name:"Augmentation",exact:true}).click();
  await choose(page.getByRole("combobox", {name:"Dataset version"}), versionId);
  assert.equal(await page.getByRole("switch", { name: "Mirror left / right" }).isDisabled(), true);
  await page.getByRole("switch", { name: "Gaussian noise" }).click();
  async function keepRecipe(action, type) {
    const asked = page.waitForEvent("dialog", {timeout:8000}).then(async dialog => {
      assert.equal(dialog.type(), type);
      await dialog.dismiss();
    });
    await Promise.all([asked, action()]);
    assert.equal(await page.getByRole("switch", {name:"Gaussian noise"}).getAttribute("aria-checked"), "true");
    assert.equal(await page.getByRole("button", {name:"Save recipe"}).isEnabled(), true);
  }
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
  assert.equal(recipe.training.applied, false);
  assert.match(recipe.training.reason, /Scene Studio/);
  await page.getByText(recipe.training.reason, { exact: true }).waitFor();
  await page.getByText(recipe.save_as_version.reason, { exact: true }).waitFor();
  assert.equal(await page.getByRole("radio", { name: /At training time/i }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Train on source dataset" }).count(), 1);
  await noise.click();
  const discardRecipe = page.waitForEvent("dialog").then(async prompt => {
    assert.match(prompt.message(), /unsaved recipe/i);
    await prompt.accept();
  });
  await Promise.all([discardRecipe, page.getByRole("link", {name:"Run history", exact:true}).first().click()]);
  await page.getByRole("heading", {name:"Run history",exact:true}).waitFor();
  const restored = await (await page.request.get(versionUrl + "/augmentation")).json();
  assert.equal(restored.saved.recipe.image.noise.enabled, true);
  await page.goto(origin + "/workbench/?version=" + versionId + "#data");
  await detail.getByRole("link", { name: "Train on this version" }).click();
  // Training opens on its launch page with the version selected.
  let form = page.locator("#training-launch");
  let summary = page.getByRole("complementary", { name: "Summary" });
  await page.getByRole("heading", { name: "New training job" }).waitFor();
  assert.equal(
    await form.getByLabel("Epochs", { exact: true }).inputValue(),
    String(settings.training.default_epochs),
  );
  assert.equal(
    await form.getByLabel("Learning rate").inputValue(),
    String(settings.training.default_learning_rate),
  );
  await form.getByLabel("Epochs", { exact: true }).fill("3");
  const [admission] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + "/api/training/jobs" && r.request().method() === "POST"),
    summary.getByRole("button", {name:"Queue job"}).click(),
  ]);
  const admitted = await admission.json();
  assert.equal(admission.status(), 202, JSON.stringify(admitted));
  assert.equal(admitted.version_id, versionId);
  assert.equal(admitted.epochs, 3);
  const job = page.getByRole("article", { name: "Job details" });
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
    } catch (e) {
      const registry = await page.request.get(origin + "/api/training/jobs", {timeout:2000})
        .then(response => response.json()).catch(reason => ({health:String(reason)}));
      throw Error(JSON.stringify({id:submission.id,state:terminal?.state,epoch:terminal?.epoch,error:terminal?.error,
        worker:registry.health,url:page.url(),pageErrors:errors,
        screen:(await page.locator("body").innerText()).slice(-1600)}), {cause:e});
    }
  };
  await verifyComplete(admitted, "CPU");
  const attemptLog = job.locator('section[aria-label="Log"]');
  await attemptLog.getByText(/completed · attempt 1 · epoch/).waitFor();
  await attemptLog.getByText(/claimed · attempt 1 · epoch 0/).waitFor();
  await job.getByRole("img", { name: /Epoch loss/ }).waitFor();
  const legend = job.getByRole("button", {
    name: "Training loss",
    exact: true,
  });
  await legend.click();
  assert.equal(await legend.getAttribute("aria-pressed"), "false");
  await legend.click();
  await job.getByRole("button", { name: "Run details" }).click();
  const ckpt = await page
    .getByRole("dialog", { name: "Run details" })
    .getByRole("link", { name: "Download checkpoint" })
    .getAttribute("href");
  assert.equal(
    (await page.request.get(new URL(ckpt, origin).href)).status(),
    200,
  );
  await page.keyboard.press("Escape");
  await job.getByRole("button", { name: "Fine-tune", exact: true }).click();
  form = page.locator("#training-launch");
  summary = page.getByRole("complementary", { name: "Summary" });
  assert.equal(
    await form
      .getByRole("group", { name: "Parent checkpoint" })
      .locator("input:checked")
      .count(),
    1,
  );
  assert.equal(
    await form.getByLabel("Learning rate").inputValue(),
    String(settings.training.finetune_learning_rate),
  );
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
  assert.ok(
    await page.getByRole("searchbox", { name: "Find a job" }).isVisible(),
  );
  await page.getByRole("button", { name: "Recipes", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Recipe catalog" })
    .getByText("Measured-state dynamics", { exact: true })
    .waitFor();
  await page.keyboard.press("Escape");

  // Manage the disposable worker's checkpoint weights through the deployed UI.
  await page.goto(origin + "/workbench/#checkpoints");
  const checkpointList = page.getByRole("region", { name: "Checkpoint list" });
  await checkpointList.getByRole("button", { name: /^Manage / }).first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  // All columns stay reachable by scrolling the table, with the page itself stationary.
  const tableScroll = checkpointList.locator(".table-scroll");
  const scrollLeft = await tableScroll.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft;
  });
  assert.ok(scrollLeft > 0);
  const lastColumn = await checkpointList.getByRole("columnheader", { name: "Details" }).boundingBox();
  assert.ok(lastColumn && lastColumn.x >= 0 && lastColumn.x + lastColumn.width <= 390);
  await page.setViewportSize({ width: 1500, height: 1000 });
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
  const manage = async id => {
    await page.getByRole("button", {name:new RegExp("Manage .*" + id.slice(-6))}).click();
    return page.getByRole("dialog");
  };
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

  await inference.getByRole("button", {name:"Close", exact:true}).click();
  assert.equal(await card.getByLabel("Checkpoint tags").inputValue(), "baseline, checked");
  await card.getByLabel("Favorite checkpoint").check();
  await page.keyboard.press("Escape");
  await card.getByRole("button", {name:"Keep editing"}).click();
  await card.getByRole("button", {name:"Save labels"}).click();
  await card.waitFor({state:"hidden"});
  await page.reload();
  await choose(page.getByLabel("Checkpoint collection"), "favorites");
  await choose(page.getByLabel("Filter by tag"), "baseline");
  assert.equal(await page.getByRole("button", {name:/^Manage /}).count(),1);
  card = await manage(parentId);
  await card.getByRole("button", {name:"Move to Trash"}).click();
  await card.getByRole("button", {name:"Confirm Trash"}).click();
  await card.waitFor({state:"hidden"});
  await choose(page.getByLabel("Checkpoint collection"), "trash");
  card = await manage(parentId);
  assert.equal(await card.getByRole("button", {name:"Delete weights permanently"}).isDisabled(),true);
  await card.getByRole("button", {name:"Restore checkpoint"}).click();
  await card.waitFor({state:"hidden"});
  await choose(page.getByLabel("Filter by tag"), "");
  await choose(page.getByLabel("Checkpoint collection"), "active");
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
  card=await manage(child.id);
  assert.ok((await card.innerText()).includes("logical bytes removed"));
  assert.equal(await card.getByRole("button",{name:"Restore checkpoint"}).count(),0);
  const tomb = (await catalog()).find(r=>r.id===child.id);
  assert.equal(tomb.card.removed_bytes,child.bytes);
  assert.equal(tomb.bytes,0);
  assert.deepEqual(tomb.metrics,child.metrics);
  await page.keyboard.press("Escape");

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
  await summary.getByRole("alert").waitFor();
  assert.equal(
    (await (await page.request.get(origin + "/api/training/jobs")).json()).jobs
      .length,
    2,
  );
  await page.unroute("**/api/research/workspace-defaults");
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
  const sourceFor = manifest => manifest.sources.find(s => s.run_id === ids["isaac-grasp"]);
  assert.equal(sourceFor(freshVersion).group_label,sessionLabel);
  assert.equal(sourceFor(freshVersion).group_origin,"declared_session");
  assert.equal(sourceFor(freshVersion).split_group,sourceFor(secondVersion).split_group);
  const previous = await (await page.request.get(versionUrl)).json();
  assert.equal(previous.digest, secondVersion.digest);
  assert.equal(previous.split_policy.plan_id,secondVersion.split_policy.plan_id);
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
