// Exercise the installed panel entry points with observable network and image changes.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const {research} = JSON.parse(process.argv[2]);
assert.equal(new URL(research).hostname, "127.0.0.1");
const browser = await chromium.launch({channel:"chrome"});
try {
  const page = await browser.newPage();
  await signInFixture(page.context(), research);
  const images = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = c.height = 8;
    const ctx = c.getContext("2d");
    return ["red","blue"].map(color => {
      ctx.fillStyle = color;
      ctx.fillRect(0,0,8,8);
      return c.toDataURL("image/jpeg").split(",")[1];
    });
  });
  let image = 0, status = 200, cameraReads = 0, taskReads = 0, archiveReads = 0;
  let monitorDenied = false, delayed = false, capture = 1, cameraOnline = true, armOnline = true;
  let position = 1, staleSource = false, brokenEnvelope = false, armBError = null;
  await page.route(research + "/workbench/site.js", async route => {
    const result = await route.fetch();
    await route.fulfill({response:result, body:(await result.text()) +
      "\nObject.assign(window.dozoSite.ui,{monitor_poll_ms:160,tasks_poll_ms:450,monitor_stale_s:2});"});
  });
  const failures = [];
  page.on("pageerror", err => failures.push(err.message));
  await page.route(research + "/api/monitor", route => delayed ? route.fulfill({status:503,json:{error:"Temporary failure"}}) : brokenEnvelope ? route.fulfill({json:{arms:{}}}) : monitorDenied ? route.fulfill({status:403, json:{error:"Access denied"}}) : route.fulfill({json:{
    updated_unix_s:Date.now()/1000 - (staleSource ? 90 : 0), camera:{online:cameraOnline, center_40x40_median_m:0.4},
    metrics:{time:Date.now()/1000,system:{},arms:{},rates:{capture}},
    arms:{arm_A:{online:armOnline,age_s:0.1,sample:armOnline ? {b:position*Math.PI/180,s:0,e:0,t:0,r:0,g:0,x:30,y:-40,z:150} : null},arm_B:{online:false, ...(armBError && {error:armBError})}},
    scene:{registered_arms:[], cloud_status:"Unavailable"},
  }}));
  await page.route(research + "/api/remote/rgb.jpg", route => {
    cameraReads++;
    return route.fulfill({status, contentType:"image/jpeg", body:status === 200 ? Buffer.from(images[image],"base64") : ""});
  });
  page.on("request", req => {
    const url = new URL(req.url());
    if (url.pathname === "/api/tasks") taskReads++;
    if (url.pathname === "/api/telemetry" && !url.searchParams.has("seconds")) archiveReads++;
  });
  const jpeg = () => page.waitForResponse(r => r.url() === research + "/api/remote/rgb.jpg");
  // The computed color of a theme token, for comparison with an element's computed color.
  const tokenColor = token => page.evaluate(name => {
    const probe = document.createElement("i");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, token);
  const badgeColor = () => page.locator(".frame-rate").evaluate(el => getComputedStyle(el).color);
  await page.addInitScript(() => {
    const decode = HTMLImageElement.prototype.decode;
    window.blobDecodes = 0;
    HTMLImageElement.prototype.decode = function() {
      if (this.src.startsWith("blob:")) window.blobDecodes++;
      return decode.call(this);
    };
  });
  await page.goto(research + "/workbench/?panel=video");
  const stream = page.getByRole("img",{name:"Depth camera rgb feed"});
  await stream.waitFor();
  const first = await stream.getAttribute("src");
  for (let i=0; i<5; i++) await jpeg();
  await page.getByText(/image updates\/s$/).waitFor();
  assert.equal(await badgeColor(), await tokenColor("--success"));
  assert.equal(await stream.getAttribute("src"), first);
  assert.equal(await page.evaluate(() => window.blobDecodes), 1);
  image = 1;
  await page.waitForFunction(old => document.querySelector(".camera-screen img")?.src !== old, first);
  const second = await stream.getAttribute("src");
  assert.equal(await page.evaluate(() => window.blobDecodes), 2);
  status = 503;
  await page.getByText("Last frame · Reconnecting").waitFor();
  assert.equal(await stream.getAttribute("src"), second);
  status = 200;
  await page.getByText("Last frame · Reconnecting").waitFor({state:"detached"});
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {configurable:true,value:true});
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(300);
  const paused = cameraReads;
  await page.waitForTimeout(650);
  assert.equal(cameraReads, paused);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await jpeg();
  cameraOnline = false;
  await page.getByText("Last frame · No live camera signal").waitFor();
  // Without a live signal the badge is a warning, not a measured rate.
  assert.equal(await badgeColor(), await tokenColor("--warn"));
  assert.equal(await stream.getAttribute("src"), second);
  const pausedOffline = cameraReads;
  await page.waitForTimeout(500);
  assert.equal(cameraReads, pausedOffline);
  cameraOnline = true;
  await jpeg();
  status = 403;
  await stream.waitFor({state:"detached"});
  await page.getByText("Camera unavailable").waitFor();
  assert.equal(taskReads, 0);
  assert.equal(archiveReads, 0);

  await page.goto(research + "/workbench/?panel=instruments");
  await page.getByRole("tab",{name:"Arms"}).waitFor();
  assert.equal(archiveReads, 0);
  const joint = page.getByRole("row").filter({hasText:"Arm channel A"}).locator("td").first();
  await page.waitForFunction(() => document.querySelector('.joint-table tr:last-child td')?.textContent === "1.0°");
  const plane = page.getByRole("img", {name:"Arm channel A tool position in the base XY plane"});
  await plane.hover();
  const xy = page.getByRole("tooltip").filter({hasText:"Distance from origin 50.00 mm"});
  await xy.waitFor();
  await page.mouse.move(0, 0);
  await xy.waitFor({state:"detached"});
  // The tool dot keeps Arm A's chart color when a connection error cell for Arm B comes first in the cells.
  const dotColor = () => plane.locator("i").evaluate(el => getComputedStyle(el).backgroundColor);
  assert.equal(await dotColor(), await tokenColor("--series-1"));
  armBError = "Fixture serial port busy";
  await page.getByText(armBError).waitFor();
  assert.equal(await dotColor(), await tokenColor("--series-1"));
  armBError = null;
  await page.getByText("Fixture serial port busy").waitFor({state:"detached"});
  await joint.evaluate(el => {
    window.jointHistory = [el.textContent];
    new MutationObserver(() => window.jointHistory.push(el.textContent)).observe(el, {childList:true,characterData:true,subtree:true});
  });
  delayed = true;
  await page.getByText("Last pose",{exact:true}).waitFor();
  assert.equal(await joint.textContent(),"1.0°");
  delayed = false;
  armOnline = false;
  await page.waitForResponse(r => r.url() === research + "/api/monitor" && r.ok());
  assert.equal(await joint.textContent(),"1.0°");
  armOnline = true;
  position = 2;
  await page.waitForFunction(() => window.jointHistory.includes("2.0°"));
  // Neither an older publisher packet nor a malformed success may erase the committed reading.
  position = 0;
  staleSource = true;
  await page.waitForResponse(r => r.url() === research + "/api/monitor" && r.ok());
  assert.equal(await joint.textContent(),"2.0°");
  brokenEnvelope = true;
  await page.waitForResponse(r => r.url() === research + "/api/monitor" && r.ok());
  assert.equal(await joint.textContent(),"2.0°");
  assert.deepEqual([...new Set(await page.evaluate(() => window.jointHistory))], ["1.0°","2.0°"]);
  staleSource = brokenEnvelope = false;
  // The task feed is an ordinary polled endpoint, outside the catalog cache.
  // A valid empty list and a revoked record must both replace the previous result.
  const taskPath = research + "/api/tasks";
  let taskMode = "first", releaseTask;
  const taskHold = new Promise(resolve => { releaseTask = resolve; });
  await page.route(taskPath, async route => {
    if (taskMode === "hold") await taskHold;
    if (taskMode === "unreadable") return route.fulfill({contentType:"application/json", body:"{"});
    if (taskMode === "removed") return route.fulfill({status:410, json:{error:"Gone"}});
    const record = {id:"task001", name:"Recorded task", state:"complete", fresh:false, history:[],
      method:"Replay", domain:"Fixture", elapsed_s:taskMode === "first" ? 1 : 0};
    return route.fulfill({json:{runs:taskMode === "empty" ? [] : [record]}});
  });
  const task = page.waitForRequest(r => new URL(r.url()).pathname === "/api/tasks");
  await page.getByRole("tab",{name:"Task",exact:true}).click();
  await task;
  const taskRow = page.getByText(/1\.0 s ·/);
  await taskRow.waitFor();
  taskMode = "hold";
  await page.waitForRequest(taskPath);
  assert.ok(await taskRow.isVisible(), "Revalidation keeps the measured result mounted");
  taskMode = "unreadable";
  releaseTask();
  await page.getByText("Showing the last experiment log").waitFor();
  assert.ok(await taskRow.isVisible());
  taskMode = "zero";
  await page.getByText(/0\.0 s ·/).waitFor();
  taskMode = "empty";
  await page.getByText("No recent experiments").waitFor();
  taskMode = "first";
  await taskRow.waitFor();
  taskMode = "removed";
  await page.getByText("This record is unavailable.").waitFor();
  assert.equal(await taskRow.count(), 0);
  const archive = page.waitForRequest(r => new URL(r.url()).pathname === "/api/telemetry" && !new URL(r.url()).search);
  await page.getByRole("tab",{name:"Trends"}).click();
  await archive;
  const tasksAtClose = taskReads;
  await page.getByRole("tab",{name:"Arms"}).click();
  const historyAtClose = archiveReads;
  const interval = await page.evaluate(() => Math.max(window.dozoSite.ui.tasks_poll_ms, window.dozoSite.ui.telemetry_poll_ms));
  await page.waitForTimeout(interval + 300);
  assert.equal(taskReads, tasksAtClose);
  assert.equal(archiveReads, historyAtClose);
  await page.route(research + "/api/depth-sample", route => route.fulfill({body:Buffer.from([1,0,2,0]), headers:{
    "Content-Type":"application/octet-stream","X-Depth-Width":"2","X-Depth-Height":"1",
    "X-Depth-Scale-M":"0.001","X-Depth-Time":String(Date.now()/1000),
  }}));
  await page.goto(research + "/workbench/#depth");
  const captureStat = page.locator(".camera-stats div").filter({has:page.getByText("Capture",{exact:true})}).locator("dd");
  await page.waitForFunction(() => document.querySelector(".camera-stats div:nth-child(3) dd")?.textContent === "1.0fps");
  delayed = true;
  await page.getByText(/No signal · Last observed/).waitFor();
  assert.equal(await captureStat.textContent(),"1.0fps");
  assert.equal(await page.getByRole("button",{name:"Inspect a frame"}).isDisabled(), true);
  capture = 2;
  delayed = false;
  await page.waitForFunction(() => document.querySelector(".camera-stats div:nth-child(3) dd")?.textContent === "2.0fps");
  await page.getByRole("button",{name:"Inspect a frame"}).click();
  await page.getByLabel("Frozen metric depth").waitFor();
  monitorDenied = true;
  await page.getByText("Workcell access required",{exact:true}).waitFor();
  assert.equal(await page.getByLabel("Frozen metric depth").count(), 0);
  assert.deepEqual(failures, []);
  console.log("Five identical JPEG replies caused zero extra decodes, the changed JPEG decoded once, hidden video paused, transient failure retained the frame and access denial cleared it. The same joint cell changed directly from 1° to 2° across an outage. Partial/older data did not erase it; the last depth measurements and paused camera frames remained visible until recovery. Tasks and history read only while open.");
} finally { await browser.close(); }
