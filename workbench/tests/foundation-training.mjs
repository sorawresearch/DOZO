// Drive the stage-specific launch workflow against an isolated training registry.
import assert from "node:assert/strict";
import { choices, choose, selectedValue } from "./controls.mjs";

async function checkFoundationLayout(page) {
  for (const [width, height, stacked] of [[2560, 1250, false], [1180, 840, false], [900, 800, true], [390, 844, true]]) {
    await page.setViewportSize({ width, height });
    const { main, title, model, recipe, readiness, releases, overflow } = await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
      const box = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      return {
        main: box(".app-main"), title: box(".tr-header .page-title"), model: box("#foundation-model"),
        recipe: box('[aria-label="Foundation recipe"]'), readiness: box('[aria-label="Foundation run readiness"]'),
        releases: box('[aria-label="Models awaiting a training release"]'),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    const aligned = (a, b) => assert.ok(Math.abs(a - b) < 1, `At ${width}px, expected ${a} to align with ${b}`);
    assert.equal(overflow, 0, `Foundation page overflows at ${width}px`);
    aligned(title.left, recipe.left);
    aligned(model.right, readiness.right);
    aligned(releases.left, recipe.left);
    aligned(releases.right, readiness.right);
    aligned(releases.left - main.left, main.right - releases.right);
    assert.ok(releases.top > Math.max(recipe.bottom, readiness.bottom));
    if (stacked) {
      aligned(recipe.left, readiness.left);
      aligned(recipe.right, readiness.right);
      assert.ok(readiness.top > recipe.bottom);
    } else {
      aligned(recipe.top, readiness.top);
      assert.ok(recipe.right < readiness.left && recipe.width > readiness.width);
      assert.ok(recipe.width + readiness.width > main.width * 0.75, "Use the wide workspace for both panels");
    }
  }
}

export async function checkFoundationTraining(browser, { origin, profile, research }) {
  // Read real registrations and their live preflight before testing submission with a
  // disposable two-GPU fixture. The empty workspace cannot launch native training.
  const official = await browser.newPage();
  try {
    await official.goto(origin + "/workbench/?view=foundation#training");
    const model = official.getByRole("combobox", { name: "Model", exact: true });
    const finetuning = (await choices(model)).map(item => item.value);
    for (const id of ["xiaomi-robotics-1", "molmoact2", "pi05"]) assert.ok(finetuning.includes(id));
    assert.ok(!finetuning.includes("wall-oss-1"));
    await choose(model, "pi05");
    await official.waitForURL(url => url.searchParams.get("model") === "pi05");
    await official.reload();
    await official.getByRole("heading", { name: "π0.5", exact: true }).waitFor();
    await official.getByRole("complementary", { name: "Foundation run readiness" }).getByText("Dataset contract", { exact: true }).waitFor();
    assert.ok(await official.getByRole("button", { name: "Start fine-tuning" }).isDisabled());
    await official.getByRole("button", { name: "Pre-training", exact: true }).click();
    const pretraining = (await choices(model)).map(item => item.value);
    assert.ok(pretraining.includes("molmoact2"));
    assert.ok(["xiaomi-robotics-1", "pi05", "wall-oss-1"].every(id => !pretraining.includes(id)));
    await official.goto(origin + "/workbench/?view=foundation&stage=pretrain&model=molmoact2#training");
    await official.getByRole("heading", { name: "MolmoAct 2", exact: true }).waitFor();
    await official.getByRole("complementary", { name: "Foundation run readiness" }).getByText("Dataset contract", { exact: true }).waitFor();
    const release = official.getByRole("region", { name: "Models awaiting a training release" });
    await release.getByRole("link", { name: "Official WALL-OSS-1.0 release" }).waitFor();
    await checkFoundationLayout(official);
    await release.getByText("Related official releases").click();
    await release.getByRole("link", { name: "WALL-OSS-1.0-Lite RoboDojo task checkpoint" }).waitFor();
  } finally {
    await official.close();
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(9000);
  const revision = "foundation-fixture-v1";
  const submittedId = "vla-" + "3".repeat(32);
  const dataId = "mini-reach";
  const source = { url: "https://github.com/allenai/molmoact2", revision: "a".repeat(40), license: "Apache-2.0" };
  const pretrain = { description: "Learn a base policy.", inputs: "Action-token trajectories", hardware: "Two GPUs", min_memory_gib: 16, weight: "base", job_parameters: ["steps"], sample_settings: { steps: 3 }, settings_help: { steps: "Optimizer updates" } };
  const finetune = { ...pretrain, hardware: "One GPU", description: "Adapt a released checkpoint." };
  const dual = {
    id: "dual", label: "Two-stage fixture", source, description: "Test policy",
    weights: [{ id: "base", url: "https://huggingface.co/allenai/MolmoAct2", repo: "fixture/base", revision: "b".repeat(40) }],
    availability_note: "", stages: { pretrain, finetune },
  };
  const fineOnly = { ...dual, id: "fine", label: "Adaptation fixture", stages: { finetune } };
  const unavailable = {
    ...dual, id: "unreleased", label: "Unreleased fixture", source: null, weights: [], stages: {},
    availability_note: "Training code has not been published.",
    references: [{ label: "Official announcement", url: "https://example.org/release" }],
    related_releases: [{ label: "Lite variant", url: "https://example.org/lite", description: "A separate model." }],
  };
  const runs = [];
  const starts = [];
  let operator = true;
  const checks = [];
  const registered = [];
  let preflightDelayed = false;
  await page.route("**/api/training/foundation/preflight?**", route => {
    const q = new URL(route.request().url()).searchParams;
    checks.push([q.get("model"), q.get("stage"), q.get("dataset")]);
    if (preflightDelayed && q.get("dataset")) return route.fulfill({status:503, json:{error:"Preflight delayed"}});
    const ready = q.get("dataset") === dataId;
    const message = ready ? "Inputs verified" : "Choose a registered dataset.";
    return route.fulfill({ json: {
      ready, message, min_gpus: q.get("stage") === "pretrain" ? 2 : 1, max_gpus: 2,
      min_memory_gib: ready ? 16 : 0, min_total_memory_gib: ready ? 26.5 : 0,
      datasets: [{ id: dataId, label: "Pinned reach data" }, { id: "missing", label: "Unavailable data" }, ...registered.map(r => ({ id: r.id, label: r.label }))],
      registered_parameters: { steps: 3 }, checks: [{ name: "Dataset", ready, message }],
    } });
  });
  await page.route("**/api/training/vla**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "POST") {
      assert.equal(req.headers()["x-dozo-vla-config"], revision);
      assert.equal(req.headers()["x-dozo-config"], research);
      assert.equal(req.headers()["x-workcell-action"], "train");
      assert.ok(operator);
      if (path.endsWith("/cancel")) {
        runs[0].state = "cancelled";
        return route.fulfill({ json: runs[0] });
      }
      const body = req.postDataJSON();
      starts.push(body);
      runs.push({ id: submittedId, state: "running", created_at: 1, updated_at: 2, kind: "foundation",
        model_id: "dual", stage: "pretrain", dataset_id: body.dataset_id, recipe: body.recipe,
        label: "Two-stage fixture", has_checkpoint: false, gpu_indices: body.gpu_indices,
        config_revision: revision, artifact_links: { "training-log": "/api/training/vla/runs/" + submittedId + "/files/training-log" },
        report: null, benchmark: null, history: [] });
      return route.fulfill({ status: 202, json: runs[0] });
    }
    if (path.endsWith("/vla")) return route.fulfill({ json: {
      ...profile, revision, operator, runs, foundation_models: [dual, fineOnly, unavailable],
      execution: { default_gpu_index: 0, ddp_available: false, default_wall_time_s: 300, max_wall_time_s: 1000,
        devices: [0, 1, 2].map(index => ({ index, name: "Fixture GPU", ready: true, memory_mib: index === 1 ? 8192 : 24576, uuid: "GPU-" + index })) },
    } });
    if (path.endsWith(submittedId)) return route.fulfill({ json: runs[0] });
    return route.fulfill({ status: 404, json: { error: "Unknown fixture run." } });
  });
  try {
    await page.goto(origin + "/workbench/?view=overview#training");
    await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Foundation models", exact: true }).click();
    await page.waitForURL(url => url.searchParams.get("view") === "foundation");
    const model = page.getByRole("combobox", { name: "Model", exact: true });
    await choose(model, "fine");
    await page.getByRole("heading", {name: "Adaptation fixture"}).waitFor();
    await page.getByRole("button", {name: "Pre-training",exact: true}).click();
    assert.equal(await selectedValue(model), "dual");
    await model.click();
    assert.equal(await page.getByRole("option").count(), 1);
    await page.keyboard.press("Escape");
    const pending = page.getByRole("region", { name: "Models awaiting a training release" });
    await pending.getByText("Training code has not been published.").waitFor();
    assert.equal(await pending.getByRole("link", { name: "Official announcement" }).getAttribute("href"), unavailable.references[0].url);
    await pending.getByText("Related official releases").click();
    assert.equal(await pending.getByRole("link", { name: "Lite variant" }).getAttribute("href"), unavailable.related_releases[0].url);
    const dataset = page.getByRole("combobox", { name: "Dataset", exact: true });
    const start = page.getByRole("button", { name: "Start pre-training" });
    assert.ok(await start.isDisabled());
    await Promise.all([page.waitForResponse(r => r.url().includes("dataset=missing")), choose(dataset, "missing")]);
    assert.ok(await start.isDisabled());
    await choose(dataset, dataId);
    await page.getByText("Inputs verified", { exact: true }).first().waitFor();
    preflightDelayed = true;
    await page.getByRole("button", {name:"Recheck"}).click();
    await page.getByText(/Showing the last recipe checks/).waitFor();
    assert.equal(await selectedValue(dataset), dataId);
    await page.getByText("Inputs verified", {exact:true}).waitFor();
    assert.ok(await start.isDisabled(), "A retained readiness reading cannot admit a job");
    preflightDelayed = false;
    await page.getByRole("button", {name:"Recheck"}).click();
    await page.getByText(/Showing the last recipe checks/).waitFor({state:"hidden"});

    // An editor registers a ready Hugging Face dataset import for this stage without leaving the page.
    const imported = { id: "c".repeat(32), kind: "dataset", state: "ready", repository: "lab/Reach_Demos", commit: "c".repeat(40) };
    await page.route("**/api/hub/imports", route => route.fulfill({ json: { can_edit: true, imports: [
      imported, { ...imported, id: "d".repeat(32), kind: "model", repository: "lab/weights" }] } }));
    await page.route("**/api/training/foundation/datasets", route => {
      assert.equal(route.request().headers()["x-dozo-config"], research);
      registered.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: { id: registered.at(-1).id, label: registered.at(-1).label, digest: "e".repeat(64) } });
    });
    await page.getByRole("button", { name: "Register a dataset" }).click();
    const register = page.getByRole("dialog", { name: "Register a dataset for Two-stage fixture" });
    assert.equal(await register.getByLabel("Dataset ID").inputValue(), "reach_demos");
    await register.getByLabel("Folder inside the import (optional)").fill("data/reach");
    await register.getByRole("button", { name: "Register dataset" }).click();
    await register.waitFor({ state: "hidden" });
    assert.deepEqual(registered, [{ model: "dual", stage: "pretrain", import_id: imported.id, folder: "data/reach", id: "reach_demos",
      label: "lab/Reach_Demos", settings: { steps: 3 } }]);
    for (let i = 0; i < 50 && await selectedValue(dataset) !== "reach_demos"; i++) await page.waitForTimeout(100);
    assert.equal(await selectedValue(dataset), "reach_demos", "the registered dataset is selected");
    await choose(dataset, dataId);
    await page.getByText("Inputs verified", { exact: true }).first().waitFor();

    await page.getByText("Official code and weights", {exact:true}).click();
    assert.equal(await page.getByRole("link", {name:"Official code"}).first().getAttribute("href"), source.url);
    assert.ok(await page.getByRole("checkbox", {name:/GPU 2/}).isChecked());
    assert.ok(await page.getByRole("checkbox", {name:/GPU 1/}).isDisabled());
    await page.getByText("Training parameters", { exact: true }).click();
    const steps = page.getByRole("spinbutton", { name: "Steps", exact: true });
    assert.equal(await steps.inputValue(), "3");
    await Promise.all([page.waitForResponse(r => {
      const value = new URL(r.url()).searchParams.get("parameters");
      return value && JSON.parse(value).steps === 2;
    }), steps.fill("2")]);
    await start.click();
    await page.waitForURL(url => url.searchParams.get("job") === submittedId);
    assert.equal(starts.length, 1);
    const { request_id, ...request } = starts[0];
    assert.match(request_id, /^[a-f0-9]{32}$/);
    assert.deepEqual(request, { kind: "foundation", recipe: "dual.pretrain", dataset_id: dataId, parameters: { steps: 2 }, gpu_indices: [0, 2], wall_time_s: 300 });
    await page.reload();
    const inspector = page.getByRole("article", {name:"VLA run details"});
    await inspector.getByRole("button", {name: "Run details", exact:true}).waitFor();
    assert.ok(await page.getByRole("button", { name: "Run benchmark", exact: true }).isDisabled());
    await inspector.getByRole("button", {name: "Run details", exact:true}).click();
    const details = page.getByRole("dialog", {name:"Run details"});
    await details.getByText(dataId, {exact:true}).waitFor();
    assert.ok((await details.getByRole("link", {name:"training-log"}).getAttribute("href")).endsWith("/files/training-log"));
    await page.keyboard.press("Escape");
    assert.equal(await inspector.getByRole("region", {name:"Task benchmarks"}).count(), 0);
    await inspector.getByRole("button", {name:"Cancel run",exact:true}).click();
    await page.getByRole("button", {name:"Confirm cancellation"}).click();
    await inspector.getByText("Cancelled", {exact:true}).waitFor();
    operator = false;
    await page.setViewportSize({width:390,height:844});
    await page.goto(origin + "/workbench/?view=foundation#training");
    await choose(dataset,dataId);
    await page.getByText("Inputs verified", {exact:true}).first().waitFor();
    assert.ok(await page.getByRole("button", {name:"Start fine-tuning"}).isDisabled());
    await page.getByText(/This recipe needs 26.5 GiB of GPU memory/).waitFor();
    assert.equal(await page.locator("html").evaluate(e => e.scrollWidth - e.clientWidth),0);
    await page.route("**/api/training/checkpoints", route => route.fulfill({ json: {
      operator: false, revision, checkpoints: [{
        id: submittedId, kind: "foundation", model_id: "dual", stage: "pretrain", label: "Native checkpoint",
        recipe: "dual.pretrain", dataset: dataId, state: "completed", digest: "a".repeat(64), bytes: 2048,
        parent_id: null, base_model: "Published base", created_at: 1, saved_at: 2, inference_available: false,
        files: [{ name: "checkpoint/weights/part.safetensors", bytes: 2048, sha256: "a".repeat(64), url: "/files/test" }],
        metrics: { train_loss: 0.041 }, benchmarks: [], purge_blocked: null,
        card: { revision: 1, tags: [], starred: false, trashed: false },
      }],
    } }));
    await page.goto(origin + "/workbench/#checkpoints");
    const checkpointList = page.getByRole("region", { name: "Checkpoint list" });
    await checkpointList.getByText("Foundation checkpoint").waitFor();
    // The checkpoint's page lists its files and training run. A checkpoint without a suite has no benchmark.
    await checkpointList.getByRole("link", { name: /^Native checkpoint/ }).click();
    await page.getByRole("link", { name: "checkpoint/weights/part.safetensors" }).waitFor();
    await page.getByRole("link", { name: "Training run " + submittedId.slice(-6) }).waitFor();
    assert.match(await page.getByRole("region", { name: "Checkpoint summary" }).innerText(), /Published base/);
    assert.equal(await page.getByRole("button", { name: /Run benchmark/ }).count(), 0);
    assert.equal(await page.getByRole("link", { name: "Fine-tune from checkpoint" }).count(), 0);
    await page.getByRole("button", { name: /^Manage Native checkpoint/ }).click();
    const checkpoint = page.getByRole("dialog");
    await checkpoint.getByRole("link", { name: "Open training run" }).waitFor();
    assert.equal(await checkpoint.getByRole("button", { name: "Run inference" }).count(), 0);
    assert.ok(checks.some(([m, s, d]) => m === "dual" && s === "pretrain" && d === dataId));
  } finally {
    await page.close();
  }
}
