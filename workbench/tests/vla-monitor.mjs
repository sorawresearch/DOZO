// Training runs, task benchmarks and comparisons of VLA checkpoints as a researcher reads and starts them: runtime
// readiness and the recipe catalog, recipe choice by dataset channel, the metrics panel (expand, time axis, hide,
// reorder by drag), benchmark suites with replays, benchmark and fine-tune submissions with GPU, DDP and wall-time
// choices, cancellation, suite summaries that never claim a winner from partial results, CSV export, guarded MAE
// comparisons, cold paired replays and running native evaluations. It also runs foundation-training.mjs,
// rollout-camera.mjs and training-reader.mjs. Every /api/training/vla read and write is intercepted with the fixture
// runs below, so nothing reaches the real queue; the recorded POST bodies are checked instead.
// Run by simulation_fixture.py.
import { choose, selectedValue } from "./controls.mjs";
// Browser contract tests on a disposable server. Route interception keeps fixture runs off the real compute queue.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { checkRolloutCamera } from "./rollout-camera.mjs";
import { chromium } from "playwright-core";
import { checkFoundationTraining } from "./foundation-training.mjs";
import { checkTrainingReader } from "./training-reader.mjs";
const { origin } = JSON.parse(process.argv[2]);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
  });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const profile = await (
    await page.request.get(origin + "/api/training/vla")
  ).json();
  const settings = await (await page.request.get(origin + "/api/research/config")).json();
  const research = settings.revision;
  await checkFoundationTraining(browser, { origin, profile, research });
  // Fixture runs: a fine-tune parent, an OpenVLA comparison, and a simulation and an offline benchmark of the parent.
  const revision = "test-vla-revision";
  const parent = "vla-" + "a".repeat(32),
    comparison = "vla-" + "e".repeat(32),
    simulation = "vla-" + "b".repeat(32),
    offline = "vla-" + "c".repeat(32),
    submitted = "vla-" + "d".repeat(32);
  const ids = [parent, comparison, simulation, offline];
  const runs = {};
  const train = profile.recipes[0],
    sim = profile.suites.find((s) => s.kind === "simulation"),
    held = profile.suites.find((s) => s.kind === "offline");
  for (const [id, suite] of [
    [parent, null],
    [simulation, sim],
    [offline, held],
  ]) {
    runs[id] = {
      id,
      kind: suite ? "benchmark" : "finetune",
      label: suite?.label || train.label,
      state: "completed",
      created_at: 100,
      updated_at: 101,
      recipe: suite ? null : train.id,
      suite: suite?.id || null,
      parent_id: suite ? parent : null,
      has_checkpoint: !suite,
      history: [],
      report: null,
      benchmark: null,
      artifact_links: {},
    };
  }
  runs[parent].history = [1, 2, 3].map((step) => ({
    step,
    elapsed_s: 0.5 * step,
    train_loss: 1 / step,
    token_accuracy: step / 4,
    action_mae: 1 / (step + 3),
    peak_vram_gib: 12,
  }));
  runs[parent].report = {
    evaluation: {
      base: {
        samples: 3,
        valid_samples: 3,
        token_accuracy: 0.2,
        action_mae: 0.4,
        per_axis_mae: Array(7).fill(0.4),
      },
      adapted: {
        samples: 3,
        valid_samples: 3,
        token_accuracy: 0.3,
        action_mae: 0.35,
        per_axis_mae: Array(7).fill(0.35),
      },
    },
  };
  const task = {
    id: "known",
    label: "Place the bowl on the plate",
    planned_episodes: 2,
    episodes: 1,
    samples: 9,
    successes: 0,
    errors: 1,
    metrics: { success_rate: 0, mean_episode_steps: 9, mean_inference_ms: 150 },
    trials: [
      {
        initial_state: 49,
        status: "scored",
        success: false,
        steps: 9,
        termination: "horizon",
        replay: "replays/task-0-init-49.mp4",
      },
    ],
  };
  runs[simulation].benchmark = {
    ...task,
    label: sim.label,
    suite: sim.id,
    kind: "simulation",
    tasks: [task],
  };
  runs[simulation].artifact_links = {
    "replays/task-0-init-49.mp4":
      "/api/training/vla/runs/" +
      simulation +
      "/files/replays/task-0-init-49.mp4",
  };
  const paired = {
    ...task,
    metrics: {
      token_accuracy: 0.25,
      translation_rmse: 0.52,
      rotation_rmse: 0.32,
      gripper_accuracy: 0,
      valid_action_fraction: 1,
    },
    base_metrics: { token_accuracy: 0.2, translation_rmse: 0.6 },
  };
  runs[offline].benchmark = {
    ...paired,
    label: held.label,
    suite: held.id,
    kind: "offline",
    description: held.description,
    tasks: [paired],
  };
  runs[parent].created_at = Date.now() / 1000 + 1;
  runs[comparison] = {
    ...runs[parent],
    id: comparison,
    label: "OpenVLA comparison fixture",
    created_at: runs[parent].created_at - 60,
    // Two isolated measurements on an independent time axis. The second
    // recorded time also has an empty reading, which must not erase it.
    history: Array.from({ length: 20 }, (_, i) => ({
      step: i + 1,
      elapsed_s: i === 4 ? 1.8 : 0.3 + i * 0.5,
      train_loss: i === 0 ? 7.5 : i === 3 ? 5.5 : null,
      token_accuracy: i === 3 ? 0.5 : null,
    })),
  };
  runs[simulation].created_at = runs[parent].created_at + 2;
  runs[offline].created_at = runs[parent].created_at + 3;
  // Switches the tests flip: publish the parent's checkpoint, fail one comparison read, and mark the runtime ready.
  let publishCheckpoint = false, failComparisonOnce = false, runtimeReady = false;
  const missing = { ready: false, message: "OpenVLA base weight manifest missing." };
  const missingLibero = { ready: false, message: missing.message + " Configured LIBERO demonstrations missing." };
  const requests = [];
  // The intercepted VLA API: POSTs must carry the research and VLA revisions and the train action, and are recorded;
  // the catalog read reflects the switches above; per-run reads answer from `runs`.
  await page.route("**/api/training/vla**", async (route) => {
    const req = route.request(),
      parts = new URL(req.url()).pathname.split("/");
    if (req.method() === "POST") {
      assert.equal(req.headers()["x-dozo-config"], research);
      assert.equal(req.headers()["x-dozo-vla-config"], revision);
      assert.equal(req.headers()["x-workcell-action"], "train");
      requests.push(req.postDataJSON());
      if (parts.at(-1) === "cancel") {
        runs[submitted].state = "cancelled";
        return route.fulfill({ json: runs[submitted] });
      }
      runs[submitted] = {
        ...runs[parent],
        id: submitted,
        state: "starting",
        kind: req.postDataJSON().kind,
        has_checkpoint: false,
        history: [],
        report: null,
      };
      if (!ids.includes(submitted)) ids.push(submitted);
      return route.fulfill({ status: 202, json: runs[submitted] });
    }
    if (parts.length === 4)
      return route.fulfill({
        json: {
          ...profile,
          execution: { ddp_available:true, default_gpu_index:0, default_wall_time_s:3600, max_wall_time_s:86400,
            devices:[0,2].map(i => ({index:i,uuid:"GPU-fixture-"+i,name:"Fixture CUDA",ready:true,memory_mib:24576})) },
          // The disposable local node has no weights. This fixture supplies the
          // GPU trainer, so its recipe and its node must both report ready.
          recipes: profile.recipes.map(recipe => !runtimeReady
            ? {...recipe, readiness: recipe.id === train.id ? missingLibero : missing}
            : recipe.id === train.id ? {...recipe, readiness: {ready:true, message:"Fixture GPU ready"}} : recipe),
          revision,
          operator: true,
          runs: ids.map((i) =>
            i === parent && !publishCheckpoint
              ? { ...runs[i], state: "running", has_checkpoint: false }
              : runs[i],
          ),
          readiness: runtimeReady ? { ready: true, message: "Ready" } : missing,
        },
      });
    if (parts[5] === comparison && failComparisonOnce) {
      failComparisonOnce = false;
      return route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } });
    }
    return route.fulfill({ json: runs[parts[5]] || {} });
  });
  // Until the runtime is ready, the catalog names each missing input and links to the setup guide, and fine-tuning
  // cannot start.
  await page.goto(origin + "/workbench/?view=runs#training");
  await page.getByRole("group", {name:"Compute status"}).getByText(/CUDA GPU available.*manifest missing/).waitFor();
  await page.getByRole("button", {name:"Recipes", exact:true}).click();
  const catalog = page.getByRole("dialog", {name:"Recipe catalog"});
  await catalog.getByText(missingLibero.message, {exact:true}).waitFor();
  await catalog.getByText(/Simulation Computer administrator/).waitFor();
  assert.match(await catalog.getByRole("link", {name:"Training setup guide"}).getAttribute("href"), /^\/docs\/en\/training\.html#/);
  await page.goto(origin + "/workbench/?launch=scene#training");
  const recipeCards = page.getByRole("radiogroup", {name:"Training recipe"});
  await recipeCards.getByText(missingLibero.message, {exact:true}).waitFor();
  assert.equal(await recipeCards.getByText(missing.message, {exact:true}).count(), 2);
  assert.ok(await page.getByRole("button", {name:"Start fine-tuning"}).isDisabled());
  runtimeReady = true;
  // A ready GPU must not override the workspace's numerical recipe or supply a fallback.
  const versionsUrl = origin + "/api/data/versions";
  const defaultsUrl = origin + "/api/research/workspace-defaults";
  const version = {name:"Joint recordings", version:1, id:"joint", channel:"robodojo-joint-control-v1", splits:{train:12, validation:4}};
  const grasp = {...version, id:"grasp", name:"Grasp recordings", channel:"grasp-telemetry-v1"};
  await page.route(versionsUrl, route => route.fulfill({json:{versions:[version, grasp]}}));
  await page.route(defaultsUrl, route => route.fulfill({json:{
    ...settings, training:{...settings.training, default_recipe:"joint-control-linear"},
  }}));
  await page.goto(origin + "/workbench/?view=runs&launch=new#training");
  const selectedRecipe = recipeCards.getByRole("radio", {checked:true});
  assert.equal(await selectedRecipe.inputValue(), "joint-control-linear");
  const datasetPicker = page.getByRole("region", {name:"Dataset version"}).getByRole("combobox");
  await choose(datasetPicker, grasp.id);
  assert.equal(await selectedRecipe.count(), 0);
  assert.ok(await page.getByRole("button", {name:"Start training", exact:true}).isDisabled());
  await choose(datasetPicker, version.id);
  assert.equal(await selectedRecipe.inputValue(), "joint-control-linear");
  await page.goto(origin + "/workbench/?version=" + grasp.id + "#training");
  await recipeCards.waitFor();
  assert.equal(await selectedValue(datasetPicker), grasp.id);
  assert.equal(await selectedRecipe.count(), 0);
  assert.ok(await page.getByRole("button", {name:"Start training", exact:true}).isDisabled());
  const jobsUrl = origin + "/api/training/jobs";
  const jobs = await (await page.request.get(jobsUrl)).json();
  await page.route(jobsUrl, route => route.fulfill({json:{
    ...jobs, recipes:jobs.recipes.map(r => r.channel === version.channel ? {...r, available:false} : r),
  }}));
  await page.goto(origin + "/workbench/?view=runs&launch=new#training");
  await recipeCards.waitFor();
  assert.equal(await selectedRecipe.count(), 0);
  assert.ok(await page.getByRole("button", {name:"Start training", exact:true}).isDisabled());
  await page.unroute(jobsUrl);
  await page.unroute(defaultsUrl);
  await page.unroute(versionsUrl);
  await checkRolloutCamera(page, { origin, runs, simulation });
  await checkTrainingReader(page, { origin, parent, comparison, sim, held });
  assert.deepEqual(requests, []);
  // Run benchmark appears only once the parent has a published checkpoint.
  await page.goto(origin + "/workbench/?view=runs#training");
  const resultsPanel = page.getByRole("region", {
    name: "Task benchmarks",
    exact: true,
  });
  await resultsPanel.waitFor();
  assert.equal(
    await resultsPanel
      .getByRole("button", { name: "Run benchmark", exact: true })
      .count(),
    0,
  );
  publishCheckpoint = true;
  await resultsPanel
    .getByRole("button", { name: "Run benchmark", exact: true })
    .waitFor();
  // The metrics panel: expand to a dialog, switch to the elapsed-time axis, hide and restore a chart, reorder charts.
  await page.goto(origin + "/workbench/?job=" + parent + "#training");
  const metrics = page.getByRole("region", {
    name: "Training metrics",
    exact: true,
  });
  await metrics
    .getByRole("button", { name: "Expand Training loss", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Training loss" })
    .getByRole("img")
    .locator("svg")
    .waitFor();
  await page.keyboard.press("Escape");
  await metrics.getByRole("button", { name: "Time", exact: true }).click();
  await metrics
    .getByRole("img", { name: /Training loss.+elapsed time/ })
    .locator("svg")
    .waitFor();
  await metrics
    .getByRole("button", { name: "Hide Training loss", exact: true })
    .click();
  assert.equal(
    await metrics.getByRole("button", { name: "Expand Training loss" }).count(),
    0,
  );
  await metrics
    .getByRole("button", { name: "Customize metric charts" })
    .click();
  await page
    .getByRole("checkbox", { name: "Training loss", exact: true })
    .check();
  await page
    .getByRole("button", { name: "Move Action token accuracy up" })
    .click();
  await page.keyboard.press("Escape");
  await metrics.getByRole("button", { name: "Expand Training loss" }).waitFor();
  const cards = metrics.locator(".tl-chart");
  const ordered = await cards.locator("h3").allTextContents();
  // Scroll before pressing the handle. Scrolling a partially visible target during pointerdown cancels native drag.
  await cards.nth(1).scrollIntoViewIfNeeded();
  assert.ok(await cards.locator(".tl-drag").evaluateAll(headings =>
    headings.every(el => el.scrollWidth <= el.clientWidth + 1)), "Metric paths fit beside the chart controls");
  await cards.nth(0).locator(".tl-drag").dragTo(cards.nth(1));
  const moved = await cards.locator("h3").allTextContents();
  assert.deepEqual(moved.slice(0, 2), [ordered[1], ordered[0]]);
  await metrics.getByRole("button", { name: "Hide Training metrics" }).click();
  await page.getByRole("button", { name: "Panels", exact: true }).click();
  await page
    .getByRole("checkbox", { name: "Training metrics", exact: true })
    .check();
  await page.keyboard.press("Escape");
  await metrics.waitFor();
  // The muted baseline row of the action evaluation is laid out as a table row, not as a per-dimension grid row.
  const actionEvaluation = page.getByRole("region", { name: "Action evaluation", exact: true });
  const baseRow = actionEvaluation.getByRole("row")
    .filter({ has: page.getByRole("rowheader", { name: "Base", exact: true }) });
  assert.deepEqual(await baseRow.evaluate(row => [getComputedStyle(row).display, row.cells.length]), ["table-row", 5]);
  // Latest loss and Peak VRAM read the newest row that logged each value; the comparison's last row logged neither.
  runs[comparison].history[2].peak_vram_gib = 9.5;
  await page.goto(origin + "/workbench/?job=" + comparison + "#training");
  const fact = (label) => page.locator(".tl-facts > div")
    .filter({ has: page.getByText(label, { exact: true }) }).locator(".stat-value");
  await fact("Latest loss").getByText("5.5", { exact: true }).waitFor();
  assert.equal(await fact("Peak VRAM").innerText(), "9.5 GiB");
  delete runs[comparison].history[2].peak_vram_gib;
  // A benchmark's error line stays at the top of its newest-first log.
  runs[simulation].error = "Fixture benchmark stopped";
  await page.goto(origin + "/workbench/?job=" + simulation + "#training");
  const benchmarkLog = page.getByRole("region", { name: "Log", exact: true }).locator("pre");
  await benchmarkLog.getByText(/initial state 49/).waitFor();
  assert.equal((await benchmarkLog.innerText()).split("\n")[0], "Fixture benchmark stopped");
  delete runs[simulation].error;
  await page.goto(origin + "/workbench/?job=" + parent + "#training");
  await metrics.waitFor();
  // Benchmark suites: a simulation task offers its replays; an offline task shows its own metrics and description
  // without a task-success figure.
  const benchmarks = page.getByRole("region", {
    name: "Task benchmarks",
    exact: true,
  });
  await choose(benchmarks
    .getByRole("combobox", { name: "Suite", exact: true }), sim.id);
  await benchmarks.getByRole("button", { name: task.label }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^Replay initial state/ })
    .click();
  await page.getByRole("dialog").locator("video").waitFor();
  await page.keyboard.press("Escape");
  await choose(benchmarks
    .getByRole("combobox", { name: "Suite", exact: true }), held.id);
  await benchmarks.getByRole("button", { name: task.label }).click();
  const detail = page.getByRole("dialog");
  await detail.getByText("Translation RMSE", { exact: true }).waitFor();
  await detail.getByText(held.description, { exact: true }).waitFor();
  assert.equal(
    await detail.getByText("Task success", { exact: true }).count(),
    0,
  );
  await page.keyboard.press("Escape");
  // Run benchmark defaults to the suite on screen and submits one request with a fresh request ID, then cancels.
  await benchmarks
    .getByRole("button", { name: "Run benchmark", exact: true })
    .click();
  let launcher = page.getByRole("dialog", { name: "Run task benchmark" });
  assert.equal(
    await selectedValue(launcher
      .getByRole("combobox", { name: "Benchmark suite", exact: true })),
    held.id,
  );
  await launcher.getByRole("button", { name: "Start benchmark" }).click();
  await page.waitForURL(
    (url) =>
      url.hash === "#training" && url.searchParams.get("job") === submitted,
  );
  const { request_id: benchmarkKey, ...benchmarkRequest } = requests.pop();
  assert.match(benchmarkKey, /^[a-f0-9]{32}$/);
  assert.deepEqual(benchmarkRequest, {
    kind: "benchmark",
    suite: held.id,
    parent_id: parent, gpu_indices:[0], wall_time_s:3600,
  });
  await page.getByRole("button", { name: "Cancel run", exact: true }).click();
  await page.getByRole("button", { name: "Confirm cancellation" }).click();
  await page
    .getByRole("article", { name: "VLA run details" })
    .getByText("Cancelled", { exact: true })
    .waitFor();
  // A workspace without saved numerical data still supports an explicit GPU choice.
  await page.route(versionsUrl, route => route.fulfill({json:{versions:[]}}));
  await page.reload();
  await page
    .getByRole("button", { name: "New training run", exact: true })
    .click();
  await page.waitForURL(
    (url) => url.hash === "#training" && url.searchParams.get("launch") === "new",
  );
  await recipeCards.waitFor();
  assert.equal(await selectedRecipe.count(), 0);
  assert.ok(await page.getByRole("button", {name:"Start training", exact:true}).isDisabled());
  await page.getByRole("link", {name:"Create a dataset version"}).waitFor();
  // A recipe card opens the fine-tune form; the chosen GPU, DDP mode and wall time reach the request, with its own
  // request ID. The run page fits a phone width.
  await recipeCards.getByText(train.id, {exact:true}).click();
  await page
    .getByRole("heading", { name: "Fine-tune OpenVLA", level: 1 })
    .waitFor();
  assert.equal(await selectedRecipe.inputValue(), train.id);
  await page.unroute(versionsUrl);
  await choose(page.getByRole("combobox", {name:"GPU device"}), "2");
  await choose(page.getByRole("combobox", {name:"Execution mode"}), "ddp");
  await page.getByLabel("Wall time limit (seconds)").fill("480");
  assert.equal(await page.getByRole("checkbox", {name:/GPU 2/}).isChecked(), true);
  await page.getByRole("button", { name: "Start fine-tuning" }).click();
  await page.getByRole("button", { name: "Cancel run", exact: true }).waitFor();
  const { request_id: trainingKey, ...trainingRequest } = requests.pop();
  assert.match(trainingKey, /^[a-f0-9]{32}$/);
  assert.notEqual(trainingKey, benchmarkKey);
  assert.deepEqual(trainingRequest, { kind: "finetune", recipe: train.id, gpu_indices:[0,2], wall_time_s:480 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/workbench/?job=" + parent + "#training");
  await metrics.getByRole("button", { name: "Expand Training loss" }).waitFor();
  assert.equal(
    await page
      .locator("html")
      .evaluate((el) => el.scrollWidth - el.clientWidth),
    0,
  );
  // Partial attempts remain visible in the matrix, without a winner claim in the summary.
  await page.goto(origin + "/workbench/?suite=" + sim.id + "#benchmarks");
  const suiteSummary = page.getByRole("region", {name:"Suite summary"});
  await suiteSummary.getByText("Latest completed · success").waitFor();
  await suiteSummary.getByText("No complete report yet").waitFor();
  assert.equal(await suiteSummary.getByText(/Best checkpoint/).count(),0);
  Object.assign(runs[offline].benchmark, {status:"completed", episodes:2, planned_episodes:2, errors:0});
  await page.goto(origin + "/workbench/?suite=" + held.id + "#benchmarks");
  await suiteSummary.getByText("points, on the same 9 frames").waitFor();
  // While a refreshed report is being read, and when that read fails, the suite summary keeps its measured result.
  const reportPath = origin + "/api/training/vla/runs/" + offline;
  let releaseReport;
  const heldReport = new Promise(resolve => { releaseReport = resolve; });
  await page.route(reportPath, async route => {
    await heldReport;
    return route.fulfill({status:503, json:{error:"Report storage temporarily unavailable"}});
  });
  const previousSummary = await suiteSummary.innerText();
  const readingReport = page.waitForRequest(reportPath);
  const refreshReports = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("dozo:catalog-write", {detail:"/api/training/vla"})));
  runs[offline].updated_at++;
  await refreshReports();
  await readingReport;
  assert.equal(await suiteSummary.innerText(), previousSummary, "An announced revision must preserve the measured suite result");
  const missedReport = page.waitForResponse(r => r.url() === reportPath && r.status() === 503);
  releaseReport();
  await missedReport;
  await suiteSummary.getByText("points, on the same 9 frames").waitFor();
  await page.unroute(reportPath);
  runs[offline].updated_at++;
  const restoredReport = page.waitForResponse(r => r.url() === reportPath && r.ok());
  await refreshReports();
  await restoredReport;

  // Preserve the latest attempted run when it has no report. CSV identifies
  // both the fitted checkpoint and the exact evaluation, including a failed attempt.
  const failed = "vla-" + "f".repeat(32);
  runs[failed] = {...runs[offline], id:failed, parent_id:comparison, state:"failed", benchmark:null};
  ids.push(failed);
  await page.reload();
  await suiteSummary.getByText("points, on the same 9 frames").waitFor();
  const failedLink = page.getByRole("link", {name:"Benchmark · failed"});
  await failedLink.waitFor();
  assert.ok((await failedLink.getAttribute("href")).includes(failed));
  assert.equal(await page.getByText(/Not evaluated on this suite.*comparison fixture/).count(), 0);
  // Download the CSV of the suite on screen and return its text.
  async function exportCsv() {
    const download = page.waitForEvent("download");
    await page.getByRole("button",{name:"Export CSV"}).click();
    return readFile(await (await download).path(),"utf8");
  }
  const csv = await exportCsv();
  assert.ok(csv.includes("," + parent + "," + offline + ",completed,"));
  assert.ok(csv.includes("," + comparison + "," + failed + ",failed,"));
  failComparisonOnce = true;
  // A directional MAE comparison requires the same frames and action scaling.
  await page.setViewportSize({ width: 1440, height: 900 });
  const compareUrl = origin + "/workbench/?runs=" + parent + "," + comparison + "#compare";
  Object.assign(runs[parent].report, { validation_samples: 3, dataset_sha256: "1".repeat(64), normalization_sha256: "2".repeat(64) });
  runs[comparison].report = structuredClone(runs[parent].report);
  runs[comparison].report.dataset_sha256 = "3".repeat(64);
  runs[comparison].report.evaluation.adapted.action_mae = 0.125;
  const mae = page.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Normalized action MAE", exact: true }) });
  const raw = mae.getByRole("cell").last();
  await page.goto(compareUrl);
  await raw.getByText("0.125", {exact:true}).waitFor();
  await page.getByText(/Raw scores are shown for different or unverified/).waitFor();
  assert.equal(await mae.locator(".delta, .best").count(), 0);
  runs[comparison].report.dataset_sha256 = runs[parent].report.dataset_sha256;
  await page.reload();
  await mae.getByTitle("Better than the first checkpoint").waitFor();
  runs[comparison].report.evaluation.adapted.valid_samples = 2;
  await page.reload();
  await raw.getByText("0.125", {exact:true}).waitFor();
  assert.equal(await mae.locator(".delta, .best").count(), 0);
  // Two archived recordings remain cold until the operator scrubs or plays them.
  const partner = "vla-" + "8".repeat(32);
  runs[partner] = structuredClone(runs[simulation]);
  Object.assign(runs[partner], {id:partner, parent_id:comparison});
  const clip = task.trials[0].replay;
  runs[partner].artifact_links[clip] = "/api/training/vla/runs/" + partner + "/files/" + clip;
  ids.push(partner);
  const mediaReads = new Set();
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.includes("/files/replays/")) mediaReads.add(path);
  });
  const linkedUrl = new URL(compareUrl);
  linkedUrl.searchParams.set("suite", sim.id);
  await page.goto(linkedUrl.href);
  // Paired replays of the same task and start load no media until the operator scrubs; then both videos seek together.
  await page.reload();
  const pairedReplays = page.getByRole("region", {name:"Same task, same start"});
  await pairedReplays.locator("video").nth(1).waitFor();
  assert.deepEqual(await pairedReplays.locator("video").evaluateAll(list => list.map(v => v.readyState)),[0,0]);
  assert.equal(mediaReads.size, 0);
  const slider = pairedReplays.getByRole("slider",{name:"Step"});
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => {
    const list = Array.from(document.querySelectorAll(".ev-replays video"));
    return list.length === 2 && list.every(v => v.videoWidth === 16 && v.currentTime > 0)
      && Math.abs(list[0].currentTime - list[1].currentTime) < 0.05;
  });
  assert.equal(mediaReads.size,2);
  await page.reload();
  await pairedReplays.locator("video").nth(1).waitFor();
  await pairedReplays.locator("media-play-button").click();
  await page.waitForFunction(() => {
    const list = Array.from(document.querySelectorAll(".ev-replays video"));
    return list.length === 2 && list.every(v => !v.paused && v.videoWidth === 16);
  });
  // Offline evaluators publish a header before any measurements. A new attempt
  // must not inherit the preceding score, even on the same checkpoint and suite.
  const pi = profile.suites.find(s => s.headline_metric === "translation_rmse");
  const native = "vla-" + "4".repeat(32), previous = "vla-" + "5".repeat(32), active = "vla-" + "6".repeat(32);
  runs[native] = {...runs[parent], id:native, kind:"foundation", label:"Native fixture", model_id:pi.foundation_model,
    dataset_sha256:pi.eligible_training_dataset_sha256, stage:"finetune", report:null, history:[]};
  const header = {suite:pi.id, label:pi.label, kind:"offline", headline_metric:pi.headline_metric, status:"running", tasks:[]};
  const nativeTask = {id:"native", label:"Held-out frame", episodes:1, planned_episodes:1, samples:3,
    errors:0, metrics:{translation_rmse:0, rotation_rmse:0.1, gripper_accuracy:0}};
  runs[previous] = {...runs[offline], id:previous, parent_id:native, suite:pi.id, label:pi.label,
    benchmark:{...header, status:"completed", metrics:{translation_rmse:0.75}}};
  runs[active] = {...runs[previous], id:active, created_at:runs[previous].created_at + 1, state:"running", benchmark:header};
  ids.push(native, previous, active);
  // A running evaluation shows as running everywhere (summary, CSV, comparison and the all-suites chart) without
  // another attempt's score; once it completes its own score appears, including a measured 0.
  await page.goto(origin + "/workbench/?job=" + active + "#training");
  await resultsPanel.getByText("Benchmark running", {exact:true}).waitFor();
  const nativeUrl = origin + "/workbench/?suite=" + pi.id + "#benchmarks";
  await page.goto(nativeUrl);
  await suiteSummary.getByText(/No episode counts yet.*evaluating now/).waitFor();
  await page.getByRole("link", {name:"Benchmark · running"}).waitFor();
  const pendingCsv = await exportCsv();
  assert.ok(pendingCsv.startsWith("# " + pi.label + " · translation_rmse (native controller units)"));
  assert.ok(pendingCsv.includes("," + native + "," + active + ",running,\n"));
  assert.ok(!pendingCsv.includes(previous));
  const nativeCompare = origin + "/workbench/?runs=" + native + "," + parent + "&suite=" + pi.id + "#compare";
  const nativeSummary = page.getByRole("row").filter({has:page.getByRole("rowheader", {name:"Translation RMSE · " + pi.label})});
  await page.goto(nativeCompare);
  await nativeSummary.getByText("Running", {exact:true}).waitFor();
  await nativeSummary.getByText("Not run", {exact:true}).waitFor();
  const allUrl = origin + "/workbench/?suite=all#benchmarks";
  await page.goto(allUrl);
  await page.getByRole("button", {name:/Native fixture.+running, awaiting score/}).waitFor();
  await page.getByRole("button", {name:/aaaaaa.+success 0\.0%/}).waitFor();
  const mixed = await exportCsv();
  assert.ok(mixed.includes(pi.label + " · translation_rmse (native controller units)"));
  assert.ok(mixed.includes(held.label + " · token_accuracy (fraction)"));
  assert.ok(mixed.includes(sim.label + " · success_rate (fraction)"));
  assert.ok(mixed.includes(",," + active + ",running"));
  Object.assign(runs[active], {state:"completed", updated_at:runs[active].updated_at + 1,
    benchmark:{...header, ...nativeTask, status:"completed", tasks:[nativeTask]}});
  await refreshReports();
  await page.getByRole("button", {name:/Native fixture.+translation rmse 0( |$)/}).waitFor();
  const measured = await exportCsv();
  assert.ok(measured.includes(",0," + active + ",completed"));
  assert.ok(measured.includes(",0," + simulation + ",completed"));
  assert.ok(measured.includes(",," + failed + ",failed"));
  await page.goto(nativeCompare);
  await nativeSummary.getByText("0", {exact:true}).waitFor();
  assert.equal(await nativeSummary.locator(".delta, .best").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "Passed training overview, metric comparison and permalinks, desktop/mobile navigation, live simulator camera, episode replay, benchmark suites, run submission and cancellation.",
  );
} finally {
  await browser.close();
}
