// Live end-to-end check of the signed-in workbench against a running gateway with a connected
// Onboard Computer. Operator flows: Spatial (camera feed, point cloud, arm models, scene navigation,
// panel layout and detached windows), the Depth camera page and frame inspection, Simulation and Run
// history (archived replays, task catalog, side-by-side views), the phone layout, direct links and
// dataset version links.
//
// Setup: none of its own. It opens WORKBENCH_URL (default https://localhost:8765/workbench/) with the
// signed-in browser state saved in WORKBENCH_STORAGE_STATE and reads the live /api/monitor, /api/tasks,
// /api/runs, /api/sim/catalog and /api/data/versions. The gateway needs at least two simulators, an
// archived Isaac grasp replay, a task run with paired images and a paired workcell simulation run.
//
// Run with `npm test` in workbench/ (node tests/browser.mjs); it is not part of make test-browser.
// --refit also refits the table. CAMERA_SCREENSHOT and WORKBENCH_SCREENSHOT save screenshots to those paths.
import { choices, choose, selectedValue } from "./controls.mjs";
// Read-only by default. With a configured model and a free GPU, --launch runs a MuJoCo grasp and --grasp runs an Isaac grasp.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
});
// The workbench opens on Home. This check drives Spatial, so an address without a page opens it.
const entry = new URL(process.env.WORKBENCH_URL || "https://localhost:8765/workbench/");
if (!entry.hash) entry.hash = "spatial";
const ctx = await browser.newContext({
  viewport: { width: 1500, height: 1000 },
  storageState: process.env.WORKBENCH_STORAGE_STATE,
});
const page = await ctx.newPage(),
  errors = [];
page.on("pageerror", (e) => {
  errors.push(e.message);
  console.error(e.message);
});
page.setDefaultTimeout(35000);
/**
 * Assert that the Spatial status bar controls are clickable and that toasts, the world and the flight
 * instruments all end above the status bar, at desktop or phone width.
 */
async function assertSceneControlsAccessible() {
  const controls = page.locator(".spatial-statusbar .walk-hint button:visible");
  assert.ok(await controls.count() >= 2);
  for (const button of await controls.all()) {
    // A visible button can still sit behind a live telemetry tile.
    await button.click({ trial: true, timeout: 4000 });
  }
  const bounds = await page.locator(".spatial-statusbar").boundingBox();
  const world = await page.locator(".spatial-world").boundingBox();
  const overlay = await page.locator(".flight-instruments").boundingBox();
  const notices = await page.locator(".toast-stack").evaluate((stack) => stack.getBoundingClientRect().bottom);
  assert.ok(notices <= bounds.y, "Connection notices must leave the scene controls accessible");
  assert.ok(world.y + world.height <= bounds.y + 1);
  assert.ok(overlay.y + overlay.height <= bounds.y + 1);
}
try {
  // A signed-in operator lands on Spatial with the camera feed and a nonempty point cloud.
  await page.goto(entry.href, { waitUntil: "domcontentloaded" });
  const url = page.url();
  const spatial = page.getByRole("heading", { name: "Spatial", exact: true });
  const login = page.getByRole("form", { name: "Sign in" });
  await spatial.or(login).waitFor();
  assert.ok(await spatial.isVisible(), "Set WORKBENCH_STORAGE_STATE to a signed-in operator session for this gateway.");
  await page.getByRole("img", { name: "Depth camera rgb feed" }).waitFor();
  await page.waitForFunction(() =>
    document
      .querySelector(".scene-foot")
      ?.textContent.match(/[1-9][0-9,]* points/),
  );
  // The sidebar marks Spatial as current; the Hardware status popover lists the camera and Escape closes it.
  const nav = page.getByRole("navigation", { name: "Workspace" });
  assert.equal(
    await nav
      .getByRole("link", { name: "Spatial", exact: true })
      .getAttribute("aria-current"),
    "page",
  );
  await page.getByRole("button", { name: /^Hardware status/ }).click();
  await page
    .getByRole("region", { name: "Hardware status" })
    .getByText("Depth camera")
    .waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#devices").count(), 0);
  await page.getByRole("button", { name: "Panels", exact: true }).click();
  await page.getByRole("heading", { name: "System telemetry" }).waitFor();
  await page.getByRole("button", { name: "Close panel menu" }).click();
  // Network and disk charts label both directions. A utilization legend button hides its series from
  // the tooltip and brings it back.
  const rootColor = await page
    .locator("html")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(
    await page
      .locator("[data-panel='plot-network'] dt")
      .allTextContents()
      .then((x) => x.join("/")),
    "Receive/Transmit",
  );
  assert.equal(
    await page
      .locator("[data-panel='plot-disk'] dt")
      .allTextContents()
      .then((x) => x.join("/")),
    "Read/Write",
  );
  const usage = page.locator("[data-chart='utilization']");
  const gpuLegend = usage.getByRole("button", { name: "GPU", exact: true });
  assert.deepEqual(await usage.locator("dt").allTextContents(), ["CPU", "GPU", "Shared RAM", "Disk busy"]);
  await gpuLegend.click();
  assert.equal(await gpuLegend.getAttribute("aria-pressed"), "false");
  await usage.locator(".u-over").hover();
  const tooltip = usage.locator("output");
  await tooltip.waitFor();
  assert.ok((await tooltip.innerText()).includes("Shared RAM"));
  assert.ok(!(await tooltip.innerText()).includes("GPU"));
  await gpuLegend.click();
  assert.equal(await gpuLegend.getAttribute("aria-pressed"), "true");
  const canvas = page.locator(".canvas canvas");
  // The first render fills the world under the page header, even with the HUD visible.
  let world = await canvas.boundingBox();
  assert.deepEqual(world, await page.locator(".spatial-world").boundingBox());
  assert.equal(await page.locator(".react-grid-item .canvas").count(), 0);
  // Hiding the instruments and leaving fullscreen keep the world the same size.
  await page.getByLabel("Hide instruments").click();
  assert.equal(await page.locator(".flight-instruments").count(), 0);
  await page.getByLabel("Show instruments").click();
  assert.deepEqual(await canvas.boundingBox(), world);
  await page.getByLabel("Enter fullscreen").click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await page.getByLabel("Exit fullscreen").click();
  await page.waitForFunction(() => !document.fullscreenElement);
  await assertSceneControlsAccessible();
  // Mouse look turns the view without moving the eye.
  await page.getByRole("button", { name: "Mouse look", exact: true }).click();
  await page.waitForFunction(
    () => document.pointerLockElement?.tagName === "CANVAS",
  );
  const lockedEye = await canvas.getAttribute("data-eye"),
    lockedLook = await canvas.getAttribute("data-look");
  await page.mouse.move(150, 123);
  await page.waitForFunction(
    (look) => document.querySelector(".canvas canvas").dataset.look !== look,
    lockedLook,
  );
  assert.equal(await canvas.getAttribute("data-eye"), lockedEye);
  await page.evaluate(() => document.exitPointerLock());
  // A drag turns the view in place and holding W walks the eye forward.
  await page.getByTitle("Reset first-person view").click();
  const initialEye = await canvas.getAttribute("data-eye");
  const initialLook = await canvas.getAttribute("data-look");
  const rect = await canvas.boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    rect.x + rect.width / 2 + 95,
    rect.y + rect.height / 2 + 30,
    { steps: 8 },
  );
  await page.mouse.up();
  assert.equal(await canvas.getAttribute("data-eye"), initialEye);
  assert.notEqual(await canvas.getAttribute("data-look"), initialLook);
  await canvas.focus();
  await page.keyboard.down("w");
  try {
    await page.waitForFunction(
      (eye) => document.querySelector(".canvas canvas").dataset.eye !== eye,
      initialEye,
    );
  } finally {
    await page.keyboard.up("w");
  }
  // Preset views move the eye, the layer toggle hides and restores the arm models, and Reset
  // first-person view returns to the starting eye.
  await page.getByTitle("Top down").click();
  const top = await canvas.getAttribute("data-eye");
  await page.getByTitle("Depth camera optical view").click();
  assert.notEqual(await canvas.getAttribute("data-eye"), top);
  await page.getByTitle("Scene layers and table fit").click();
  if (process.argv.includes("--refit")) {
    await page.getByRole("button", { name: "Refit table" }).click();
    await page.getByText(/Table refitted/).waitFor();
  }
  await page.getByLabel("Arm models").uncheck();
  await page.locator('canvas[data-visible-arms=""]').waitFor();
  await page.getByLabel("Arm models").check();
  await page.getByTitle("Scene layers and table fit").click();
  await page.getByTitle("Center view").click();
  assert.notEqual(await canvas.getAttribute("data-eye"), initialEye);
  await page.getByTitle("Reset first-person view").click();
  assert.equal(await canvas.getAttribute("data-eye"), initialEye);
  // A panel expands into a dialog, can be dragged by its title bar and closed.
  await page.locator(".plot .u-over").first().hover();
  await page.getByTitle("Expand Camera feed").click();
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  const panel = page
    .locator(".panel")
    .filter({ has: page.getByTitle("Close Camera feed") });
  const before = await panel.boundingBox();
  await page.mouse.move(before.x + 80, before.y + 16);
  await page.mouse.down();
  await page.mouse.move(before.x - 160, before.y + 220, { steps: 15 });
  await page.mouse.up();
  const after = await panel.boundingBox();
  assert.ok(Math.abs(before.x - after.x) + Math.abs(before.y - after.y) > 40);
  await page.getByTitle("Close Camera feed").click();
  assert.equal(await page.getByTitle("Close Camera feed").count(), 0);
  // A closed panel stays closed after a reload, Reset layout restores it, and the feed switches
  // between color and aligned depth.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Panels", exact: true }).click();
  assert.equal(await page.getByTitle("Close Camera feed").count(), 0);
  await page
    .getByRole("button", { name: "Camera feed", exact: true, pressed: false })
    .click();
  await page.getByRole("button", { name: "Reset layout" }).click();
  await page.getByRole("img", { name: "Depth camera rgb feed" }).waitFor();
  await page
    .getByRole("button", { name: "Aligned depth", exact: true })
    .click();
  await page.getByRole("img", { name: "Depth camera depth feed" }).waitFor();
  await page.getByRole("button", { name: "Color", exact: true }).click();
  await page.getByRole("img", { name: "Depth camera rgb feed" }).waitFor();
  // An instrument trend detaches into a window, opens in a separate browser window and docks back.
  await page.getByRole("tab", { name: "Trends", exact: true }).click();
  await choose(page.getByLabel("Instrument metric"), "feedback");
  await page.getByTitle("Detach selected tab").click();
  await page.getByTitle("Close Joint feedback rate").waitFor();
  const pop = page.waitForEvent("popup");
  await page.getByTitle("Open separate window for Joint feedback rate").click();
  const separate = await pop;
  await separate.locator(".solo .plot .u-over").waitFor();
  await separate.getByLabel("Close window").click();
  await page.getByTitle("Dock selected tab").click();
  assert.equal(await page.getByTitle("Close Joint feedback rate").count(), 0);
  // Instruments show base registration, and a task run with paired images compares the simulation
  // and hardware observations.
  await page.getByRole("tab", { name: "Status", exact: true }).click();
  await page.getByText("Base registration", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Task", exact: true }).click();
  const taskData = await (
    await ctx.request.get(new URL("/api/tasks", url).href)
  ).json();
  const pairedTask = taskData.runs.find((r) => r.paired_images);
  assert.ok(pairedTask);
  await choose(page.getByLabel("Hardware experiment"), pairedTask.id);
  await page
    .getByRole("button", { name: "Compare observations", exact: true })
    .click();
  for (const alt of ["Simulation observation", "Hardware observation"]) {
    const image = page.getByAltText(alt);
    await image.waitFor();
    await image.evaluate((i) => i.decode());
  }

  // The Depth camera page: Preview quality switches the decoded frame from 424 to 848 px wide, the
  // theme matches Spatial, and Inspect a frame holds a depth reading steady until Resume live.
  await page.getByRole("tab", { name: "Arms", exact: true }).click();
  await nav.getByRole("link", { name: "Depth camera", exact: true }).click();
  await page.getByRole("img", { name: "Depth camera depth feed" }).waitFor();
  await page.getByRole("img", { name: "Depth camera rgb feed" }).waitFor();
  await page.waitForFunction(
    () =>
      document.querySelector('img[alt="Depth camera depth feed"]').naturalWidth === 424,
  );
  await choose(page.getByLabel("Preview quality"), "full");
  await page.waitForFunction(
    () =>
      document.querySelector('img[alt="Depth camera depth feed"]')?.naturalWidth ===
      848,
  );
  await page.getByRole("button", { name: "Inspect a frame" }).click();
  assert.equal(
    await nav
      .getByRole("link", { name: "Depth camera" })
      .getAttribute("aria-current"),
    "page",
  );
  assert.equal(
    await page
      .locator("html")
      .evaluate((el) => getComputedStyle(el).backgroundColor),
    rootColor,
  );
  const raster = page.getByLabel("Frozen metric depth");
  await raster.waitFor();
  await raster.click({ position: { x: 30, y: 40 } });
  assert.match(
    await page.locator(".inspection output").textContent(),
    /Pixel.*(m |No depth return)/,
  );
  const reading = await page.locator(".inspection output").textContent();
  await page.waitForTimeout(1250);
  assert.equal(await page.locator(".inspection output").textContent(), reading);
  await page.getByRole("button", { name: "Resume live" }).click();
  await page.getByRole("img", { name: "Depth camera depth feed" }).waitFor();
  if (process.env.CAMERA_SCREENSHOT)
    await page.screenshot({ path: process.env.CAMERA_SCREENSHOT });
  // Turning off Spatial view removes the 3D canvas.
  await nav.getByRole("link", { name: "Spatial", exact: true }).click();
  await page.getByRole("button", { name: "Panels", exact: true }).click();
  await page
    .getByRole("button", { name: "Spatial view", exact: true, pressed: true })
    .click();
  await page.getByLabel("Close panel menu").click();
  assert.equal(await canvas.count(), 0);
  // Drop one visual mesh on this browser only. The recovered 3D model must
  // contain every link after closing, reopening and resetting the layout.
  let meshAttempts = 0;
  const meshUrl = "**/workbench/model/gripper_link.stl";
  await page.route(meshUrl, (route) =>
    ++meshAttempts === 1 ? route.abort("connectionreset") : route.continue());
  await page.getByRole("button", { name: "Open spatial view" }).click();
  await canvas.waitFor();
  const titles = await page
    .locator('.panel-title button[title^="Close "]')
    .evaluateAll((nodes) => nodes.map((node) => node.title));
  for (const title of titles)
    await page.getByTitle(title, { exact: true }).click();
  await page.getByRole("button", { name: "Panels", exact: true }).click();
  await page.getByRole("button", { name: "Reset layout" }).click();
  await page.getByRole("img", { name: "Depth camera rgb feed" }).waitFor();
  await page.waitForFunction(
    () =>
      Number(
        document
          .querySelector(".scene-foot span")
          ?.textContent.split(" ")[0]
          .replaceAll(",", ""),
      ) > 0,
  );
  // A connected USB bridge can be silent. Compare only calibrated, currently
  // reporting arms and wait for the geometry loader to finish independently.
  const state = await (await ctx.request.get(new URL("/api/monitor", url).href)).json();
  const visibleArms = ["arm_B", "arm_A"].filter(id =>
    state.scene.T_world_color_optical && state.scene.registered_arms.includes(id) && state.arms[id].online
  ).join(",");
  await page.getByText(/(?:bases calibrated|base calibrated)/i).first().waitFor();
  await page.locator('canvas[data-visible-arms="' + visibleArms + '"]').waitFor();
  assert.ok(meshAttempts >= 2, "The lost gripper mesh transfer must be retried");
  await page.unroute(meshUrl);
  if (process.env.WORKBENCH_SCREENSHOT)
    await page.screenshot({ path: process.env.WORKBENCH_SCREENSHOT });
  await nav.getByRole("link", { name: "Simulation", exact: true }).click();
  const sim = page.locator(".app-main"),
    selector = sim.getByLabel("Selected run");
  await selector.waitFor();
  const ids = (await choices(selector)).map((option) => option.value);
  const simUrl = new URL(page.url());
  /**
   * Find a listed web run of one preset whose /api/runs/<id>/status satisfies a predicate.
   * @param {string} preset Run preset in the ID, as in web-<preset>-...
   * @param {(status: object) => boolean} fits Test applied to the run status JSON.
   * @returns {Promise<string | undefined>} The first matching run ID, or undefined when none fits.
   */
  async function findArchive(preset, fits) {
    for (const id of ids.filter((id) => id.startsWith("web-" + preset + "-"))) {
      const response = await ctx.request.get(new URL("/api/runs/" + id + "/status", simUrl).href);
      if (response.ok() && fits(await response.json())) return id;
    }
  }
  const library = await ctx.request.get(new URL("/api/runs/library", simUrl).href);
  assert.ok(library.ok(), "Simulation history must be available");
  const { records } = await library.json();
  const cli = records.find((r) => r.source === "cli" && r.method && !r.trashed);
  const archived = await findArchive("isaac-grasp", (run) => run.replay);
  assert.ok(archived, "Expected an archived Isaac grasp replay");
  const catalogResponse = await ctx.request.get(new URL("/api/sim/catalog", simUrl).href);
  assert.ok(catalogResponse.ok(), "Simulation task catalog must be available");
  const { simulators } = await catalogResponse.json();
  await sim.locator("#launch-title").click();
  const engine = sim.getByLabel("Simulator", { exact: true });
  const task = sim.getByLabel("Experimental task", { exact: true });
  /**
   * Pick the simulator, task, method and, when the method has no default, the first model offering a
   * preset in the New run form. Fails the check when the catalog has no task with that preset.
   * @param {string} preset Method preset from /api/sim/catalog, such as "mujoco" or "isaac-grasp".
   */
  const selectPreset = async (preset) => {
    for (const simulator of simulators) {
      const item = simulator.tasks.find((t) =>
        t.methods.some((m) => m.preset === preset)
      );
      if (!item) continue;
      await choose(engine, simulator.id);
      await choose(task, item.id);
      const method = item.methods.find((candidate) => candidate.preset === preset);
      await choose(sim.getByLabel("Method", { exact: true }), method.id || method.preset);
      if (!method.default_model && method.models?.length) await choose(sim.getByLabel("Model", {exact:true}), method.models[0]);
      return;
    }
    assert.fail("Catalog is missing " + preset);
  };
  // Every offered task must belong to the selected simulator.
  for (const simulator of simulators) {
    await choose(engine, simulator.id);
    assert.deepEqual(
      (await choices(task)).map((item) => item.value).sort(),
      simulator.tasks.map((t) => t.id).sort(),
    );
  }
  assert.ok(simulators.length >= 2);
  await nav.getByRole("link", { name: "Run history", exact: true }).click();
  /**
   * Search Run history for a run, open it and wait for its detail page (#simulation?run=<id>).
   * @param {string} id Run ID.
   */
  async function openHistoricalRun(id) {
    await sim.getByRole("heading", { name: "Run history", exact: true }).waitFor();
    await sim.getByRole("searchbox", { name: "Search runs" }).fill(id);
    await sim.getByRole("table", { name: "Simulation records" })
      .getByRole("link", { name: "Open " + id, exact: true }).click();
    await page.waitForURL((location) => location.hash === "#simulation" && location.searchParams.get("run") === id);
    await sim.getByRole("heading", { name: "Outcome" }).waitFor();
  }
  // A run recorded from the command line opens from Run history with its method and a CLI label.
  if (cli) {
    await openHistoricalRun(cli.id);
    const header = sim.locator(".run-detail .page-header");
    await header.getByText(cli.method, { exact: false }).waitFor();
    assert.match(await header.innerText(), /\bCLI\b/);
    await sim.getByRole("link", { name: "Back to Run history" }).click();
  }
  // An archived Isaac grasp shows its metrics, stage history and replay download; the replay plays,
  // pauses, seeks and changes rate.
  await openHistoricalRun(archived);
  await sim.getByText("Minimum hold (mm)", { exact: true }).waitFor();
  await sim.getByRole("heading", { name: "Stage history" }).waitFor();
  await sim.getByRole("region", { name: "Run files" }).getByRole("link", { name: /Replay video/ }).waitFor();
  const video = sim.getByRole("region", { name: "Run monitor" }).locator("video");
  await video.waitFor();
  assert.equal(await video.getAttribute("src"), "/api/runs/" + archived + "/replay");
  const transport = sim.getByRole("region", { name: "Run monitor" }).locator("media-controller");
  const play = transport.locator("media-play-button");
  await transport.hover();
  await play.click();
  await transport.locator("media-play-button:not([mediapaused])").waitFor();
  await play.click();
  const seek = await video.evaluate(async (v) => {
    if (v.readyState < 1)
      await new Promise((ok, fail) => {
        v.addEventListener("loadedmetadata", ok, { once: true });
        setTimeout(() => fail(Error("No replay metadata")), 20000);
      });
    v.currentTime = Math.min(v.duration / 2, 1);
    return new Promise((ok, fail) => {
      v.addEventListener(
        "seeked",
        () => ok(v.videoWidth > 0 && v.currentTime > 0),
        { once: true },
      );
      setTimeout(() => fail(Error("Replay seek timed out")), 20000);
    });
  });
  assert.equal(seek, true);
  await play.click();
  await transport.locator("media-play-button:not([mediapaused])").waitFor();
  await play.click();
  assert.equal(await video.evaluate(v => v.paused), true);
  await transport.locator("media-playback-rate-button").click();
  assert.notEqual(await video.evaluate(v => v.playbackRate), 1);
  // The selected run stays selected while another preset is chosen and across a page change.
  await sim.getByRole("link", { name: "Back to Run history" }).click();
  await sim.getByRole("link", { name: "New run", exact: true }).click();
  await choose(selector, archived);
  await selectPreset("mujoco");
  assert.equal(await selectedValue(selector), archived);
  await nav.getByRole("link", { name: "Spatial", exact: true }).click();
  await nav.getByRole("link", { name: "Simulation", exact: true }).click();
  await video.waitFor();
  assert.equal(await selectedValue(selector), archived);
  // An agentic run with a right wrist camera shows that frame, and a paired workcell run shows the
  // simulation and D455 frames side by side.
  const dojo = await findArchive("agentic", (run) => run.views.includes("right-wrist"));
  if (dojo) {
    await choose(selector, dojo);
    await sim.getByRole("button", { name: "Right wrist", exact: true }).click();
    const wrist = sim.getByAltText("Right wrist");
    await wrist.waitFor();
    assert.ok(
      await wrist.evaluate(async (img) => {
        await img.decode();
        return img.naturalWidth > 0;
      }),
    );
    assert.match(await wrist.getAttribute("src"), new RegExp(dojo));
  }
  const pair = await findArchive("workcell", (run) => run.views.includes("frame") && run.views.includes("real"));
  assert.ok(pair);
  await choose(selector, pair);
  await sim.getByRole("button", { name: "Side by side" }).click();
  for (const label of ["Isaac simulation", "D455 observation"]) {
    const img = sim.getByAltText(label);
    await img.waitFor();
    await img.evaluate((node) => node.decode());
    assert.ok((await img.getAttribute("src")).includes(pair));
  }
  // Optional: --launch or --grasp submits a run and waits for its replay (and a passed grasp).
  const grasp = process.argv.includes("--grasp");
  if (process.argv.includes("--launch") || grasp) {
    await selectPreset(grasp ? "isaac-grasp" : "mujoco");
    await sim.getByRole("button", { name: "Start simulation" }).click();
    await sim.getByText("Run submitted", { exact: true }).waitFor();
    const id = await selectedValue(selector);
    assert.match(id, grasp ? /^web-isaac-grasp-/ : /^web-mujoco-/);
    console.log("Run", id);
    if (grasp)
      await sim.getByAltText("Live simulation").waitFor({ timeout: 240000 });
    await sim
      .getByAltText("Selected run observation")
      .or(sim.locator("video"))
      .first()
      .waitFor({ timeout: 240000 });
    await sim.locator('video[src="/api/runs/' + id + '/replay"]').waitFor({ timeout: 240000 });
    const result = await (await ctx.request.get(new URL("/api/runs/" + id + "/status", simUrl).href)).json();
    assert.equal(result.id, id);
    assert.equal(result.replay, true);
    if (grasp) assert.equal(result.status, "grasp_passed");
    console.log("Completed simulation", id, result.status);
  }
  await nav.getByRole("link", { name: "Spatial", exact: true }).click();
  await page.route("**/api/monitor", (r) =>
    r.fulfill({ status: 503, body: "offline" }),
  );
  // Losing the camera and arm monitor keeps the Onboard Computer online in the sidebar, because its
  // counters are recorded independently; the live joints and arm models go away.
  await page.waitForFunction(() => document.querySelector(".app-sidebar .device-card")?.getAttribute("aria-label")?.includes("Onboard Computer Online"));
  await page.getByText("Live joints", { exact: true }).waitFor({ state: "detached" });
  await page.locator('canvas[data-visible-arms=""]').waitFor();
  await page.unroute("**/api/monitor");
  await page.waitForFunction(() => document.querySelector(".app-sidebar .device-card")?.getAttribute("aria-label")?.includes("Onboard Computer Online"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".mobile-panels").waitFor();
  // On a phone the world spans the screen width under the header; windows form a scrolling strip.
  await page.waitForFunction(() => {
    const canvas = document.querySelector(".spatial-world canvas").getBoundingClientRect();
    const world = document.querySelector(".spatial-world").getBoundingClientRect();
    const row = document.querySelector(".mobile-panels");
    return (
      canvas.left === 0 &&
      canvas.width === window.innerWidth &&
      canvas.top === world.top &&
      canvas.height === world.height &&
      document.documentElement.scrollWidth === window.innerWidth &&
      row.scrollWidth > row.clientWidth
    );
  });
  await assertSceneControlsAccessible();
  const phoneTabs = await page.locator(".phone-tabs").boundingBox();
  const sceneControls = await page.locator(".spatial-statusbar").boundingBox();
  assert.ok(sceneControls.y + sceneControls.height <= phoneTabs.y + 1);
  // The header actions stay reachable at phone width.
  for (const name of ["Layers", "Panels", "Hide instruments", "Enter fullscreen"])
    assert.ok(await page.getByRole("button", { name, exact: true }).isVisible(), name);
  // The phone menu reaches Simulation without horizontal scrolling.
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("dialog", { name: "All pages" }).getByRole("link", { name: "Simulation", exact: true }).click();
  await sim.getByLabel("Selected run").waitFor();
  assert.ok(
    await page
      .locator("html")
      .evaluate((html) => html.scrollWidth <= html.clientWidth + 1),
  );
  // A direct link opens Simulation with the same theme, the bare address opens Home and #spatial
  // opens Spatial, all on the same origin.
  const direct = await ctx.newPage();
  await direct.goto(simUrl.href);
  assert.equal(
    await direct
      .getByRole("navigation", { name: "Workspace" })
      .getByRole("link", { name: "Simulation" })
      .getAttribute("aria-current"),
    "page",
  );
  assert.equal(
    await direct
      .locator("html")
      .evaluate((el) => getComputedStyle(el).backgroundColor),
    rootColor,
  );
  await direct
    .getByRole("navigation", { name: "Workspace" })
    .getByRole("link", { name: "Spatial", exact: true })
    .click();
  await direct.getByRole("heading", { name: "Spatial", exact: true }).waitFor();
  assert.equal(new URL(direct.url()).origin, new URL(url).origin);
  await direct.goto(simUrl.href.split("#")[0]);
  await direct.getByRole("heading", { name: "Home", exact: true }).waitFor();
  await direct.goto(simUrl.href.split("#")[0] + "#spatial");
  await direct.getByRole("heading", { name: "Spatial", exact: true }).waitFor();
  assert.equal(new URL(direct.url()).origin, new URL(url).origin);
  // Upgrade an existing operator who previously closed the scene tile. Keep their other windows.
  await direct.evaluate(() => {
    localStorage.removeItem("dozo.layout.4");
    localStorage.removeItem("dozo.layout.3");
    localStorage.setItem(
      "dozo.layout.2",
      JSON.stringify([{ i: "health", x: 1, y: 1, w: 4, h: 7 }]),
    );
  });
  await direct.reload();
  await direct.locator(".spatial-world canvas").waitFor();
  await direct.getByTitle("Close Device status").waitFor();
  assert.equal(await direct.getByTitle("Close Camera feed").count(), 0);
  // Turning off Spatial view persists across a reload.
  await direct.getByRole("button", { name: "Panels", exact: true }).click();
  await direct
    .getByRole("button", { name: "Spatial view", exact: true, pressed: true })
    .click();
  await direct.reload();
  await direct.getByRole("button", { name: "Open spatial view" }).waitFor();
  assert.equal(await direct.locator(".spatial-world canvas").count(), 0);
  await direct.close();
  // Dataset selections remain in the gateway address bar after a reload. Old Annotation and
  // Augmentation links open that tab of the version, which keeps its tab across versions.
  const versions = await (await ctx.request.get(new URL("/api/data/versions", simUrl).href)).json();
  for (const route of ["annotation", "augmentation"]) {
    const [first, second] = versions.versions.filter((v, _, all) => v.name === all[0]?.name);
    if (!second) break;
    const address = new URL(url);
    address.hash = route;
    address.searchParams.set("version", first.id);
    await page.goto(address.href);
    const picker = page.getByRole("combobox", {name:"Version", exact:true});
    await choose(picker, second.id);
    await page.waitForURL(u => u.hash === "#data" && u.searchParams.get("version") === second.id && u.searchParams.get("tab") === route);
    await page.reload();
    await picker.waitFor();
    await page.locator('[role="combobox"][value="' + second.id + '"]').waitFor();
  }
  assert.deepEqual(errors, []);
  console.log("Passed workcell browser checks");
} finally {
  await browser.close();
}
