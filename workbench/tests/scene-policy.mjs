import assert from "node:assert/strict";
import { choose, choices, reportGpu } from "./controls.mjs";

// A deterministic transport fixture exercises pinned model selection, GPU transitions, and training
// guards without reserving the shared GPU. The layout, controls, polling and event handlers are real.
export async function scenePolicyWorkflow(browser, origin, sceneUrl) {
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const page = await browser.newPage();
  // The fixture host has no CUDA GPU. Policy tests here run against a transport fixture.
  await reportGpu(page);
  try {
    const scene = new URL(sceneUrl).searchParams.get("scene");
    const archive = "/api/scenes/runs";
    const vla = "/api/training/vla";
    const id = (prefix, hex) => prefix + hex.repeat(32);
    const sourceId = id("scene-run-", "1");
    const testId = id("scene-run-", "2");
    const fit = id("vla-", "3");
    const newFit = id("vla-", "4");
    const baseSource = { run_id: sourceId, scene_id: scene };
    const artifacts = archive + "/" + sourceId + "/files/";
    const episodes = [
      { id: "episode_000", split: "train", frames: 16 },
      { id: "episode_001", split: "validation", frames: 8 },
    ].map((e) => ({ ...e, url: artifacts + e.id + ".npz", sha256: "d".repeat(64) }));
    const recording = {
      id: sourceId,
      scene_id: scene,
      scene_revision: scene.slice(6),
      state: "completed",
      engine: "isaac",
      mode: "demonstrate",
      created_at: 123,
      updated_at: 123,
      demonstrations: artifacts + "demonstrations",
      progress: 1,
      stage: "Complete",
      episodes,
    };
    const foreign = { ...recording, id: id("scene-run-", "5"), scene_id: "scene-" + "0".repeat(64) };
    const policy = {
      id: testId,
      scene_id: scene,
      mode: "policy",
      scene_revision: scene.slice(6),
      engine: "mujoco",
      state: "running",
      stage: "OpenVLA inference 1/4",
      checkpoint_id: fit,
      checkpoint_digest: "a".repeat(64),
      instruction: "Move left and return.",
      created_at: 234,
      updated_at: 234,
      progress: 0.25,
      latest_frame: archive + "/" + testId + "/files/frame.jpg",
      frame_revision: "1",
      trace: archive + "/" + testId + "/files/trace",
      metrics: { policy_steps: 1, tcp_path_length_m: 0.03, mean_inference_ms: 140, task_success: null },
    };
    const checkpoint = {
      id: fit,
      label: "Scene LoRA",
      card: { trashed: false },
      base_model: "openvla/openvla-7b",
      bytes: 1048576,
      digest: policy.checkpoint_digest,
      kind: "adapter",
      scene_input: baseSource,
      scene_policy: { compatible: true, reason: null, action_schema: "fixture_delta" },
      metrics: { action_mae: 0.4, samples: 3 },
      files: [],
      benchmarks: [
        {
          id: "offline-check",
          label: "Held-out motion",
          kind: "offline",
          samples: 3,
          metrics: {
            translation_rmse: 0.01075,
            rotation_rmse: 0.0333,
            token_accuracy: 1 / 21,
            gripper_accuracy: null,
          },
        },
      ],
    };
    const unfit = {
      ...checkpoint,
      id: "dynamics-id",
      label: "Dynamics",
      kind: "dynamics",
      scene_policy: { compatible: false, reason: "Different action coordinates." },
    };
    const oldFit = {
      id: fit,
      kind: "finetune",
      state: "completed",
      has_checkpoint: true,
      scene_input: baseSource,
    };
    const trainer = { ...oldFit, id: newFit, state: "running", has_checkpoint: false };
    const calls = [];
    let submitted = false,
      trained = false,
      recipeReady = false,
      validSplits = true,
      step = 1;
    const list = () => [foreign, recording, ...(submitted ? [policy] : [])];
    const btn = (name) => page.getByRole("button", { name, exact: true });
    await page.route("**/api/training/checkpoints", (r) =>
      r.fulfill({ json: { operator: true, checkpoints: [unfit, checkpoint], revision: "library" } }),
    );
    await page.route("**" + archive, async (r) => {
      if (r.request().method() === "GET") return r.fulfill({ json: { runs: list() } });
      calls.push(r.request().postDataJSON());
      submitted = true;
      await r.fulfill({ status: 202, json: policy });
    });
    await page.route("**" + archive + "/" + sourceId, (r) =>
      r.fulfill({ json: { ...recording, episodes: validSplits ? episodes : episodes.slice(0, 1) } }),
    );
    await page.route("**" + artifacts + "demonstrations", (r) =>
      r.fulfill({ json: { instruction: policy.instruction, episodes } }),
    );
    await page.route("**" + archive + "/" + testId, (r) => r.fulfill({ json: policy }));
    await page.route("**/files/frame.jpg?*", (r) =>
      r.fulfill({
        contentType: "image/png",
        body: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4dZAHAAQRAg34lvJtAAAAAElFTkSuQmCC",
          "base64",
        ),
      }),
    );
    await page.route("**/files/replay.mp4", (r) => r.fulfill({ status: 204 }));
    await page.route("**" + vla, (r) =>
      r.fulfill({
        json: {
          operator: true,
          revision: "vla-revision",
          readiness: { ready: true, message: "Ready" },
          runs: trained ? [trainer, oldFit] : [oldFit],
          recipes: [
            {
              id: "scene-recipe", label: "OpenVLA scene recipe",
              input: "scene_demonstrations",
              readiness: { ready: recipeReady, message: "Weights offline." },
            },
            { id: "rgb-linear-scene", policy_id: "rgb_linear", label: "RGB linear scene policy",
              input: "scene_demonstrations", multi_gpu: false, readiness: { ready: true, message: "Ready" } },
          ],
        },
      }),
    );
    await page.route("**" + vla + "/runs", (r) => {
      calls.push(r.request().postDataJSON());
      trained = true;
      assert.equal(r.request().headers()["x-dozo-vla-config"], "vla-revision");
      return r.fulfill({ status: 202, json: trainer });
    });
    await page.route("**" + vla + "/runs/" + newFit, (r) =>
      r.fulfill({ json: { ...trainer, history: [{ step, train_loss: 1 / step }] } }),
    );
    await page.goto(sceneUrl);
    const runType = page.getByRole("group", { name: "Run type" });
    await runType.getByRole("button", { name: "Policy test", exact: true }).click();
    assert.equal(await runType.getByRole("button", { name: "Policy test", exact: true }).getAttribute("aria-pressed"), "true");
    const picker = page.getByRole("combobox", { name: "Policy checkpoint", exact: true });
    assert.deepEqual(
      (await choices(picker)).map((x) => x.value),
      ["", fit],
    );
    assert.ok(await btn("Run policy test").isDisabled());
    await choose(picker, fit);
    await page.getByText(policy.instruction, { exact: false }).first().waitFor();
    await page.getByText("Checkpoint details", { exact: true }).click();
    await page.getByText("1.0 MiB").waitFor();
    await page.getByText("fixture_delta").waitFor();
    const scores = page.getByRole("region", { name: "Held-out checkpoint scores" });
    for (const value of [
      "Held-out motion · 3 scored frames",
      "0.01075 m",
      "0.0333 rad",
      "4.8%",
      "Unavailable",
    ])
      await scores.getByText(value, { exact: true }).waitFor();
    await page.getByText("Unavailable checkpoints (1)").click();
    await page.getByText("Different action coordinates.", { exact: false }).waitFor();
    await page.getByRole("group", { name: "Physics engine" }).getByRole("button", { name: "MuJoCo", exact: true }).click();
    await btn("Run policy test").click();
    await page.waitForURL((u) => u.searchParams.get("sceneRun") === testId);
    const { request_id, ...launch } = calls[0];
    assert.match(request_id, /^[a-f0-9]{32}$/);
    assert.deepEqual(launch, {
      scene_id: scene,
      engine: "mujoco",
      mode: "policy",
      robot_id: "roarm-m3-1",
      task_id: "roarm.sweep-left-return.v1",
      checkpoint_id: fit,
      checkpoint_digest: policy.checkpoint_digest,
    });
    await page.getByAltText("Latest native simulation frame").waitFor();
    const metrics = page.getByRole("region", { name: "Policy test results" });
    await metrics.getByText("140 ms").waitFor();
    assert.equal(await metrics.getByText("Task failed").count(), 0);
    Object.assign(policy, {
      state: "completed",
      stage: "Complete",
      progress: 1,
      replay: archive + "/" + testId + "/files/replay.mp4",
      metrics: { ...policy.metrics, policy_steps: 4, task_success: false },
    });
    await metrics.getByText("Task failed").waitFor();
    assert.equal(
      await metrics.getByRole("link", { name: "Policy action trace" }).getAttribute("href"),
      policy.trace,
    );
    await page.locator('video[aria-label="Scene simulation replay"]').waitFor();
    const training = page.getByRole("region", { name: "Train from demonstrations" });
    assert.deepEqual(
      (await choices(training.getByRole("combobox", { name: "Demonstration recording" }))).map(
        (x) => x.value,
      ),
      [sourceId],
    );
    await training.getByText("Weights offline.").waitFor();
    assert.ok(await btn("Fine-tune OpenVLA").isDisabled());
    validSplits = false;
    recipeReady = true;
    await page.reload();
    await training.getByText("This recording needs nonempty training and validation episodes.").waitFor();
    assert.ok(await btn("Fine-tune OpenVLA").isDisabled());
    validSplits = true;
    await page.reload();
    const submission = page.waitForResponse(
      (r) => r.url().endsWith(vla + "/runs") && r.request().method() === "POST",
    );
    await choose(training.getByRole("combobox", { name: "Scene training recipe" }), "rgb-linear-scene");
    await btn("Fine-tune selected policy").click();
    await submission;
    const { request_id: trainingKey, ...trainingRequest } = calls[1];
    assert.match(trainingKey, /^[a-f0-9]{32}$/);
    assert.notEqual(trainingKey, request_id);
    assert.deepEqual(trainingRequest, { kind: "finetune", recipe: "rgb-linear-scene", scene_run_id: sourceId });
    await training.getByText(/Optimizer step 1/).waitFor();
    step = 2;
    await training.getByText(/Optimizer step 2.*Loss 0.500/).waitFor();
    assert.ok(await btn("Fine-tune selected policy").isDisabled());
    Object.assign(trainer, { state: "completed", has_checkpoint: true });
    await training
      .locator(".studio-fit")
      .filter({ hasText: newFit.slice(-6) })
      .getByText("Completed")
      .waitFor();
    await training
      .locator(".studio-fit")
      .filter({ hasText: fit.slice(-6) })
      .getByRole("button", { name: "Test this checkpoint" })
      .click();
    await page.getByText("Scene compatible", { exact: true }).waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Policy checkpoint" }).getAttribute("value"), fit);
    // A late acknowledgement must clear the retry key without taking over a
    // different replay or rewriting the address of a newly opened scene.
    for (const leaveScene of [false, true]) {
      let release;
      const delayed = new Promise(resolve => { release = resolve; });
      const holdLaunch = async route => {
        if (route.request().method() !== "POST") return route.fallback();
        await delayed;
        await route.fulfill({ status: 202, json: { ...policy, id: id("scene-run-", leaveScene ? "7" : "6") } });
      };
      await page.route("**" + archive, holdLaunch);
      const launched = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(archive));
      await btn("Run policy test").click();
      const key = (await launched).postDataJSON().request_id;
      assert.ok(await page.evaluate(key => Object.values(sessionStorage).includes(key), key));
      if (leaveScene) {
        await btn("New scene").click();
        await page.getByText("Scene is empty.").waitFor();
      } else {
        await page.getByRole("region", { name: "Recorded runs" }).getByRole("button", { name: /11111111/ }).click();
        await page.waitForURL(u => u.searchParams.get("sceneRun") === sourceId);
      }
      const destination = page.url();
      release();
      await page.waitForFunction(key => !Object.values(sessionStorage).includes(key), key);
      assert.equal(page.url(), destination);
      await page.unroute("**" + archive, holdLaunch);
    }
    await page.goto(origin + "/workbench/?scope=scene#runs");
    await choose(page.getByRole("combobox", {name:"Scene recording experiment"}), "policy");
    await page.getByLabel("Search scene recordings").fill(fit);
    const evaluation = page.getByRole("row").filter({hasText:testId.slice(-12)});
    await evaluation.getByRole("cell", {name:/^Policy test.*Checkpoint/}).waitFor();
    await evaluation.getByText("Task failed", {exact:true}).waitFor();
    assert.ok((await evaluation.getByRole("link", {name:"Open replay"}).getAttribute("href")).includes(testId));
    assert.ok((await evaluation.getByRole("link", {name:/Checkpoint/}).getAttribute("href")).includes(fit));
    await page.getByLabel("Search scene recordings").fill("unmatched-filter");
    await page.getByText("No matching scene recordings.").waitFor();
    await btn("Clear filters").click();
    assert.equal(await page.getByLabel("Search scene recordings").inputValue(), "");
    await page.getByRole("row").filter({hasText:sourceId.slice(-12)}).waitFor();
    console.log(
      "Passed Studio checkpoint compatibility and pinning, live rollout and replay, same-revision training guards, optimizer updates and checkpoint handoff.",
    );
  } finally {
    await page.close();
  }
}
