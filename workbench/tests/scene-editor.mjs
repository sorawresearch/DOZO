import { choose, selectedValue } from "./controls.mjs";
// Disposable archive: exercises the actual scene catalog, geometry and immutable storage.
// Native GPU and external downloads are exercised against the deployed research host.
import assert from "node:assert/strict";
import { scenePolicyWorkflow } from "./scene-policy.mjs";
import { chromium } from "playwright-core";

const { origin } = JSON.parse(process.argv[2]);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
});
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 920 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  // The fixture host may have no CUDA GPU; the GPU state the launch endpoint reports is set per check.
  let gpu = { ready: true, message: "GPU ready" };
  await page.route("**/api/launch", async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    // Always read a full body and hand back one without a validator, so a cached copy never hides a GPU change.
    const { "if-none-match": _, ...headers } = r.request().headers();
    const response = await r.fetch({ headers });
    const { etag: __, ...kept } = response.headers();
    r.fulfill({ status: 200, headers: kept, json: { ...(await response.json()), gpu } });
  });
  await page.goto(origin + "/workbench/#simulation");
  await page.getByRole("link", { name: "Scene editor", exact: true }).click();
  await page
    .getByRole("heading", { name: "Scene editor", exact: true })
    .waitFor();
  await page.getByText("Scene is empty.").waitFor();
  await page.getByText(/To record a demonstration, place a robot/).waitFor();
  assert.equal(await page.getByText(/Demonstration setup · Step/).count(), 0);
  await page.getByLabel("Scene name", { exact: true }).fill("Bench layout");
  await button("Place RoArm-M3").click();
  await page.getByText(/before recording a demonstration/).waitFor();
  assert.ok(await button("Run simulation").isDisabled());
  await page.waitForFunction(
    () =>
      document.querySelector(".studio-canvas canvas")?.dataset.objects === "1",
  );
  const canvas = page.getByRole("img", { name: "3D scene viewport" });
  const boxHandle = page.locator('[draggable=true][data-asset="cube"]');
  await boxHandle.dragTo(canvas, { targetPosition: { x: 180, y: 240 } });
  const tree = page.getByRole("region", { name: "Scene objects" });
  await tree.getByRole("button", { name: "cube-1" }).waitFor();
  await page.getByLabel("Position X", { exact: true }).fill("0.22");
  await page.getByLabel("Position X", { exact: true }).press("Enter");
  await page.getByLabel("Rotation Z", { exact: true }).fill("45");
  await page.getByLabel("Rotation Z", { exact: true }).press("Enter");
  await button("Save scene").click();
  await page.waitForURL((url) =>
    /^scene-[0-9a-f]{64}$/.test(url.searchParams.get("scene") || ""),
  );
  const saved = new URL(page.url()).searchParams.get("scene"),
    link = page.url();
  await button("Set up a demonstration").click();
  assert.equal(await button("Demonstrations").getAttribute("aria-pressed"), "true");
  assert.ok(await page.locator(".sr-launch").evaluate(node => node === document.activeElement));
  const rec = await (
    await page.request.get(origin + "/api/scenes/" + saved)
  ).json();
  assert.deepEqual(
    rec.objects.map((o) => o.asset_id),
    ["roarm-m3", "cube"],
  );
  assert.equal(rec.objects[1].position_m[0], 0.22);
  assert.equal(rec.objects[1].rotation_deg[2], 45);
  await page.reload();
  await tree.getByRole("button", { name: "cube-1" }).click();
  assert.equal(
    await page.getByLabel("Position X", { exact: true }).inputValue(),
    "0.22",
  );
  await button("Remove cube-1").click();
  await button("Save scene").click();
  await page.waitForURL((url) => url.searchParams.get("scene") !== saved);
  const latest = new URL(page.url()).searchParams.get("scene");
  assert.equal(
    (await (await page.request.get(origin + "/api/scenes/" + latest)).json())
      .objects.length,
    1,
  );
  assert.equal(
    (await (await page.request.get(origin + "/api/scenes/" + saved)).json())
      .objects.length,
    2,
  );
  await button("New scene").click();
  await page.getByText("Scene is empty.").waitFor();
  await button("Open scene").click();
  const files = page.getByRole("dialog", {name:"Scene files"});
  await files.getByRole("button",{name:"Manage Bench layout", exact:true}).click();
  await files.getByLabel("File name",{exact:true}).fill("Grasp bench");
  await files.getByLabel("Folder",{exact:true}).fill("Workcells");
  await files.getByLabel("Favorite",{exact:true}).check();
  await files.getByRole("button",{name:"Save file details"}).click();
  await files.getByRole("heading",{name:"Grasp bench"}).waitFor();
  await files.getByRole("button",{name:"All files"}).click();
  await files.getByRole("button",{name:"Favorites",exact:true}).click();
  await files.getByLabel("Search files").fill("bench");
  await choose(files.getByLabel("Filter by folder"), {label:"Workcells"});
  await files.getByRole("button",{name:"Manage Grasp bench"}).click();
  const folderInput = files.getByRole("combobox", {name:"Folder", exact:true});
  await folderInput.fill("Work");
  await files.getByRole("option", {name:"Workcells", exact:true}).waitFor();
  await folderInput.press("ArrowDown");
  await files.locator("[role=option][data-highlighted]").filter({hasText:"Workcells"}).waitFor();
  await folderInput.press("Enter");
  await page.waitForFunction(() => document.querySelector('input[aria-label="Folder"]')?.value === "Workcells");
  await files.getByRole("button",{name:"Move to Trash"}).click();
  await page.getByRole("dialog",{name:"Move to Trash?"}).getByRole("button",{name:"Move file to Trash"}).click();
  await files.getByRole("button",{name:"Manage Grasp bench"}).click();
  await files.getByRole("button",{name:"Restore file"}).click();
  await files.getByRole("button",{name:"Manage Grasp bench"}).click();
  await files.getByRole("button", {name:new RegExp(saved.slice(6, 18))}).click();
  await page.waitForURL(link);
  await button("Browse asset sources").click();
  await page.getByLabel("Dataset URL or repository").waitFor();
  await page.getByRole("button", { name: "Package details" }).click();
  await page.getByLabel("USD file inside package").waitFor();
  await page.keyboard.press("Escape");
  const simulation = page.getByRole("region", { name: "Scene simulation" });
  const mujoco = simulation.getByRole("group", { name: "Physics engine" }).getByRole("button", { name: "MuJoCo", exact: true });
  await mujoco.click();
  assert.equal(await mujoco.getAttribute("aria-pressed"), "true");
  const demonstrations = simulation.getByRole("group", { name: "Run type" }).getByRole("button", { name: "Demonstrations", exact: true });
  await demonstrations.click();
  assert.equal(await demonstrations.getAttribute("aria-pressed"), "true");
  assert.equal(
    await selectedValue(page.getByLabel("Demonstration robot")),
    "roarm-m3-1",
  );
  assert.equal(await button("Run simulation").isEnabled(), true);
  // Without a free CUDA GPU the editor says so before Run.
  gpu = { ready: false, message: "CUDA GPU unavailable" };
  await simulation.getByText("need a free CUDA GPU on the Simulation Computer, which reports: CUDA GPU unavailable.", { exact: false }).waitFor();
  gpu = { ready: true, message: "GPU ready" };
  await simulation.getByText("need a free CUDA GPU", { exact: false }).waitFor({ state: "detached" });
  await simulation.getByRole("group", {name:"Run type"}).getByRole("button",{name:"Preview", exact:true}).click();
  await simulation.getByText("Save as a workspace task template",{exact:true}).click();
  await simulation.getByLabel("Template name",{exact:true}).fill("Parcel position");
  await simulation.getByLabel("Evaluate final position").selectOption("cube-1");
  await simulation.getByLabel("Minimum (m)").fill("0.01");
  await simulation.getByLabel("Maximum (m)").fill("0.25");
  const save = page.waitForResponse(r => r.url().endsWith("/api/scenes/templates") && r.request().method()==="POST");
  await simulation.getByRole("button",{name:"Save template",exact:true}).click();
  assert.equal((await save).status(),201);
  const library = await browser.newPage();
  await library.goto(origin + "/workbench/#simulation");
  await library.getByLabel("Saved task template").selectOption("Parcel position");
  await library.getByRole("link",{name:"Open saved composition"}).click();
  await library.waitForFunction(() => document.querySelector('input[maxlength="80"]')?.value === "Parcel position");
  assert.equal(await library.getByLabel("Evaluate final position").inputValue(),"cube-1");
  assert.equal(await library.getByLabel("Maximum (m)").inputValue(),"0.25");
  await library.close();
  // A stale editor retains the draft; saving a copy preserves both versions.
  const second = await browser.newPage({viewport:{width:1440, height:920}});
  const latestUrl = new URL(link);
  latestUrl.searchParams.set("scene", latest);
  await second.goto(latestUrl.href);
  await second.getByLabel("Scene name", {exact:true}).fill("Unsaved local edits");
  await second.getByRole("button",{name:"New scene",exact:true}).click();
  await second.getByRole("dialog",{name:"Discard unsaved scene changes?"}).getByRole("button",{name:"Cancel"}).click();
  assert.equal(await second.getByLabel("Scene name",{exact:true}).inputValue(),"Unsaved local edits");
  const navPrompt = second.waitForEvent("dialog").then(async d => {
    assert.match(d.message(), /unsaved scene changes/i); await d.dismiss();
  });
  await second.evaluate(() => {location.hash = "training";});
  await navPrompt;
  assert.equal(new URL(second.url()).hash,"#simulation");
  const detail = await (await page.request.get(origin + "/api/scenes/" + latest)).json();
  const catalog = await (await page.request.get(origin + "/api/scenes/catalog")).json();
  const conflictUpdate = await page.request.post(origin + "/api/scenes/files/" + detail.file.id, {
    headers: {Origin: origin, "X-Workcell-Action":"scene", "X-Dozo-Config":catalog.revision},
    data: {action:"edit", version:detail.file.version, name:"Grasp bench", folder:"Fixture lab", favorite:true}
  });
  assert.equal(conflictUpdate.status(),200);
  const conflict = second.waitForResponse(r => r.url().endsWith("/api/scenes") && r.request().method()==="POST");
  await second.getByRole("button",{name:"Save scene",exact:true}).click();
  assert.equal((await conflict).status(),409);
  await second.getByText(/This scene file changed/).waitFor();
  assert.equal(await second.getByLabel("Scene name",{exact:true}).inputValue(),"Unsaved local edits");
  await second.getByRole("button",{name:"Save a copy",exact:true}).click();
  const copyDialog=second.getByRole("dialog",{name:"Save a copy",exact:true});
  await copyDialog.getByLabel("New file name").fill("Recovered layout");
  await copyDialog.getByRole("button",{name:"Save copy"}).click();
  await second.waitForURL(url => url.searchParams.get("scene") !== latest);
  const copy = await (await page.request.get(origin + "/api/scenes/" + new URL(second.url()).searchParams.get("scene"))).json();
  assert.equal(copy.copied_from,latest);
  assert.equal(copy.file.name,"Recovered layout");
  await second.close();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page
      .locator("html")
      .evaluate((el) => el.scrollWidth - el.clientWidth),
    0,
  );
  // A running worker can publish multiple images while its job timestamp holds steady.
  // Verify the visible <img> issues fresh GETs even when the immutable run identity is unchanged.
  const liveId = "scene-run-" + "f".repeat(32);
  const path = "/api/scenes/runs/" + liveId;
  const imagePath = path + "/files/frame.jpg";
  let tick = 0;
  const frames = new Set();
  await page.route("**" + imagePath + "?*", async (intercept) => {
    frames.add(new URL(intercept.request().url()).searchParams.get("frame"));
    await intercept.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN4dZAHAAQRAg34lvJtAAAAAElFTkSuQmCC",
        "base64",
      ),
    });
  });
  await page.route("**" + path, (intercept) =>
    intercept.fulfill({
      json: {
        id: liveId,
        scene_id: saved,
        scene_revision: saved.slice(6),
        state: "running",
        mode: "preview",
        engine: "isaac",
        created_at: 100,
        updated_at: 100,
        stage: "Physics",
        progress: 0.3,
        latest_frame: imagePath,
        frame_revision: String(++tick),
        replay: null,
        report: null,
        log: null,
        demonstrations: null,
      },
    }),
  );
  await page.goto(link.replace("#", "&sceneRun=" + liveId + "#"));
  await page.getByAltText("Latest native simulation frame").waitFor();
  await page.waitForRequest(
    (r) =>
      new URL(r.url()).pathname === imagePath &&
      new URL(r.url()).searchParams.get("frame") === "2",
  );
  assert.ok(frames.has("1"));
  // The recording entry starts with an empty scene. Preparing the run never submits it.
  const submitted = [];
  await page.route("**/api/scenes/runs", route => {
    if (route.request().method() === "POST") submitted.push(route.request().postData());
    return route.fulfill({ json: { runs: [] } });
  });
  await page.goto(origin + "/workbench/?scope=scene#runs");
  await page.getByText("No scene recordings yet").waitFor();
  assert.equal(await page.getByText("No matching scene recordings.").count(), 0);
  await page.getByRole("link", { name: "Set up a demonstration" }).click();
  const guide = page.locator(".studio-recording");
  await guide.getByText("Demonstration setup · Step 1 of 3").waitFor();
  assert.match(await guide.innerText(), /Asset library.*Save scene.*recording settings/);
  assert.ok(await guide.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
  }));
  assert.equal(await button("Set up a demonstration").count(), 0);
  assert.equal(await button("Preview").getAttribute("aria-pressed"), "true");
  assert.ok(await button("Demonstrations").isDisabled());
  await button("Place RoArm-M3").click();
  await guide.getByText("Demonstration setup · Step 2 of 3").waitFor();
  assert.match(await guide.innerText(), /Robot placed.*Save scene/);
  assert.equal(await button("Set up a demonstration").count(), 0);
  assert.equal(await button("Demonstrations").getAttribute("aria-pressed"), "true");
  assert.ok(await button("Run simulation").isDisabled());
  await button("Save scene").click();
  await page.waitForURL(url => url.searchParams.has("scene") && url.searchParams.get("sceneMode") === "demonstrate");
  await guide.getByText("Demonstration setup · Step 3 of 3").waitFor();
  assert.match(await guide.innerText(), /Run simulation.*to record/);
  await button("Set up a demonstration").press("Enter");
  const settings = page.getByRole("group", { name: "Scene simulation settings" });
  assert.ok(await settings.evaluate(node => node === document.activeElement));
  assert.ok(await settings.evaluate(node => {
    const top = node.getBoundingClientRect().top;
    return top >= 0 && top < window.innerHeight;
  }));
  assert.equal(await button("Demonstrations").getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "Run simulation", exact: true, disabled: false }).waitFor();
  assert.equal(await page.locator("html").evaluate(el => el.scrollWidth - el.clientWidth), 0);
  assert.deepEqual(submitted, []);
  await scenePolicyWorkflow(browser, origin, link);
  assert.deepEqual(errors, []);
  console.log(
    "Passed native scene storage, URDF placement, viewport drop, transforms, version reload, draft reset, source form and responsive editor checks.",
  );
} finally {
  await browser.close();
}
