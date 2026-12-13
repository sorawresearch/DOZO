// The Scene editor as an operator uses it: placing and transforming assets with undo and redo, immutable scene
// revisions, Back and Forward over a dirty editor (also in a browser without the Navigation API), the scene file
// manager, GPU admission for scene runs, workspace task templates and their launch acknowledgements, a pinned
// composition on a Simulation Computer without MuJoCo, a stale-editor save conflict, live run frames, the
// demonstration setup guide, and then the policy workflow in scene-policy.mjs.
// Run by workbench/tests/simulation_fixture.py in its default run. Disposable archive: the harness serves the
// built workbench from a temporary research root on a loopback gateway, so the actual scene catalog, geometry and
// immutable storage are exercised. Native GPU and external downloads are exercised against the deployed
// Simulation Computer. Here reportGpu() sets the GPU state the launch endpoint reports for each check, and scene
// run launches are answered by route stubs, so no native job starts.
import { choose, reportGpu, selectedValue } from "./controls.mjs";
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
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
  await reportGpu(page, () => gpu, { mujoco_cpu_render: false });
  // The sidebar opens an empty Scene editor that says how to start a demonstration.
  await page.goto(origin + "/workbench/#simulation");
  const editor = page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Scene editor", exact: true });
  await editor.click();
  await page
    .getByRole("heading", { name: "Scene editor", exact: true })
    .waitFor();
  await page.getByText("Scene is empty.").waitFor();
  await page.getByText(/To record a demonstration, place a robot/).waitFor();
  assert.equal(await page.getByText(/Demonstration setup · Step/).count(), 0);
  // A named empty floor can be saved for preview. A blank name still needs correction.
  const saveScene = button("Save scene");
  const sceneName = page.getByLabel("Scene name", { exact: true });
  await sceneName.fill("Floor");
  assert.ok(await saveScene.isEnabled());
  await sceneName.fill(" ");
  const sceneWrites = [];
  const onWrite = r => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/scenes") sceneWrites.push(r.url()); };
  page.on("request", onWrite);
  assert.ok(await saveScene.isEnabled());
  await saveScene.click();
  await page.getByText("Name the scene to save it.", { exact: true }).waitFor();
  assert.ok(await sceneName.evaluate(el => el === document.activeElement));
  page.off("request", onWrite);
  assert.deepEqual(sceneWrites, []);
  assert.equal(await sceneName.getAttribute("aria-invalid"), "true");
  assert.equal(await sceneName.getAttribute("aria-describedby"), "studio-save-issue");
  await page.getByLabel("Scene name", { exact: true }).fill("Bench layout");
  // A robot alone is placed at once; Run simulation waits until the scene is saved. A cube dragged onto the
  // viewport is placed there, and its position (m) and rotation (degrees) are edited in the inspector.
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
  // Undo and redo step through object edits. Inside a text field the shortcut stays the field's own.
  const rotationZ = page.getByLabel("Rotation Z", { exact: true });
  const findAsset = page.getByPlaceholder("Find an asset");
  await findAsset.fill("cube");
  await findAsset.press("ControlOrMeta+z");
  assert.equal(await findAsset.inputValue(), "");
  assert.equal(await rotationZ.inputValue(), "45");
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("ControlOrMeta+z");
  await page.waitForFunction(() => document.querySelector('[aria-label="Rotation Z"]')?.value === "0");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await page.waitForFunction(() => document.querySelector('[aria-label="Rotation Z"]')?.value === "45");
  await button("Undo").click();
  await page.keyboard.press("Control+y");
  await page.waitForFunction(() => document.querySelector('[aria-label="Rotation Z"]')?.value === "45");
  assert.ok(await button("Redo").isDisabled());
  // A placed asset goes to a free spot instead of into the arm at the origin. Undo takes it away again.
  await button("Place Yellow cube").click();
  await tree.getByRole("button", { name: "cube-2" }).waitFor();
  assert.notDeepEqual(
    [await page.getByLabel("Position X", { exact: true }).inputValue(), await page.getByLabel("Position Y", { exact: true }).inputValue()],
    ["0", "0"],
  );
  await button("Undo").click();
  await tree.getByRole("button", { name: "cube-2" }).waitFor({ state: "detached" });
  // Save scene stores an immutable revision and puts its content-addressed ID in the address.
  await button("Save scene").click();
  await page.waitForURL((url) =>
    /^scene-[0-9a-f]{64}$/.test(url.searchParams.get("scene") || ""),
  );
  const saved = new URL(page.url()).searchParams.get("scene"),
    link = page.url();
  // Older browsers report Back after moving. Opening a saved file replaces the editor
  // address, so restoring by its original URL would swallow every subsequent traversal.
  const fallback = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  await fallback.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
  await fallback.goto(origin + "/workbench/#home");
  await fallback.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Scene editor", exact: true }).click();
  await fallback.getByRole("button", { name: "Open scene", exact: true }).click();
  await fallback.getByRole("dialog", { name: "Scene files" }).getByRole("button", { name: /^Bench layout/ }).click();
  await fallback.waitForURL(link);
  const fallbackName = fallback.getByLabel("Scene name", { exact: true });
  await fallbackName.fill("Keep the restored scene");
  await fallback.evaluate(() => history.back());
  await decideDraft(fallback, "Discard unsaved scene changes?");
  await fallback.waitForURL(link);
  assert.equal(await fallbackName.inputValue(), "Keep the restored scene");
  await fallback.evaluate(() => history.back());
  await decideDraft(fallback, "Discard unsaved scene changes?", "Discard changes");
  await fallback.waitForURL("**/#home");
  await fallback.goForward();
  await fallback.waitForURL(link);
  await fallback.waitForFunction(() => document.querySelector(".studio-canvas canvas")?.dataset.objects === "2");
  assert.equal(await fallbackName.inputValue(), "Bench layout");
  await fallback.close();
  // Set up a demonstration switches the run type and focuses the launch settings. The stored revision holds both
  // assets with the edited transform, and a reload reopens it with Scene editor marked in the sidebar.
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
  assert.equal(await editor.getAttribute("aria-current"), "page");
  assert.equal(new URL(page.url()).searchParams.get("scene"), saved);
  assert.equal(
    await page.getByLabel("Position X", { exact: true }).inputValue(),
    "0.22",
  );
  // Saving an edit creates a new revision and leaves the earlier one intact.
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
  // Checkpoint links use target="_top". Follow one, then return to the edited
  // record without replacing the document or leaving stale objects on the canvas.
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);
  await page.evaluate(href => {
    const a = document.createElement("a");
    a.target = "_top";
    a.href = href;
    document.body.append(a);
    a.click();
    a.remove();
  }, link);
  await tree.getByRole("button", {name: "cube-1"}).waitFor();
  await page.goBack();
  await page.waitForURL(u => u.searchParams.get("scene") === latest);
  await page.waitForFunction(() => document.querySelector(".studio-canvas canvas")?.dataset.objects === "1");
  assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin);
  // The scene file manager renames, files into a folder, favorites, searches, filters, trashes and restores a
  // file, the folder field suggests existing folders, and opening an older revision restores its link.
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
  // The online library and its package details open over the editor and close on Escape.
  await button("Browse online library").click();
  await page.getByLabel("Dataset URL or repository").waitFor();
  await page.getByRole("button", { name: "Package details" }).click();
  await page.getByLabel("USD file inside package").waitFor();
  await page.keyboard.press("Escape");
  // MuJoCo demonstrations preselect the placed robot and can run while the GPU is ready.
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
  // Without a free CUDA GPU the editor says so and holds Run, in words for the operator rather than the probe's.
  gpu = { ready: false, message: "Local probe text" };
  const noGpu = simulation.getByText("The Simulation Computer has no usable CUDA GPU. Every scene simulation on this computer needs a free CUDA GPU.");
  await noGpu.waitFor();
  assert.equal(await simulation.getByText("Local probe text").count(), 0);
  assert.ok(await button("Run simulation").isDisabled(), "Run waits for a free GPU.");
  assert.equal(await button("Run simulation").getAttribute("aria-describedby"), "scene-run-gpu");
  gpu = { ready: true, message: "GPU ready" };
  await noGpu.waitFor({ state: "detached" });
  // Another job can still take the GPU between the status read and the launch.
  await page.route("**/api/scenes/runs", r => r.request().method() === "POST"
    ? r.fulfill({ status: 409, json: { error: "CUDA GPU unavailable" } }) : r.fallback());
  await page.getByRole("button", { name: "Run simulation", exact: true, disabled: false }).click();
  await simulation.getByText("The Simulation Computer has no usable CUDA GPU. Try again when it is free.").waitFor();
  await page.unroute("**/api/scenes/runs");
  // A Preview setup saves as a workspace task template; a goal range whose maximum is below its minimum is
  // marked invalid and cannot be saved.
  await simulation.getByRole("group", {name:"Run type"}).getByRole("button",{name:"Preview", exact:true}).click();
  await simulation.getByText("Save as a workspace task template",{exact:true}).click();
  await simulation.getByLabel("Template name",{exact:true}).fill("Parcel position");
  await choose(simulation.getByLabel("Evaluate final position"), "cube-1");
  await simulation.getByLabel("Minimum (m)").fill("0.01");
  await simulation.getByLabel("Maximum (m)").fill("0");
  const invalidWrites = [];
  const watchTemplate = r => { if (r.method() === "POST" && r.url().endsWith("/api/scenes/templates")) invalidWrites.push(r.url()); };
  page.on("request", watchTemplate);
  await simulation.getByRole("button", {name:"Save template", exact:true}).click();
  assert.ok(await simulation.getByLabel("Maximum (m)").evaluate(el => el === document.activeElement));
  page.off("request", watchTemplate);
  assert.deepEqual(invalidWrites, []);
  assert.equal(await simulation.getByLabel("Maximum (m)").getAttribute("aria-invalid"), "true");
  await simulation.getByLabel("Maximum (m)").fill("0.25");
  const save = page.waitForResponse(r => r.url().endsWith("/api/scenes/templates") && r.request().method()==="POST");
  await simulation.getByRole("button",{name:"Save template",exact:true}).click();
  assert.equal((await save).status(),201);
  // A second page runs the saved template from Simulation. `pickTemplate` selects it there.
  const library = await browser.newPage();
  await library.goto(origin + "/workbench/#simulation");
  const pickTemplate = () => choose(library.getByLabel("Saved task template"), "Parcel position");
  const savedTask = library.getByRole("button", { name: "Run saved task", exact: true });
  const historyLink = library.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Run history", exact: true });
  await pickTemplate();
  // A user can leave during the catalog read or after the server accepted a launch.
  // Never start a native job in this fixture.
  let launches = 0;
  const delayedLaunch = Promise.withResolvers();
  await library.route("**/api/scenes/runs", async route => {
    if (route.request().method() !== "POST") return route.continue();
    launches++;
    await delayedLaunch.promise;
    await route.fulfill({ status: 202, json: { id: "scene-run-" + "8".repeat(32), scene_id: saved } });
  });
  const preparing = Promise.withResolvers();
  await library.route("**/api/scenes/catalog", route => preparing.resolve(route), { times: 1 });
  const cancelled = library.waitForEvent("requestfailed", req => req.url().endsWith("/api/scenes/catalog"));
  await savedTask.click();
  const read = await preparing.promise;
  assert.ok(await savedTask.isDisabled());
  await historyLink.click();
  await library.getByRole("heading", { name: "Run history", exact: true }).waitFor();
  await read.fulfill({ json: { revision: "superseded", operator: true } });
  await cancelled;
  assert.equal(launches, 0);
  await library.goBack();
  // Leaving after the launch was sent still lets its late acceptance clear the request key, without pulling the
  // page back from Run history, and only one launch is sent.
  await pickTemplate();
  const submitting = library.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/api/scenes/runs"));
  await savedTask.click();
  const submittedTask = (await submitting).postDataJSON();
  assert.match(submittedTask.template_revision, /^[a-f0-9]{64}$/);
  assert.ok(await savedTask.isDisabled());
  await historyLink.click();
  await library.getByRole("heading", { name: "Run history", exact: true }).waitFor();
  delayedLaunch.resolve();
  await library.waitForFunction(key => !Object.values(sessionStorage).includes(key), submittedTask.request_id);
  assert.equal(new URL(library.url()).hash, "#runs");
  assert.equal(launches, 1);
  await library.goBack();
  // A status poll that fails while the server accepts the launch must not drop its acknowledgement,
  // or the button comes back and a second click starts a duplicate run.
  await pickTemplate();
  const acceptedId = "scene-run-" + "9".repeat(32), accepting = Promise.withResolvers();
  await library.unroute("**/api/scenes/runs");
  await library.route("**/api/scenes/runs", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await accepting.promise;
    await route.fulfill({ status: 202, json: { id: acceptedId, scene_id: saved } });
  });
  let pollDown = false;
  await library.route("**/api/launch*", route => pollDown ? route.fulfill({ status: 503, json: { error: "Status unavailable" } }) : route.continue());
  const posted = library.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/api/scenes/runs"));
  await savedTask.click();
  await posted;
  pollDown = true;
  await library.waitForResponse(r => r.url().includes("/api/launch") && r.status() === 503, { timeout: 30000 });
  await library.waitForTimeout(300);
  pollDown = false;
  accepting.resolve();
  await library.waitForURL(url => url.searchParams.get("sceneRun") === acceptedId, { timeout: 15000 });
  await library.unroute("**/api/launch*");
  // The fixture host has no CUDA GPU. The composition checks below run as if one were free.
  await reportGpu(library);
  await library.goBack();
  await pickTemplate();
  await library.getByRole("link",{name:"Open saved composition"}).click();
  await library.waitForFunction(() => document.querySelector('input[maxlength="80"]')?.value === "Parcel position");
  assert.equal(await selectedValue(library.getByLabel("Evaluate final position")),"cube-1");
  assert.equal(await library.getByLabel("Maximum (m)").inputValue(),"0.25");
  // A linked template must not launch the default Isaac preview while its pinned inputs are unknown.
  const launch = library.getByRole("button", { name: "Run simulation", exact: true });
  const reading = Promise.withResolvers();
  await library.route("**/api/scenes/templates/*", route => reading.resolve(route), { times: 1 });
  await library.reload();
  const pendingComposition = await reading.promise;
  await library.getByText("Opening saved composition…").waitFor();
  await library.getByText("Run a simulation to see its native frames, replay and scores here.").waitFor();
  assert.ok(await launch.isDisabled());
  await pendingComposition.fulfill({ status: 503, json: { error: "Template temporarily unavailable" } });
  await library.getByText(/Template temporarily unavailable/).waitFor();
  assert.ok(await launch.isDisabled());
  await library.getByRole("group", { name: "Scene simulation settings" }).getByRole("button", { name: "Retry" }).click();
  await library.getByRole("button", { name: "MuJoCo", exact: true, pressed: true }).waitFor();
  assert.ok(await launch.isEnabled());
  // Opening a dialog rewrites the editor's address. A run the server accepted meanwhile is still acknowledged.
  const editorRun = "scene-run-" + "7".repeat(32), editorAccepting = Promise.withResolvers();
  await library.unroute("**/api/scenes/runs");
  await library.route("**/api/scenes/runs", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await editorAccepting.promise;
    await route.fulfill({ status: 202, json: { id: editorRun, scene_id: saved } });
  });
  const editorPost = library.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/api/scenes/runs"));
  await launch.click();
  await editorPost;
  await library.getByRole("button", { name: "Browse online library" }).click();
  await library.waitForURL(url => url.searchParams.get("assets") === "online");
  editorAccepting.resolve();
  await library.waitForURL(url => url.searchParams.get("sceneRun") === editorRun, { timeout: 15000 });
  await library.keyboard.press("Escape");
  await library.unroute("**/api/scenes/runs");
  await library.route("**/api/scenes/runs", route => route.request().method() === "POST"
    ? route.fulfill({ status: 202, json: { id: "scene-run-" + "8".repeat(32), scene_id: saved } }) : route.continue());
  // A Simulation Computer without MuJoCo (the studio component off) can still edit a pinned composition and save a
  // new revision. Page search keeps Scene editor and Scene recordings but lists no World transfer, and Run waits
  // until another engine is chosen.
  await library.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await response.text() +
      "\nwindow.dozoSite.research_components = { ...window.dozoSite.research_components, studio: false };" });
  });
  await library.reload();
  await library.getByText("MuJoCo is disabled on this Simulation Computer.", { exact: true }).waitFor();
  await library.getByRole("button", {name:"Search pages"}).click();
  const finder = library.getByRole("dialog", {name:"Search pages"});
  await finder.getByRole("option", {name:/^Scene editor/}).waitFor();
  await finder.getByRole("option", {name:/Scene recordings/}).waitFor();
  assert.equal(await finder.getByRole("option", {name:/World transfer/}).count(), 0);
  await library.keyboard.press("Escape");
  assert.ok(await launch.isDisabled());
  await library.getByLabel("Maximum (m)").fill("0.3");
  const update = library.waitForResponse(r => r.url().endsWith("/api/scenes/templates") && r.request().method() === "POST");
  await library.getByRole("button", { name: "Save new revision", exact: true }).click();
  const revision = await update;
  assert.equal(revision.status(), 201);
  assert.equal(revision.request().postDataJSON().inputs.engine, "mujoco");
  assert.equal(revision.request().postDataJSON().goal.max_m, 0.3);
  assert.ok(await launch.isDisabled());
  await library.getByRole("button", { name: "Isaac Sim", exact: true }).click();
  await library.getByRole("button", { name: "Run simulation", disabled: false, exact: true }).waitFor();
  await library.close();
  // A stale editor retains the draft; saving a copy preserves both versions. A second page edits the newest
  // revision while another writer changes the file's details: New scene and an address change ask first, the save
  // is refused (409) with the draft kept, and Save a copy records the revision it was copied from.
  const second = await browser.newPage({viewport:{width:1440, height:920}});
  const latestUrl = new URL(link);
  latestUrl.searchParams.set("scene", latest);
  await second.goto(latestUrl.href);
  await second.getByLabel("Scene name", {exact:true}).fill("Unsaved local edits");
  await second.getByRole("button",{name:"New scene",exact:true}).click();
  await second.getByRole("dialog",{name:"Discard unsaved scene changes?"}).getByRole("button",{name:"Cancel"}).click();
  assert.equal(await second.getByLabel("Scene name",{exact:true}).inputValue(),"Unsaved local edits");
  await second.evaluate(() => {location.hash = "training";});
  await decideDraft(second, "Discard unsaved scene changes?", "Escape");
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
  // On a phone the editor does not scroll sideways.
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
