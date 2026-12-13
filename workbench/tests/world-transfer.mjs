// World transfer from the Scene editor, end to end. Run by settings_fixture.py against its disposable loopback
// gateway with a signed-in administrator. The first half uses real storage: the page and its steps, a capture read
// that outlives a workspace switch, the example layout, scene drafts kept across sidebar and search navigation, a
// manual capture with variants, world details and maps, materializing a world as a scene revision, and the request a
// world-bound scene run sends. The second half replaces runs, training and the family's event endpoints with route
// fixtures to drive GPU and station steps: world training, evaluation, station capability, handover, trial plans,
// operator trials and assessments, the grasp score of an open-jaw run, demonstration results, a measured reference
// from an annotated capture, and fine-tuning on reviewed physical episodes.
// Exercise capture import and immutable variants using the actual disposable gateway.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { choose, reportGpu } from "./controls.mjs";
import { signInFixture } from "./gateway-login.mjs";

const { research: origin } = JSON.parse(process.argv[2]);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const context = await browser.newContext({ viewport: { width: 1300, height: 860 } });
  await signInFixture(context, origin);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // The fixture host has no CUDA GPU. Scene runs below use a transport fixture.
  await reportGpu(page);
  const button = (name) => page.getByRole("button", { name, exact: true });
  // Open World transfer from the Scene editor with the keyboard once its button is enabled.
  async function openTransfer() {
    // The fixture also exercises persistent connectivity notices. Keyboard entry works
    // when a notice occupies the upper-right corner of the scene header.
    const opener = button("World transfer");
    await opener.waitFor();
    await page.waitForFunction(() =>
      [...document.querySelectorAll("button")].some(
        (b) => b.textContent.trim() === "World transfer" && !b.disabled,
      ),
    );
    await opener.focus();
    await opener.press("Enter");
  }
  await page.goto(origin + "/workbench/?studio=scene#simulation");
  // World transfer is its own page over the editor's draft.
  const transfer = page.getByRole("region", { name: "World transfer" });
  await openTransfer();
  await transfer.getByRole("link", { name: "Experiment walkthrough" }).waitFor();
  // Its own page: a heading of its own, the steps before any experiment exists, and Back returns to the editor.
  await page.getByRole("heading", { level: 1, name: "World transfer", exact: true }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Scene editor", exact: true }).count(), 0);
  const steps = transfer.getByRole("navigation", { name: "Transfer steps" });
  assert.equal(await steps.getByRole("button", { name: "Capture", exact: true }).getAttribute("aria-current"), "step");
  assert.ok(await steps.getByRole("button", { name: "Worlds", exact: true }).isDisabled());
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.goBack();
  await page.getByRole("heading", { name: "Scene editor", exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("transfer"), null);
  await page.goForward();
  await transfer.waitFor();
  // Hold a local file read while a second tab changes the gateway's active workspace.
  // A late reader must never submit its contents with the new identity.
  const otherSpace = "capture-inputs";
  const directory = async data => {
    const response = await context.request.post(origin + "/api/admin/directory", {
      headers:{Origin:origin, "X-Workcell-Action":"access"}, data,
    });
    assert.equal(response.status(),200, (await response.json()).error);
  };
  await directory({action:"create_workspace", id:otherSpace, name:"Capture inputs"});
  const peer = await context.newPage();
  await peer.goto(origin + "/workbench/#access");
  const switcher = peer.getByRole("combobox", {name:"Active workspace"});
  const activeSpace = page.getByRole("combobox", {name:"Active workspace"});
  await transfer.getByText("Reconstruct from camera observations",{exact:true}).click();
  await transfer.getByText("Import calibrated views",{exact:true}).click();
  const bundle = transfer.getByLabel("View bundle (JSON)");
  await bundle.setInputFiles({name:"bundle.json", mimeType:"application/json", buffer:Buffer.from('{"views":[]}')});
  await bundle.evaluate(input => {
    const file = input.files[0];
    const read = file.text.bind(file);
    file.text = async () => {
      const text = await read();
      return new Promise(resolve => { window.releaseViews = () => resolve(text); });
    };
    const send = window.fetch;
    window.reconstructionPosts = 0;
    window.fetch = (path, init) => {
      if (String(path).endsWith("/api/scenes/reconstructions") && init?.method === "POST") {
        window.reconstructionPosts++;
        return Promise.reject(Error("Unexpected reconstruction upload."));
      }
      return send(path,init);
    };
  });
  await button("Reconstruct scene").click();
  await page.waitForFunction(() => typeof window.releaseViews === "function");
  await choose(switcher, otherSpace);
  await activeSpace.getByText("Capture inputs").waitFor();
  await page.evaluate(() => { window.releaseViews(); });
  await choose(switcher, "legacy");
  await page.locator('[aria-label="Active workspace"][value="legacy"]').first().waitFor();
  assert.equal(await page.evaluate(() => window.reconstructionPosts),0);
  await peer.close();
  await directory({action:"delete_workspace", id:otherSpace});
  await page.goto(origin + "/workbench/?studio=scene#simulation");
  await openTransfer();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await transfer.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "The beginner entry must fit a narrow screen.");
  // The example layout loads and saves as a scene; its simulated capture creates an experiment whose capture step
  // reports a simulated surface match.
  await button("Load example layout").click();
  await page.setViewportSize({ width: 1300, height: 860 });
  await page.getByText(/Example layout loaded/).waitFor().catch(async error => {
    const detail = await transfer.locator('[role="alert"], .banner, .error').allTextContents();
    throw new Error("Example layout did not load. " + detail.join(" "), {cause:error});
  });
  await button("Save scene").click();
  await page.waitForURL((url) => url.searchParams.has("scene"));
  await openTransfer();
  await button("Use simulated capture").click();
  await button("Create transfer experiment").click();
  await transfer.getByText(/worlds accepted by geometry checks/).waitFor();
  await button("Capture").click();
  await transfer.getByText("simulated surface match", { exact: true }).waitFor();
  // A scene draft survives a trip to World transfer and back through the sidebar, and both sidebar links keep this
  // scene after saving.
  await page.goto(origin + "/workbench/?studio=scene#simulation");
  await button("Place RoArm-M3").click();
  await button("Place Yellow cube").click();
  await page.getByLabel("Position X", { exact: true }).fill("0.25");
  await page.getByLabel("Position X", { exact: true }).press("Enter");
  const draftName = page.getByLabel("Scene name", { exact: true });
  await draftName.fill("Transfer workcell");
  const sidebar = page.getByRole("navigation", { name: "Workspace" });
  const sidebarEditor = sidebar.getByRole("link", { name: "Scene editor", exact: true });
  const sidebarTransfer = sidebar.getByRole("link", { name: "World transfer", exact: true });
  assert.equal(await sidebarEditor.getAttribute("aria-current"), "page");
  await sidebarTransfer.click();
  await transfer.waitFor();
  assert.equal(await page.locator('.app-sidebar a[aria-current="page"]').getAttribute("title"), "World transfer");
  await transfer.getByRole("button", { name: "Back to scene editor", exact: true }).click();
  await transfer.waitFor({state:"hidden"});
  assert.equal(await sidebarEditor.getAttribute("aria-current"), "page");
  assert.equal(await sidebarTransfer.getAttribute("aria-current"), null);
  assert.equal(await draftName.inputValue(), "Transfer workcell");
  assert.equal(Number(await page.getByLabel("Position X", { exact: true }).inputValue()), 0.25);
  await button("Save scene").click();
  await page.waitForURL((url) => url.searchParams.has("scene"));
  const reference = new URL(page.url()).searchParams.get("scene");
  // Saving replaces the URL without remounting the sidebar. Both entry points must keep this editor.
  const savedURL = page.url();
  assert.equal(await sidebarEditor.evaluate(link => link.href), savedURL);
  assert.equal(new URL(await sidebarTransfer.getAttribute("href"), page.url()).searchParams.get("scene"), reference);
  // An unsaved change also survives opening the online library from page search and returning with Back, and the
  // sidebar and search entries to World transfer.
  const savedName = await draftName.inputValue();
  await draftName.fill("Unpublished change");
  await sidebarEditor.click();
  assert.equal(page.url(), savedURL);
  assert.equal(await draftName.inputValue(), "Unpublished change");
  await page.route("**/api/scenes/discover?*", route => route.fulfill({
    json:{repository:"fixture/assets", revision:"1".repeat(40), packages:[], total:0, matches:0, offset:0, next_offset:null},
  }), {times:1});
  await button("Search pages and records").click();
  const findPage = page.getByRole("combobox", {name:"Find a page"});
  await findPage.fill("online library");
  await findPage.press("Enter");
  const assets = page.getByRole("dialog", {name:"Online asset library"});
  await assets.getByText("No packages match this search.").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("scene"), reference);
  await page.goBack();
  await assets.waitFor({state:"hidden"});
  assert.equal(await draftName.inputValue(), "Unpublished change");
  for (const entry of ["sidebar", "search"]) {
    if (entry === "sidebar") await sidebarTransfer.click();
    else {
      await page.getByRole("button", { name: "Search pages" }).click();
      const query = page.getByRole("combobox", { name: "Find a page" });
      await query.fill("World transfer");
      await query.press("Enter");
    }
    await transfer.getByRole("button", { name: "Back to scene editor", exact: true }).click();
    assert.equal(new URL(page.url()).searchParams.get("scene"), reference, entry);
    assert.equal(await draftName.inputValue(), "Unpublished change", entry);
  }
  await draftName.fill(savedName);
  // A simulated capture from another layout is refused; a manual capture (metadata, RGB PNG, one variant with a 1 cm
  // XY limit) creates a family whose reference and variant both pass the geometry checks.
  await openTransfer();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4dZAH" + "AARQAbjjXsZAAAAAAElFTkSuQmCC";
  await button("Use simulated capture").click();
  await button("Create transfer experiment").click();
  // Failures arrive as page toasts, outside the transfer region.
  await page.getByText(/The simulated capture belongs to the example layout/).waitFor();
  await button("Use my own capture").click();
  const metadata = {
    origin: "simulated",
    device_id: "fixture-camera",
    captured_at: "2026-11-26T12:00:00Z",
    intrinsics: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  };
  await transfer.getByLabel("Capture metadata (.json)").setInputFiles({
    name: "capture.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(metadata)),
  });
  await transfer
    .getByLabel("RGB PNG", { exact: true })
    .setInputFiles({ name: "camera.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await transfer.getByLabel("Variants", { exact: true }).fill("1");
  await transfer.getByLabel("XY offset limit (m)").fill("0.01");
  await button("Create transfer experiment").click();
  await transfer.getByText("2 of 2 worlds accepted", { exact: false }).waitFor();
  const family = new URL(page.url()).searchParams.get("worldExperiment");
  assert.match(family, /^world-family-[a-f0-9]{64}$/);
  if (process.env.DOZO_WORLD_SCREENSHOT) await transfer.screenshot({ path: process.env.DOZO_WORLD_SCREENSHOT });
  await button("Capture").click();
  const photo = transfer.getByAltText("Archived reference capture");
  await photo.waitFor();
  await page.waitForFunction(
    () => document.querySelector('img[alt="Archived reference capture"]')?.naturalWidth === 1,
  );
  await transfer.getByText("linked only", { exact: true }).waitFor();
  const placeMeasured = () => button("Create reference from measured position");
  assert.equal(await placeMeasured().count(), 0, "Image-only and simulated captures have no placement action.");
  // Worlds: selecting a card shows its details, and the map's readout is a portaled tooltip in millimeters.
  await button("Worlds").click();
  assert.equal(await button("Worlds").getAttribute("aria-current"), "step");
  const card = button("World variant-001");
  await card.click();
  assert.equal(await card.getAttribute("aria-pressed"), "true");
  await transfer.getByRole("complementary", { name: "World variant-001 details" }).getByText("Native physics at generation").waitFor();
  await transfer.locator(".wt-detail-map .wt-map").hover();
  // Chart readings portal into the document body.
  const coordinates = page.getByRole("tooltip").filter({ hasText: "variant-001 · World XY" });
  assert.match(await coordinates.innerText(), /Cube center -?[\d.]+, -?[\d.]+ mm/);
  await page.mouse.move(0, 0);
  await coordinates.waitFor({ state: "hidden" });
  await card.press("Tab");
  await page.keyboard.press("Shift+Tab");
  assert.ok(await card.evaluate(el => el === document.activeElement));
  await coordinates.waitFor();
  await transfer.locator(".wt-detail-map .wt-map").focus();
  await coordinates.waitFor();
  // Save as scene revision materializes the variant and opens it in the editor bound to the family and world.
  const published = page.waitForResponse(
    (r) => r.url().endsWith("/materialize") && r.request().method() === "POST",
  );
  await button("Save as scene revision").click();
  const response = await published;
  assert.equal(response.status(), 200, await response.text());
  const openScene = transfer.getByRole("button", { name: "Open scene", exact: true });
  await openScene
    .waitFor({ timeout: 10000 })
    .catch(async (e) => {
      const raw = await (await page.request.get(origin + "/api/scenes/worlds/" + family)).json();
      throw Error(e.message + " receipts=" + JSON.stringify(raw.events) + " dialog=" + (await transfer.innerText()));
    });
  await openScene.click();
  await page.waitForURL(
    (url) => url.searchParams.get("scene") !== reference && url.searchParams.get("sceneFamily") === family,
  );
  const variation = new URL(page.url()).searchParams.get("scene");
  assert.equal(new URL(page.url()).searchParams.get("sceneWorld"), "variant-001");
  await page.getByRole("group", { name: "Run type" }).getByRole("button", { name: "Open-jaw", exact: true }).click();
  await button("Run open-jaw control").waitFor();
  // A run from that scene sends the family, world, mode, scene and task; the 503 reply reserves no GPU.
  let selected;
  await page.route("**/api/scenes/runs", async (route) => {
    if (route.request().method() === "GET") return route.continue();
    selected = route.request().postDataJSON();
    await route.fulfill({ status: 503, json: { error: "Offline fixture. No GPU was reserved." } });
  });
  await button("Run open-jaw control").click();
  await page.getByText("Offline fixture. No GPU was reserved.").waitFor();
  assert.deepEqual(
    {
      family: selected.family_id,
      world: selected.world_id,
      mode: selected.mode,
      scene: selected.scene_id,
      task: selected.task_id,
    },
    { family, world: "variant-001", mode: "control", scene: variation, task: "roarm.grasp-yellow-cube-hold.v1" },
  );
  // After a reload the selected family is kept; evaluation and training wait for evidence they do not have yet.
  await page.reload();
  await openTransfer();
  assert.equal(
    new URL(page.url()).searchParams.get("worldExperiment"),
    family,
    "Reload must preserve the selected family.",
  );
  await transfer
    .getByText("2 of 2 worlds accepted", { exact: false })
    .waitFor({ timeout: 10000 })
    .catch(async (e) => {
      throw Error(e.message + " " + (await transfer.textContent()));
    });
  await button("Evaluation & handover").click();
  await transfer.getByText(/Real validation: pending/).waitFor();
  await transfer.getByText(/Record a passing simulation evaluation/).waitFor();
  assert.ok(await button("Record simulation evaluation").isDisabled());
  await button("Training").click();
  await transfer.getByRole("region", { name: "Multi-world training" }).waitFor();
  assert.ok(await button("Train OpenVLA on selected worlds").isDisabled());
  await transfer.getByRole("button", { name: "Back to scene editor", exact: true }).click();

  // Drive GPU-dependent actions through a transport fixture after checking real storage above.
  // Transport fixtures from here: completed runs for both worlds, a successful and a failed policy evaluation, an
  // open-jaw control run with its pinned plan and trace, and event endpoints that check the family revision.
  const path = "/api/scenes/worlds/" + family;
  const detail = await (await context.request.get(origin + path)).json();
  const base = {
    engine: "isaac",
    task_id: "roarm.grasp-yellow-cube-hold.v1",
    state: "completed",
    created_at: 12345,
  };
  const runs = [
    ["reference", reference, "1"],
    ["variant-001", variation, "2"],
  ].map(([world, scene, suffix]) => ({
    ...base,
    id: "scene-run-" + suffix.repeat(32),
    world_binding: { family_id: family, world_id: world },
    scene_id: scene,
    mode: "demonstrate",
    demonstrations: "archive/" + suffix,
  }));
  const evaluation = {
    ...base,
    id: "scene-run-" + "3".repeat(32),
    scene_id: reference,
    world_binding: { family_id: family, world_id: "reference" },
    mode: "policy",
    checkpoint_id: "vla-" + "4".repeat(32),
    checkpoint_digest: "a".repeat(64),
    metrics: { task_success: true },
  };
  const failed = { ...evaluation, scene_id: variation, world_binding: {family_id:family, world_id:"variant-001"}, id: "scene-run-" + "5".repeat(32), metrics: { task_success: false } };
  const openJaw = {
    ...failed,
    id: "scene-run-" + "6".repeat(32),
    mode: "control",
    checkpoint_id: null,
    checkpoint_digest: null,
    metrics: {
      task_success: false,
      minimum_hold_lift_mm: 0,
      bilateral_hold_fraction: 0,
      table_contact_steps: 240,
      hold_seconds: 1,
    },
  };
  // The score card reads thresholds from the run's pinned plan and rebuilds the hold window from its trace.
  Object.assign(openJaw, {
    plan: "/api/scenes/runs/" + openJaw.id + "/files/plan.json",
    trace: "/api/scenes/runs/" + openJaw.id + "/files/trace.jsonl",
  });
  const openJawPlan = {
    settings: { physics_hz: 4 },
    grasp: { motion: { hold_seconds: 1 }, evaluation: { min_lift_mm: 50, min_bilateral_fraction: 0.95, max_table_contact_steps: 0 } },
  };
  const openJawTrace = [
    { frame: 0, grasp_initial: [0.01, 0, true], grasp_samples: [[0.01, 0, true], [0.01, 0, true]] },
    { frame: 1, grasp_samples: [[0.01, 1, true], [0.01, 0, true]] },
    { frame: 2, grasp_samples: [[0.01, 0, true], [0.01, 0, true]] },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n";
  runs.push(evaluation, failed, openJaw);
  const trainedId = "vla-" + "d".repeat(32);
  const trainingJobs = [],
    trainingRequests = [],
    transferRequests = [];
  await page.unroute("**/api/scenes/runs");
  await page.route("**/api/scenes/runs", (r) => r.fulfill({ json: { runs } }));
  await page.route("**/api/training/vla", (r) =>
    r.fulfill({
      json: {
        revision: "vla",
        operator: true,
        runs: trainingJobs,
        readiness: { ready: true, message: "Ready" },
        recipes: [{ id: "scene", input: "scene_demonstrations", readiness: { ready: true, message: "Ready" } }],
        execution: {
          default_gpu_index: 0,
          default_wall_time_s: 900,
          max_wall_time_s: 3600,
          devices: [{ index: 0, uuid: "fixture", name: "Fixture GPU", memory_mib: 24576, ready: true }],
        },
      },
    }),
  );
  await page.route("**/api/training/vla/runs", (r) => {
    trainingRequests.push(r.request().postDataJSON());
    return r.fulfill({ json: { id: trainedId } });
  });
  await page.route("**/api/hardware/library", (r) =>
    r.fulfill({
      json: { devices: [{ id: "fixture-arm", name: "Fixture arm", model_id: "roarm-m3", observation: "arm_A" }] },
    }),
  );
  await page.route("**/api/scenes/runs/" + openJaw.id, (r) => r.fulfill({ json: openJaw }));
  await page.route("**" + openJaw.plan, (r) => r.fulfill({ json: openJawPlan }));
  await page.route("**" + openJaw.trace, (r) => r.fulfill({ body: openJawTrace, contentType: "text/plain" }));
  await page.route("**" + path, (r) => r.fulfill({ json: detail }));
  const station = {schema:"dozo.physical.station_protocol.v1", device_id:"fixture-arm", camera_id:"fixture-camera", camera_serial:"fixture-serial",
    calibration_id:"fixture-calibration", supported_handover_versions:[2], max_handover_version:2, commissioning_sha256:"b".repeat(64), reported_at:2};
  detail.events.push({event:"position_check", receipt:{world_id:"reference", observation_digest:"c".repeat(64), passed:true}});
  await page.route("**" + path + "/station-protocol", route => {
    const {revision, protocol} = route.request().postDataJSON();
    assert.equal(detail.revision++, revision);
    detail.events.push({event:"station_protocol", receipt:{world_id:"reference", protocol}});
    return route.fulfill({json:detail});
  });
  for (const kind of ["evaluation", "handover", "trial-plan", "physical-trial", "physical-assessment"]) {
    await page.route("**" + path + "/" + kind, (r) => {
      const body = r.request().postDataJSON();
      assert.equal(body.revision, detail.revision);
      detail.revision++;
      transferRequests.push({ kind, body });
      detail.events.push({
        event: kind === "trial-plan" ? "trial_planned" : kind.replace("-", "_"),
        receipt: {
          world_id: body.run_id === failed.id ? "variant-001" : "reference",
          run_id: body.run_id ?? evaluation.id,
          device_id: "fixture-arm",
          trial_id: body.trial_id ?? "trace-example",
          ...(kind === "handover" ? {schema: "dozo.physical.handover.v2", package_sha256: "7".repeat(64), position_check:{observation_digest:"c".repeat(64)}, station_protocol:station, execution_blockers: [], limits: {max_steps:32}} : {}),
          ...(kind === "trial-plan" ? {batch:body.batch,purpose:body.purpose,criterion:body.criterion} : {}),
          steps_completed: 2,
          outcome: "interrupted",
          verdict: body.verdict,
          note: body.note,
        },
      });
      if (kind === "physical-trial") detail.real_validation = "physical_trace_recorded";
      return r.fulfill({ json: detail });
    });
  }
  // World training sends one source per selected demonstration with its split, and the run survives a reload.
  await page.reload();
  await openTransfer();
  await button("Training").click();
  await page
    .waitForFunction(
      () =>
        !document.querySelector('[aria-label="World demonstration"]')?.disabled &&
        Boolean(document.querySelector('[aria-label="World demonstration"]')),
      null,
      { timeout: 10000 },
    )
    .catch(async (e) => {
      const data = await page.evaluate(async (path) => {
        const family = await (await fetch(path)).json();
        return {
          family: family.id,
          scene: family.scene_id,
          task: family.task_id,
          worlds: family.worlds?.map((w) => [w.id, w.accepted]),
          runs: await (await fetch("/api/scenes/runs")).json(),
        };
      }, path);
      throw Error(e.message + JSON.stringify(data) + (await transfer.innerText()));
    });
  await choose(transfer.getByRole("combobox", { name: "World demonstration" }), runs[0].id);
  await button("Add recording").click();
  await choose(transfer.getByRole("combobox", { name: "World split" }), "validation");
  await button("Add recording").click();
  await button("Train OpenVLA on selected worlds").click();
  await transfer.getByRole("link", { name: /Open training run/ }).waitFor();
  trainingJobs.push({
    id: trainedId, created_at: 12345, state: "completed", label: "Fixture world LoRA",
    has_checkpoint: true, scene_input: { sources: trainingRequests[0].world_sources }
  });
  assert.deepEqual(
    trainingRequests[0].world_sources,
    runs.slice(0, 2).map((r, i) => ({ ...r.world_binding, run_id: r.id, split: i ? "validation" : "train" })),
  );
  await button("Evaluation & handover").click();
  await page.reload();
  await transfer.getByRole("button", { name: "Training", exact: true }).click();
  const restoredJob = transfer.getByRole("link", { name: /Fixture world LoRA/ });
  await restoredJob.waitFor();
  assert.equal(new URL(await restoredJob.getAttribute("href")).searchParams.get("job"), trainedId);
  await transfer.getByText(/Checkpoint saved/).waitFor();
  // Reference world: record the evaluation, read the station's capability report (v1 asks for an upgrade, v2
  // supports the handover), prepare the handover, register a trial, import the operator's trial and save an
  // assessment; each step posts its own event in order.
  await button("Worlds").click();
  await button("World reference").click();
  await button("Evaluation & handover").click();
  await button("Record simulation evaluation").click();
  await transfer.getByText("Evaluation recorded.", { exact: true }).waitFor();
  await choose(transfer.getByRole("combobox", { name: "Physical arm" }), "fixture-arm");
  await transfer.getByText(/Station receiver · Unknown/).waitFor();
  const capabilities = transfer.getByLabel("Commissioning capability report");
  await capabilities.setInputFiles({name:"v1.json",mimeType:"application/json",
    buffer:Buffer.from(JSON.stringify({...station, max_handover_version:1, supported_handover_versions:[1], reported_at:1}))});
  await transfer.getByText(/Station receiver · v1 · upgrade/).waitFor();
  await capabilities.setInputFiles({name:"v2.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(station))});
  await transfer.getByText(/Station receiver · v2 · supports/).waitFor();
  await button("Prepare handover package").click();
  await transfer.getByRole("link", { name: /Handover · fixture-arm/ }).waitFor();
  await transfer.getByText("Register a trial", { exact: true }).click();
  await transfer.getByLabel("Batch", {exact:true}).fill("Bench batch");
  await transfer.getByLabel("Task criterion", {exact:true}).fill("Measured lift");
  await button("Register trial").click();
  await transfer.getByRole("link", {name:/Download plan/}).waitFor();
  await transfer.getByText(/1 planned · 1 awaiting station return/).waitFor();
  await transfer.getByText("Import operator trial", { exact: true }).click();
  await transfer.getByLabel("Operator trial JSON").setInputFiles({
    name: "trial.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"trial_id":"trace-example"}'),
  });
  await button("Import trial receipt").click();
  await transfer.getByText(/Operator-imported trial · trace-example/).waitFor();
  await transfer.getByText("Record physical assessment", { exact: true }).click();
  await choose(transfer.getByRole("combobox", { name: "Physical outcome" }), "inconclusive");
  await transfer.getByLabel("Evidence note").fill("Independent fixture image has no visible target.");
  await transfer
    .getByLabel("Independent evidence PNG")
    .setInputFiles({ name: "evidence.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await button("Save operator assessment").click();
  await transfer.getByText("Operator-reviewed result · inconclusive").waitFor();
  assert.deepEqual(
    transferRequests.map((r) => r.kind),
    ["evaluation", "handover", "trial-plan", "physical-trial", "physical-assessment"],
  );
  // A failed evaluation is recorded but cannot produce a handover, and the page fits a phone width.
  await button("Worlds").click();
  await button("World variant-001").click();
  await button("Evaluation & handover").click();
  await choose(transfer.getByRole("combobox", { name: "Completed policy run" }), failed.id);
  assert.match(await transfer.getByRole("combobox", { name: "Completed policy run" }).innerText(), /Failed/);
  await button("Record simulation evaluation").click();
  await transfer.getByText("Evaluation recorded.", { exact: true }).waitFor();
  assert.ok(await button("Prepare handover package").isDisabled(), "A failed grasp cannot produce a handover.");
  await page.setViewportSize({ width: 390, height: 844 });
  await button("Worlds").click();
  assert.ok(
    await transfer.evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth &&
      document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
    "The transfer page must fit the mobile viewport.",
  );
  await transfer.getByRole("button", { name: "Back to scene editor", exact: true }).click();
  // The open-jaw run's grasp score: each threshold beside its measurement, and a keyboard-readable lift plot.
  const outcomePage = new URL(page.url());
  outcomePage.searchParams.set("sceneRun", openJaw.id);
  await page.goto(outcomePage.href);
  const outcome = page.getByRole("region", { name: "Policy test results" });
  await outcome.getByText("Open-jaw control confirmed", { exact: true }).waitFor();
  const score = page.getByRole("region", { name: "Grasp score" });
  await score.getByText("Fail", { exact: true }).waitFor();
  await score.getByText("0.0 mm", { exact: true }).waitFor();
  await score.getByText("240", { exact: true }).waitFor();
  for (const rule of ["needs ≥ 50", "needs ≥ 95%", "needs 0"]) await score.getByText(rule, { exact: true }).waitFor();
  await score.getByRole("img", { name: /^Lift at each of 4 steps, lowest 0\.0 mm; two-finger contact on 0\.0% of steps$/ }).waitFor();
  const holdPlot = score.getByRole("img", { name: /^Lift at each/ });
  await holdPlot.hover();
  const liftReading = page.getByRole("tooltip").filter({ hasText: "Two-finger contact no" });
  assert.match(await liftReading.innerText(), /Step [23] of 4 · Lift 0\.0 mm/);
  await holdPlot.press("Home");
  assert.match(await liftReading.innerText(), /Step 1 of 4/);
  await holdPlot.press("Escape");
  await liftReading.waitFor({ state: "detached" });
  const comparison = page.getByRole("region", { name: "Open-jaw control" });
  await comparison.getByText(openJaw.id.slice(-8), { exact: true }).waitFor();
  assert.equal(await page.getByRole("region", { name: "Recorded runs" })
    .getByRole("button", { pressed: true }).count(), 1, "The selected run is marked in the list.");
  // A demonstration run lists its scored grasps and links to world training, which keeps the selected world.
  const demo = runs[1];
  await page.route("**/api/scenes/runs/" + demo.id, (r) => r.fulfill({ json: {
    ...demo,
    episodes: [91.123, 88.456].map((lift, index) => ({
      id: "episode_00" + index, split: "train", frames: 100, sha256: "a".repeat(64), url: "/episode.npz",
      grasp: { task_success: true, minimum_hold_lift_mm: lift, bilateral_hold_fraction: 0.999,
        table_contact_steps: 0, hold_seconds: 1 },
    })),
  } }));
  outcomePage.searchParams.set("sceneRun", demo.id);
  await page.goto(outcomePage.href);
  const demonstrations = page.getByRole("region", { name: "Expert demonstration results" });
  await demonstrations.getByText("2 of 2 scored grasps passed.").waitFor();
  await demonstrations.getByText("88.5 mm", { exact: true }).waitFor();
  assert.equal(await demonstrations.getByRole("link", { name: "Open episode measurements (JSON)" }).getAttribute("href"), demo.demonstrations);
  assert.equal(await page.getByRole("button", {name: "Fine-tune OpenVLA", exact: true}).count(), 0);
  await button("Open world training").click();
  await transfer.getByRole("region", { name: "Multi-world training" }).waitFor();
  await page.reload();
  await transfer.getByRole("region", { name: "Multi-world training" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("world"), "variant-001");
  await transfer.getByRole("button", { name: "Back to scene editor", exact: true }).click();
  // Review world evaluation from a failed run opens World transfer on that evaluation.
  await page.route("**/api/scenes/runs/" + failed.id, (r) => r.fulfill({json: failed}));
  outcomePage.searchParams.set("sceneRun", failed.id);
  await page.goto(outcomePage.href);
  await button("Review world evaluation").click();
  await transfer.getByText("Evaluation recorded.", { exact: true }).waitFor();
  assert.match(await transfer.getByRole("combobox", { name: "Completed policy run" }).innerText(), /Failed/);
  await transfer.getByRole("button", { name: "Back to scene editor", exact: true }).click();
  // A fabricated transport response checks the optical annotation workflow without accessing a camera.
  // A measured capture without base registration cannot place a reference; with it, the operator confirms the
  // annotated pixel and creates a measured child family.
  Object.assign(detail.capture, {
    origin: "measured", depth: { shape: [1, 1] }, target_pixel: [0, 0], robot_device_id: "fixture-arm",
    calibration_id: "fixture-calibration", camera_serial: "fixture-serial",
    base_from_color: [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]],
  });
  await openTransfer();
  await button("Capture").click();
  await transfer.getByText("fixture-serial", {exact: true}).waitFor();
  assert.equal(await placeMeasured().count(), 0, "An older capture without base registration remains inspectable.");
  await transfer.getByRole("button", { name: "Back to scene editor", exact: true }).click();
  detail.capture.base_registration = {schema: "dozo.roarm.base_registration.v1"};
  await page.reload();
  const child = { ...detail, id: "world-family-" + "b".repeat(64), measured_parent: { family_id: family } };
  await page.route("**/api/scenes/worlds/" + child.id, (r) => r.fulfill({json: child}));
  await page.route("**" + path + "/measured-reference", (r) => {
    assert.deepEqual(r.request().postDataJSON(), {
      annotation: "cube_top_face_center", expected_revision: detail.revision,
    });
    return r.fulfill({json: {ok: true, family: child, scene: {id: child.scene_id}}});
  });
  await openTransfer();
  await button("Capture").click();
  await transfer.getByText("0, 0", {exact: true}).waitFor();
  assert.ok(await placeMeasured().isDisabled());
  await transfer.getByRole("checkbox", {name: /the center of the cube’s top face/}).check();
  await placeMeasured().click();
  await page.waitForURL(url => url.searchParams.get("worldExperiment") === child.id && url.searchParams.get("world") === "reference");
  await button("Capture").click();
  await transfer.getByText("Measured top-face center", {exact: true}).waitFor();
  assert.equal(await placeMeasured().count(), 0);
  // Reviewed physical episodes: the two chosen human demonstrations reach the fine-tune request as its train and
  // validation sources, each with its episode digest.
  const physicalEpisodes = ["1","2","3"].map((code, i) => ({
    family_id:family, family_name:"Workcell", trial_id:code.repeat(32), episode_sha256:code.repeat(64),
    release_reason:"Reviewed recording", capture_source:i === 2 ? "autonomous_policy" : "human_demonstration",
    verdict:"success", imitation_eligible:i < 2,
  }));
  await page.route("**/api/scenes/worlds/development-episodes", r => r.fulfill({json:{episodes:physicalEpisodes}}));
  await page.route("**/api/data/versions", r => r.fulfill({json:{operator:true,versions:[]}}));
  await page.route("**/api/training/vla", r => r.fulfill({json:{operator:true,revision:"vla",runs:[],
    readiness:{ready:true},recipes:[{id:"openvla-world-lora",readiness:{ready:true}}],
    execution:{default_gpu_index:0,default_wall_time_s:900,max_wall_time_s:3600,
      devices:[{index:0,uuid:"fixture",name:"Fixture GPU",memory_mib:24576,ready:true}]}}}));
  await page.goto(origin + "/workbench/#data");
  await page.getByText("Reviewed physical development episodes", {exact:true}).click();
  await page.getByText("Fine-tune on human demonstrations", {exact:true}).click();
  await choose(page.getByRole("combobox",{name:"Training demonstration"}), family+"/"+physicalEpisodes[0].trial_id);
  await choose(page.getByRole("combobox",{name:"Validation demonstration"}), family+"/"+physicalEpisodes[1].trial_id);
  await button("Start physical demonstration fine-tuning").click();
  await page.getByRole("link",{name:"Open training run"}).waitFor();
  assert.deepEqual(trainingRequests.at(-1).physical_sources,physicalEpisodes.slice(0,2).map((e,i) => ({
    family_id:family,trial_id:e.trial_id,episode_sha256:e.episode_sha256,split:i ? "validation":"train",
  })));
  assert.deepEqual(errors, []);
  console.log(
    "Authenticated loopback sample setup, scene matching, manual capture, geometry checks, materialization, archived image and reload passed. Transport-fixture checks for control, multi-world training history, evaluation, handover, trial and physical assessment passed.",
  );
} finally {
  await browser.close();
}
