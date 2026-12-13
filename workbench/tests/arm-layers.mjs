// Live joints and camera-to-base registration are independent measurements.
import { checkInstanceProjection } from "./spatial-instance-projection.mjs";
import { signInFixture } from "./gateway-login.mjs";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const { research } = JSON.parse(process.argv[2]);
assert.equal(new URL(research).hostname, "127.0.0.1");
const browser = await chromium.launch({channel:"chrome", args:["--enable-unsafe-swiftshader", "--use-angle=swiftshader"]});
try {
  const page = await browser.newPage();
  const modelReads = [], modelResponses = [];
  page.on("response", response => {
    if (response.url().startsWith(research + "/workbench/model/")) modelResponses.push(response.status());
  });
  page.on("request", request => {
    if (request.url().startsWith(research + "/workbench/model/")) modelReads.push(request.url());
  });
  await page.addInitScript(() => {
    window.spatialDraws = 0;
    window.spatialCloudVertices = 0;
    window.spatialFrameRequests = 0;
    const requestFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => {
      if (/\/assets\/Scene-[^/]+?\.js/.test(new Error().stack)) window.spatialFrameRequests++;
      return requestFrame(callback);
    };
    window.spatialBuffers = {bufferData:0, bufferSubData:0};
    for (const method of ["drawElements", "drawArrays", "bufferData", "bufferSubData"]) {
      const draw = WebGL2RenderingContext.prototype[method];
      WebGL2RenderingContext.prototype[method] = function(...args) {
        if (this.canvas.getAttribute("aria-label") === "Interactive workcell scene") {
          if (method in window.spatialBuffers) window.spatialBuffers[method]++;
          else window.spatialDraws++;
          if (method === "drawArrays" && args[0] === this.POINTS) window.spatialCloudVertices = args[2];
        }
        return draw.apply(this, args);
      };
    }
  });
  await signInFixture(page.context(), research);
  const identity = [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]];
  const sample = {b:0,s:0,e:0,t:0,r:0,g:0,v:1200};
  let bases = [], armALive = true, armBLive = false, armBSeen = false, world = identity;
  let armASample = sample, armAge = 0.1, delayed = false, cloudStatus = "Unavailable";
  let cameraOnline = false, monitorFailure = true, monitorDenied = false, packets = 0;
  let publishGeometry = false, partialGeometry;
  let cloudStamp = 1, cloudCount = 16, cloudFailure = false, cloudReads = 0;
  await page.route(research + "/api/cloud.ply", route => {
    cloudReads++;
    if (route.request().method() === "HEAD") return route.fulfill({status:200});
    if (cloudFailure) return route.fulfill({status:503,body:"Unavailable"});
    if (cloudCount === 25440) {
      // The 848 × 480 D455 sends a 19-byte little-endian sample every four pixels.
      const header = Buffer.from(["ply", "format binary_little_endian 1.0", "element vertex " + cloudCount,
        "property float x", "property float y", "property float z", "property uchar red", "property uchar green",
        "property uchar blue", "property ushort u", "property ushort v", "end_header", ""].join("\n"));
      const data = Buffer.alloc(19 * cloudCount);
      for (let i = 0; i < cloudCount; i++) {
        const offset = i * 19, u = (i % 212) * 4, v = Math.floor(i / 212) * 4;
        data.writeFloatLE((u - 424) / 1000, offset); data.writeFloatLE((v - 240) / 1000, offset + 4);
        data.writeFloatLE(0.6, offset + 8); data.set([10, 200, 250], offset + 12);
        data.writeUInt16LE(u, offset + 15); data.writeUInt16LE(v, offset + 17);
      }
      return route.fulfill({contentType:"application/octet-stream", body:Buffer.concat([header, data])});
    }
    const header = ["ply","format ascii 1.0","element vertex " + cloudCount,
      "property float x","property float y","property float z","property uchar red","property uchar green","property uchar blue","end_header"];
    const rows = Array.from({length:cloudCount}, (_, i) => [i * 0.001, 0.02, 0.08, 10, 200, 250].join(" "));
    return route.fulfill({body:[...header,...rows].join("\n") + "\n"});
  });
  let stalledMonitor;
  let releaseMonitor;
  const firstPoll = new Promise(resolve => { releaseMonitor = resolve; });
  await page.route(research+"/api/monitor", async route => {
    await firstPoll;
    if (stalledMonitor) await stalledMonitor;
    if (monitorDenied) return route.fulfill({status:403, json:{error:"Workspace access revoked"}});
    if (monitorFailure) return route.fulfill({status:503, json:{error:"Fixture monitor unavailable"}});
    if (armBLive) armBSeen = true;
    return route.fulfill({json:{
      updated_unix_s:Date.now()/1000 - (delayed ? 60 : 0), camera:{online:cameraOnline,frames:++packets}, metrics:null,
      arms:{arm_A:{online:armALive,age_s:armAge,sample:armASample}, arm_B:{online:armBLive,age_s:armBSeen ? 0.1 : null,sample:armBSeen ? sample : null}},
      scene:partialGeometry ?? (publishGeometry ? {points:cloudCount,cloud_stamp:cloudStamp,registered_arms:bases,cloud_status:cloudStatus,T_world_color_optical:world,
        robot_extrinsics:{arms:Object.fromEntries(bases.map(id=>[id,{status:"calibrated",T_color_optical_urdf_root:identity}]))}} : undefined),
    }});
  });
  // Participation is switched from another tab below. Read the saved settings often enough to follow it.
  await page.route("**/workbench/site.js", async route => {
    const original = await route.fetch();
    await route.fulfill({response:original, body:await original.text() + "\nwindow.dozoSite.ui.catalog_poll_ms = 500;"});
  });
  await page.goto(research+"/workbench/?panel=scene");
  const seen = (live, estimated, label) => Promise.all([
    page.locator('canvas[data-visible-arms="'+live+'"][data-estimated-arms="'+estimated+'"]').waitFor(),
    page.getByText(label, {exact:true}).waitFor(),
  ]);
  const map = page.getByRole("group", {name:"Devices on the spatial map"});
  const marker = (name, status, detail) => {
    const device = map.getByRole("group", {name,exact:true});
    return Promise.all([
      device.getByText(name + " · " + status, {exact:true}).waitFor(),
      ...(detail ? [device.getByText(detail, {exact:true}).waitFor()] : []),
    ]);
  };
  const poseIds = ids => page.locator('canvas[data-last-pose-arms="'+ids+'"]').waitFor();
  await marker("Arm channel A", "Connecting…", "Estimated base");
  releaseMonitor();
  await marker("Arm channel A", "Monitor unavailable", "Estimated base");
  await marker("Arm channel B", "Monitor unavailable", "Estimated base");
  await marker("Depth camera", "Monitor unavailable", "Position unknown");
  await poseIds("");
  assert.equal(modelReads.length, 0, "An unobserved arm must not trigger a mesh download.");
  monitorFailure = false;
  await marker("Arm channel A", "Online", "Estimated base");
  await marker("Arm channel B", "Offline", "Estimated base");
  await marker("Depth camera", "Offline");
  await seen("arm_A","arm_A","Arm A live · Reference layout");
  await heartbeats(3);
  await page.getByTitle("Reset first-person view").click();
  await marker("Depth camera", "Offline", "Position unknown");
  assert.equal(await page.getByTitle("Depth camera optical view").isDisabled(), true);
  await page.getByTitle("Scene layers and table fit").click();
  assert.equal(await page.locator(".scene-facts div").filter({hasText:"Base calibration"}).locator("dd").textContent(), "—");
  assert.equal(await page.getByRole("button", {name:"Refit table"}).isDisabled(), true);
  await page.getByLabel("Arm models").focus();
  await page.keyboard.press("Escape");
  const layerButton = page.getByRole("button", { name: "Layers", exact: true });
  await page.getByRole("group", {name:"Scene layers"}).waitFor({state:"hidden"});
  assert.ok(await layerButton.evaluate(el => el === document.activeElement));
  await layerButton.click();
  await page.getByRole("group", {name:"Scene layers"}).waitFor();
  await page.getByTitle("Reset first-person view").click();
  await page.getByRole("group", {name:"Scene layers"}).waitFor({state:"hidden"});
  assert.equal(cloudReads, 0);
  publishGeometry = true;
  await seen("arm_A","arm_A","Arm A live · Estimated base");
  assert.equal(await page.getByTitle("Depth camera optical view").isEnabled(), true);
  assert.ok(await map.locator('[data-device="arm_A"].anchored').isVisible());
  assert.ok(await map.locator('[data-device="arm_B"].anchored').isVisible());
  await seen("arm_A","arm_A","Arm A live · Estimated base");
  armASample = {...sample, v:0};
  await marker("Arm channel A", "Controller only");
  await seen("arm_A","arm_A","Arm A joint feedback · Estimated base · A: Controller only");
  armASample = {...sample, v:undefined};
  await seen("arm_A","arm_A","Arm A joint feedback · Estimated base · A: Power unverified");
  armAge = 12;
  await marker("Arm channel A", "Offline", "Last pose · Estimated base");
  await poseIds("arm_A");
  await seen("","","Arm A · Last pose");
  // A verified last pose belongs to the archive after an operator excludes the device.
  // Participation is switched on Hardware → Status. Spatial stays open in its own tab and follows the saved setting.
  await page.getByRole("button",{name:"Layers",exact:true}).click();
  const statusLink = page.getByRole("link",{name:"Device participation",exact:true});
  assert.equal(new URL(await statusLink.evaluate(a => a.href)).searchParams.get("view"),"status");
  await page.getByRole("button",{name:"Layers",exact:true}).click();
  const switchArm = async () => {
    const other = await browser.newContext();
    await signInFixture(other, research);
    const status = await other.newPage();
    await status.goto(research + "/workbench/?view=status#hardware");
    await status.getByRole("switch",{name:"Monitor Arm channel A",exact:true}).click();
    await status.getByRole("button",{name:"Save",exact:true}).click();
    await status.getByText("Unsaved participation changes.",{exact:true}).waitFor({state:"hidden"});
    await other.close();
  };
  await switchArm();
  await map.getByRole("group",{name:"Arm channel A",exact:true}).waitFor({state:"hidden"});
  await poseIds("");
  await marker("Arm channel B","Offline");
  await switchArm();
  await marker("Arm channel A","Offline","Last pose · Estimated base");
  armAge = 0.1; armASample = sample;
  await seen("arm_A","arm_A","Arm A live · Estimated base");
  const canvas = page.getByLabel("Interactive workcell scene");
  const sceneState = () => canvas.evaluate(node => ({
    sameCanvas: node === window.spatialOriginal, eye:node.dataset.eye, look:node.dataset.look, draws:window.spatialDraws
  }));
  await canvas.evaluate(node => { window.spatialOriginal = node; });
  await page.getByRole("button", {name:"Step forward"}).click();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const initialView = await sceneState(), initialModelReads = modelReads.length;
  assert.ok(initialView.draws > 0 && initialModelReads > 0);
  async function heartbeats(n) {
    for (let i=0;i<n;i++) await page.waitForResponse(r => r.url() === research + "/api/monitor");
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  }
  await map.evaluate(element => {
    window.spatialMarkerMutations = 0;
    new MutationObserver(records => { window.spatialMarkerMutations += records.length; })
      .observe(element, {subtree:true,attributes:true,characterData:true,childList:true});
  });
  const idleStart = await page.evaluate(() => ({frames:window.spatialFrameRequests, time:performance.now()}));
  await heartbeats(3);
  const idle = await page.evaluate(start => ({duration_ms:Math.round(performance.now()-start.time),
    scheduled_frames:window.spatialFrameRequests-start.frames, marker_mutations:window.spatialMarkerMutations}), idleStart);
  console.log("Static map over three heartbeats", JSON.stringify(idle));
  assert.equal(idle.scheduled_frames, 0, "Identical telemetry must leave the animation scheduler idle.");
  assert.equal(idle.marker_mutations, 0, "A changing heartbeat must not write unchanged map labels.");
  assert.deepEqual(await sceneState(), initialView, "Camera-frame counters and heartbeats alone must not draw the map.");
  assert.equal(modelReads.length, initialModelReads);
  // The last live packet must still expire if the next request never returns.
  let resume;
  stalledMonitor = new Promise(resolve => { resume = resolve; });
  await marker("Arm channel A", "Offline", "Last pose · Estimated base");
  await marker("Depth camera", "Monitor unavailable");
  stalledMonitor = null; resume();
  await marker("Arm channel A", "Online", "Estimated base");
  const initialPose = await canvas.screenshot();
  armASample = {...sample, s:1.3};
  await page.waitForResponse(async response => response.url() === research+"/api/monitor"
    && (await response.json()).arms.arm_A.sample.s === armASample.s);
  // Network delivery can precede the React update and the WebGL frame that consumes it.
  const deadline = Date.now() + 5000;
  let rendered = await canvas.screenshot();
  while (rendered.equals(initialPose) && Date.now() < deadline) rendered = await canvas.screenshot();
  assert.ok(!rendered.equals(initialPose), "The same model must move with fresh joint telemetry.");

  await page.getByTitle("Scene layers and table fit").click();
  const estimates = page.getByLabel("Show estimated bases");
  assert.equal(await estimates.isChecked(),true);
  await estimates.uncheck(); await seen("","","Live joints · Base calibration required");
  bases=["arm_A"]; await seen("arm_A","","Arm A live · Calibrated base");
  armBLive=true;
  await estimates.check(); await seen("arm_B,arm_A","arm_B","Arms A + B live · Arm B base estimated");
  armALive=false; await seen("arm_B","arm_B","Arm B live · Estimated base");
  armBLive=false; await poseIds("arm_B,arm_A"); await seen("","","Arms A + B · Last poses");
  bases=["arm_A","arm_B"]; armBLive=true;
  await seen("arm_B","","Arm B live · Calibrated base");
  await page.getByLabel("Arm models").uncheck(); await seen("","","Arm models hidden");
  await page.getByLabel("Arm models").check(); await seen("arm_B","","Arm B live · Calibrated base");
  world=null; await seen("arm_B","arm_B","Arm B live · Reference layout");
  await estimates.uncheck(); await seen("","","Live joints · Table frame unavailable");
  await marker("Arm channel B", "Online", "Position unknown");
  await marker("Depth camera", "Offline", "Position unknown");
  assert.equal(await map.locator(".anchored").count(), 0);
  await estimates.check();
  delayed=true; await marker("Arm channel B","Monitor unavailable","Last pose · Estimated base"); await seen("","","Arms A + B · Last poses");
  delayed=false; armALive=true; armASample={...sample,s:null};
  await seen("arm_B","arm_B","Arm B live · Reference layout");
  await marker("Arm channel A", "Feedback incomplete", "Last pose · Estimated base");
  cameraOnline = true;
  await marker("Depth camera", "Online", "Position unknown");
  monitorFailure = true;
  await marker("Depth camera", "Monitor unavailable", "Position unknown");
  await marker("Arm channel B", "Monitor unavailable", "Last pose · Estimated base");
  monitorFailure = false; armASample = sample; world = identity;
  await marker("Depth camera", "Online");
  await seen("arm_B,arm_A", "", "Arms A + B live · Calibrated bases");
  await poseIds("");
  await page.getByLabel("Optical frames").uncheck();
  await map.locator('[data-device="camera"]').waitFor({state:"hidden"});
  await page.getByLabel("Optical frames").check();
  await marker("Depth camera", "Online");
  cloudStatus = "Live";
  await page.getByText("16 points", {exact:true}).waitFor();
  // A heartbeat may carry devices or only part of the scene. Keep the last
  // calibrated placements and GPU geometry while missing capture evidence goes stale.
  const anchored = () => map.locator(".scene-marker").evaluateAll(markers => markers.map(m =>
    [m.dataset.device, m.classList.contains("anchored"), m.style.getPropertyValue("--map-x"), m.style.getPropertyValue("--map-y")]));
  const placements = await anchored();
  // The DOM point count can commit one frame before WebGL uploads the first cloud.
  await page.waitForFunction(() => window.spatialCloudVertices === 16);
  const initialBuffers = await page.evaluate(() => window.spatialBuffers);
  publishGeometry = false;
  await page.getByText("Last point cloud · 16 points", {exact:true}).waitFor();
  await seen("arm_B,arm_A", "", "Arms A + B live · Calibrated bases");
  assert.deepEqual(await anchored(), placements, "Missing scene geometry must not move calibrated devices");
  assert.equal(await page.getByTitle("Depth camera optical view").isEnabled(), true);
  assert.equal(await page.getByRole("button",{name:"Refit table"}).isDisabled(), true);
  assert.equal(await canvas.getAttribute("data-camera-rig-visible"), "true");
  partialGeometry = {cloud_status:"Stale", robot_extrinsics:{}};
  await heartbeats(2);
  await seen("arm_B,arm_A", "", "Arms A + B live · Calibrated bases");
  assert.deepEqual(await anchored(), placements, "An omitted nested arm map keeps its placements");
  partialGeometry = {cloud_status:"Stale", robot_extrinsics:{arms:{arm_A:{status:"calibrated"}}}};
  await heartbeats(2);
  assert.deepEqual(await anchored(), placements);
  assert.deepEqual(await page.evaluate(() => window.spatialBuffers), initialBuffers);
  assert.equal(cloudReads, 1);
  partialGeometry = undefined;
  cloudStamp++;
  publishGeometry = true;
  await page.waitForResponse(r => r.url() === research + "/api/cloud.ply");
  await page.getByText("16 points", {exact:true}).waitFor();
  await heartbeats(1);
  assert.equal(cloudReads, 2, "A repeated cloud stamp should never re-fetch the PLY.");
  const cloudStorage = await page.evaluate(() => window.spatialBuffers);
  const beforeIdentical = await sceneState();
  const readsBeforeIdentical = cloudReads;
  cloudStamp++;
  await page.waitForResponse(r => r.url() === research+"/api/cloud.ply");
  await heartbeats(2);
  const afterIdentical = await sceneState();
  const afterSameBuffers = await page.evaluate(() => window.spatialBuffers);
  const duplicate = {reads:cloudReads-readsBeforeIdentical, draws:afterIdentical.draws-beforeIdentical.draws,
    uploads:afterSameBuffers.bufferSubData-cloudStorage.bufferSubData, allocations:afterSameBuffers.bufferData-cloudStorage.bufferData};
  console.log("Republished identical depth", JSON.stringify(duplicate));
  assert.deepEqual(duplicate, {reads:1, draws:0, uploads:0, allocations:0});
  cloudStatus = "Idle";
  await page.waitForRequest(r => r.url() === research + "/api/cloud.ply" && r.method() === "HEAD");
  cloudStamp++;
  cloudStatus = "Live";
  await page.waitForRequest(r => r.url() === research + "/api/cloud.ply" && r.method() === "GET");
  await page.getByText("16 points", {exact:true}).waitFor();
  cloudFailure = true; cloudStamp++;
  await page.getByText("Last point cloud · 16 points", {exact:true}).waitFor();
  cloudFailure = false; cloudCount = 12;
  await page.getByText("12 points", {exact:true}).waitFor();
  const updatedStorage = await page.evaluate(() => window.spatialBuffers);
  assert.equal(updatedStorage.bufferData, cloudStorage.bufferData, "A smaller depth sample should reuse GPU storage.");
  assert.ok(updatedStorage.bufferSubData > cloudStorage.bufferSubData, "New measured vertices must reach the GPU.");
  monitorFailure = true;
  await marker("Depth camera", "Monitor unavailable");
  await page.getByText("Last point cloud · 12 points", {exact:true}).waitFor();
  assert.equal(await canvas.getAttribute("data-camera-rig-visible"), "true", "A known physical camera remains in place during an outage");
  assert.deepEqual(await anchored(), placements);
  monitorFailure = false;
  await page.getByText("12 points", {exact:true}).waitFor();
  cloudCount = 25440; cloudStamp++;
  await page.getByText("25,440 points", {exact:true}).waitFor();
  assert.equal(page.workers().filter(w => /spatialCloudWorker-/.test(w.url())).length, 1,
    "Binary D455 frames must decode in one reusable worker.");
  cloudStatus = "Stale";
  world = [[1,0,0,0.12],[0,1,0,0],[0,0,1,0],[0,0,0,1]];
  await page.getByText("Cloud unavailable", {exact:true}).waitFor();
  assert.equal(await page.getByText(/25,440 points/).count(), 0, "A new calibration requires its own measured capture");
  world = identity; cloudStatus = "Live"; cloudStamp++;
  await page.getByText("25,440 points", {exact:true}).waitFor();
  await page.getByLabel("Measured surfaces").uncheck();
  const hiddenReads = cloudReads;
  cloudStamp++;
  await heartbeats(3);
  assert.equal(cloudReads, hiddenReads, "A hidden cloud layer must not fetch new frames.");
  assert.equal(modelReads.length, initialModelReads, "Device disconnection or telemetry updates must not reload arm meshes.");
  const recoveredView = await sceneState();
  assert.ok(recoveredView.sameCanvas);
  assert.equal(recoveredView.eye, initialView.eye);
  assert.equal(recoveredView.look, initialView.look);
  console.log(JSON.stringify({unchanged_telemetry_gpu_draws:0,unchanged_telemetry_ply_reads:0,
    hidden_cloud_reads:0,mesh_files_requested:initialModelReads,retained_camera:true,
    last_cloud_points:16,recovered_cloud_points:12}));
  const beforeReloadResponses = modelResponses.length;
  armALive=true; armASample=sample; armAge=0.1; delayed=false;
  await page.reload();
  await canvas.waitFor();
  await page.waitForFunction(()=>document.querySelector(".canvas canvas")?.dataset.visibleArms?.includes("arm_A"));
  assert.deepEqual(modelResponses.slice(beforeReloadResponses),Array(initialModelReads).fill(304),
    "After a real reload the signed-in gateway must validate each mesh without transferring its body");
  await canvas.evaluate(el=>{window.spatialOriginal=el;});
  monitorDenied = true;
  await page.waitForFunction(() => !window.spatialOriginal.isConnected);
  await poseIds("");
  await marker("Depth camera", "Monitor unavailable", "Position unknown");
  assert.equal(await page.getByText(/Last point cloud/).count(), 0, "Revocation must discard all measured geometry.");
  monitorDenied = false;
  let activeRole = "viewer", scope = "workcell", user = "fixture-member";
  const expires = Math.floor(Date.now()/1000)+3600;
  await page.route(research + "/api/auth/{session,activity}", route => route.fulfill({json:{
    required:true, user, admin:scope !== "workcell", expires,
    workspace:scope, workspaces:[{id:scope, name:scope, role:activeRole}],
  }}));
  let requests = 0;
  await page.route(research + "/api/table/refit", route => {
    assert.equal(route.request().method(), "POST");
    assert.equal(route.request().headers()["x-workcell-action"], "refit");
    assert.equal(route.request().headers()["x-dozo-workspace"], "workcell");
    requests++;
    return route.fulfill({status:202,body:""});
  });
  for (const role of ["viewer", "editor"]) {
    activeRole = role;
    await page.reload();
    await page.getByTitle("Scene layers and table fit").click();
    const action = page.getByRole("button", {name:"Refit table"});
    await action.waitFor();
    assert.equal(await action.isDisabled(), role === "viewer");
    if (role === "editor") await action.click();
  }
  await page.getByText("Requested", {exact:true}).waitFor();
  assert.equal(requests, 1);
  monitorFailure = true;
  await page.setViewportSize({width:390,height:844});
  await page.goto(research+"/workbench/#spatial");
  await marker("Depth camera", "Monitor unavailable", "Position unknown");
  await marker("Arm channel B", "Monitor unavailable", "Estimated base");
  const viewport = await map.boundingBox();
  const tray = await page.locator(".compact-instruments").boundingBox();
  for (const device of await map.locator(".scene-marker").all()) {
    const badge = await device.boundingBox();
    assert.ok(badge.y + badge.height <= tray.y, "A device badge must clear the mobile instruments.");
    assert.ok(badge.x >= viewport.x && badge.x + badge.width <= viewport.x + viewport.width,
      "A map badge must stay readable on a phone, including a long offline status.");
  }
  const left = await map.getByRole("group", {name:"Arm channel B"}).boundingBox();
  const right = await map.getByRole("group", {name:"Arm channel A"}).boundingBox();
  assert.ok(left.x + left.width <= right.x, "Both arm badges must be legible at the default phone viewpoint.");
  // Browser navigation releases the renderer. The signed-in provider keeps the
  // last measured pose and cloud in memory, and only the virtual viewpoint crosses a reload.
  await page.setViewportSize({width:1440,height:950});
  await page.getByTitle("Reset first-person view").click();
  const eye = () => canvas.getAttribute("data-eye");
  const look = () => canvas.getAttribute("data-look");
  const defaultEye = await eye();
  await canvas.focus();
  const beforeKey = await page.evaluate(() => window.spatialFrameRequests);
  await page.keyboard.down("w");
  await page.waitForFunction(start => window.spatialFrameRequests > start + 3, beforeKey);
  await page.keyboard.up("w");
  assert.notEqual(await eye(), defaultEye, "Holding a movement key must keep the virtual camera moving.");
  await heartbeats(1);
  const stopped = await sceneState();
  await heartbeats(2);
  assert.deepEqual(await sceneState(), stopped, "Releasing the movement key must stop the virtual camera.");
  await page.getByTitle("Reset first-person view").click();
  await page.getByRole("button",{name:"Step forward"}).click();
  const adjusted = await eye(), direction=await look();
  assert.notEqual(adjusted,defaultEye);
  const nav = title=>page.locator("a.nav-link[title='"+title+"']").first().click();
  monitorFailure = false;
  cloudCount = 20; cloudStamp++;
  await page.getByText("20 points", {exact:true}).waitFor();
  await seen("arm_B,arm_A", "", "Arms A + B live · Calibrated bases");
  monitorFailure = true;
  await marker("Arm channel A", "Monitor unavailable");
  await page.getByText("Last point cloud · 20 points", {exact:true}).waitFor();
  const previousReads = cloudReads;
  await nav("Run history");
  await canvas.waitFor({state:"detached"});
  await nav("Spatial");
  await canvas.waitFor();
  assert.equal(await eye(),adjusted);
  assert.equal(await look(),direction);
  await page.getByText("Last point cloud · 20 points", {exact:true}).waitFor();
  await poseIds("arm_B,arm_A");
  assert.equal(await canvas.getAttribute("data-camera-rig-visible"), "true");
  assert.equal(cloudReads, previousReads, "Reopening during an outage reuses the scoped last cloud without another transfer");
  await nav("Run history");
  await canvas.waitFor({state:"detached"});
  monitorDenied = true;
  await page.waitForResponse(r => r.url() === research + "/api/monitor" && r.status() === 403);
  await nav("Spatial");
  await marker("Depth camera", "Monitor unavailable", "Position unknown");
  await poseIds("");
  assert.equal(await page.getByText(/Last point cloud/).count(), 0, "Denial outside Spatial discards retained geometry");
  monitorDenied = false;
  await page.reload();
  await canvas.waitFor();
  assert.equal(await eye(),adjusted);
  await page.getByTitle("Reset first-person view").click();
  assert.equal(await eye(),defaultEye);
  await page.getByRole("button",{name:"Step forward"}).click();
  scope="second-lab";
  await page.reload();
  await canvas.waitFor();
  assert.equal(await eye(),defaultEye,"Another workspace must open at its own default.");
  await page.getByRole("button",{name:"Step forward"}).click();
  user="second-member";
  await page.reload();
  await canvas.waitFor();
  assert.equal(await eye(),defaultEye,"Another operator must open at their own default.");
  await page.getByRole("button",{name:"Step forward"}).click();
  await nav("Run history");
  await canvas.waitFor({state:"detached"});
  await page.evaluate(()=>{
    const key="dozo.spatial.view";
    const bookmark=JSON.parse(sessionStorage.getItem(key));
    bookmark.camera.eye=[null,"bad",0];
    sessionStorage.setItem(key,JSON.stringify(bookmark));
  });
  await nav("Spatial");
  await canvas.waitFor();
  // The scene opens at the unfitted default and refits once the table points arrive, so wait for the fitted view.
  await page.waitForFunction(expected => document.querySelector("[aria-label=\"Interactive workcell scene\"]")?.getAttribute("data-eye") === expected,
    defaultEye, {timeout: 10000}).catch(() => {});
  assert.equal(await eye(),defaultEye,"Invalid saved coordinates must use the fitted default.");
  console.log("Spatial map passed for offline startup, live telemetry, retained viewpoints across navigation and reload, reset and scope isolation.");
  await checkInstanceProjection(browser,research);
} finally { await browser.close(); }
