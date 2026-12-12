// Exercise the real account, settings and admission APIs on an isolated gateway.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const {research:origin} = JSON.parse(process.argv[2]);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const path = "/api/workcell/admission";
const browser = await chromium.launch({channel:"chrome", args:["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]});
try {
  const admin = await browser.newContext({viewport:{width:1440, height:960}});
  await signInFixture(admin, origin);
  const page = await admin.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const read = async () => {
    const response = await admin.request.get(origin+path);
    assert.equal(response.status(), 200);
    return response.json();
  };
  const start = await read();
  const names = {camera:"Depth camera", arm_A:"Arm channel A", arm_B:"Arm channel B", workcell:"Onboard Computer"};
  const dialog = tab => tab.getByRole("dialog", {name:"Settings",exact:true});
  const toggle = (tab,id) => dialog(tab).getByRole("switch", {name:"Include "+names[id],exact:true});
  const open = async tab => {
    await tab.getByTitle("Device connections", {exact:true}).click();
    await tab.getByRole("button", {name:"Device participation",exact:true}).click();
    await toggle(tab, "arm_A").waitFor();
  };
  const close = tab => dialog(tab).getByRole("button", {name:"Close",exact:true}).last().click();
  const save = async tab => {
    const pending = tab.waitForResponse(response => response.url() === origin+path && response.request().method() === "POST");
    await dialog(tab).getByRole("button", {name:"Save changes",exact:true}).click();
    assert.equal((await pending).status(), 200);
    await dialog(tab).getByText("All changes saved", {exact:true}).waitFor();
  };
  await admin.route("**/workbench/site.js", async route => {
    const original = await route.fetch();
    await route.fulfill({response:original, body:await original.text() + "\nObject.assign(window.dozoSite.ui,{telemetry_poll_ms:160, monitor_poll_ms:160, catalog_poll_ms:650});"});
  });
  const counts = {monitor:0, telemetry:0, camera:0, research:0};
  page.on("request", request => {
    const name = new URL(request.url()).pathname;
    if (name === "/api/monitor") counts.monitor++;
    if (name === "/api/telemetry") counts.telemetry++;
    if (["/api/cloud.ply", "/api/rgb.jpg", "/api/depth.jpg", "/api/remote/rgb.jpg", "/api/remote/depth.jpg", "/api/depth-sample"].includes(name)) counts.camera++;
    if (name === "/api/sim/telemetry") counts.research++;
  });
  await page.goto(origin+"/workbench/#spatial");
  const map = page.getByRole("group", {name:"Devices on the spatial map"});
  const mapDevice = name => map.getByRole("group",{name,exact:true});
  await mapDevice("Arm channel A").waitFor();
  const canvas = await page.getByLabel("Interactive workcell scene").elementHandle();
  assert.ok(canvas);
  await open(page);
  await dialog(page).getByText("Platform host", {exact:true}).waitFor();
  for (const id of Object.keys(names)) assert.equal(await toggle(page,id).isChecked(), true);
  await toggle(page,"arm_B").click();
  assert.deepEqual(await read(), start);
  await close(page);
  await page.getByRole("alertdialog").getByRole("button", {name:"Discard changes",exact:true}).click();
  await open(page);
  assert.equal(await toggle(page,"arm_B").isChecked(), true);
  await toggle(page,"arm_B").click();
  await save(page);
  const armSaved = await read();
  assert.equal(armSaved.revision, start.revision+1);
  assert.deepEqual(armSaved.devices, {...start.devices, arm_B:false});
  await close(page);
  await mapDevice("Arm channel B").waitFor({state:"hidden"});
  assert.equal(await canvas.evaluate(element => element.isConnected), true);
  const liveMonitor = page.waitForRequest(r => new URL(r.url()).pathname === "/api/monitor");
  const liveTelemetry = page.waitForRequest(r => new URL(r.url()).pathname === "/api/telemetry");
  await Promise.all([liveMonitor, liveTelemetry]);
  await page.reload();
  await mapDevice("Arm channel A").waitFor();
  await mapDevice("Arm channel B").waitFor({state:"hidden"});
  await open(page);
  assert.equal(await toggle(page,"arm_B").isChecked(), false);
  const peer = await admin.newPage();
  await peer.goto(origin+"/workbench/#data");
  await open(peer);
  await toggle(page,"camera").click();
  await toggle(peer,"workcell").click();
  await save(peer);
  await peer.close();
  await dialog(page).getByText("Another session changed device participation.", {exact:false}).waitFor();
  assert.equal(await dialog(page).getByRole("button", {name:"Save changes"}).isEnabled(), false);
  await dialog(page).getByRole("button", {name:"Reload device settings"}).click();
  assert.equal(await toggle(page,"camera").isChecked(), true);
  assert.equal(await toggle(page,"workcell").isChecked(), false);
  assert.equal(await toggle(page,"arm_B").isChecked(), false);
  await close(page);
  await mapDevice("Arm channel A").waitFor({state:"hidden"});
  await mapDevice("Depth camera").waitFor({state:"hidden"});
  await page.getByTitle("Depth camera optical view").waitFor({state:"hidden"});
  // The desktop sidebar shows one status dot; the device button's name carries each line.
  const deviceStatus = (text) => page.waitForFunction(t => document.querySelector(".app-sidebar .device-card")?.getAttribute("aria-label")?.includes(t), text);
  await deviceStatus("Camera & arms Not monitored");
  await page.waitForTimeout(450);
  const quiet = {...counts};
  await page.waitForTimeout(1200);
  assert.deepEqual([counts.monitor, counts.telemetry, counts.camera], [quiet.monitor, quiet.telemetry, quiet.camera]);
  assert.ok(counts.research > quiet.research, "The gateway host still has telemetry");
  await open(page);
  await toggle(page,"workcell").click();
  await save(page);
  await close(page);
  await page.waitForRequest(r => new URL(r.url()).pathname === "/api/monitor");
  await mapDevice("Depth camera").waitFor();
  await mapDevice("Arm channel A").waitFor();
  await mapDevice("Arm channel B").waitFor({state:"hidden"});
  assert.deepEqual((await read()).devices, {...start.devices, arm_B:false});
  // A camera-only workcell counts the single enabled peripheral, even if its
  // previous neighbours have retained observations with a different state.
  await open(page);
  await toggle(page,"arm_A").click();
  await save(page);
  await close(page);
  const statusRead = origin+"/api/telemetry?seconds=*";
  await page.route(statusRead, async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({response});
    const record = await response.json(), now = Date.now()/1000;
    record.now = now;
    record.devices.camera = {state:"online",state_since:now,last_seen:now,observed_at:now};
    return route.fulfill({response,json:record});
  });
  await deviceStatus("Camera & arms 1/1 online");
  await mapDevice("Arm channel A").waitFor({state:"hidden"});
  await mapDevice("Arm channel B").waitFor({state:"hidden"});
  await page.unroute(statusRead);
  await open(page);
  await toggle(page,"arm_A").click();
  await save(page);
  await close(page);
  await page.goto(origin+"/workbench/#depth");
  await page.getByAltText("Depth camera rgb feed", {exact:true}).waitFor();
  assert.ok(counts.camera > 0, "Confirmed live frame reads before excluding the camera");
  await open(page);
  await toggle(page,"camera").click();
  await save(page);
  await close(page);
  await page.getByRole("heading", {name:"Depth camera · Not monitored"}).waitFor();
  const frames = counts.camera;
  await page.waitForTimeout(700);
  assert.equal(counts.camera, frames);

  const viewerName = "device-viewer-"+randomBytes(4).toString("hex");
  const password = randomBytes(24).toString("hex");
  const directory = async data => {
    const response = await admin.request.post(origin+"/api/admin/directory", {headers:{Origin:origin,"X-Workcell-Action":"access"},data});
    assert.equal(response.status(), 200, (await response.json()).error);
    return response.json();
  };
  const accounts = await directory({action:"create_account", user:viewerName, password, admin:false});
  if (!accounts.workspaces.some(workspace => workspace.id === "workcell"))
    await directory({action:"create_workspace",id:"workcell",name:"Workcell"});
  await directory({action:"grant_workspace",id:"workcell",subject_type:"user",subject:viewerName,role:"viewer"});
  const viewer = await browser.newContext();
  const loggedIn = await viewer.request.post(origin+"/api/auth/login", {headers:{Origin:origin},data:{user:viewerName,password}});
  assert.equal(loggedIn.status(),200);
  const reader = await viewer.newPage();
  await reader.goto(origin+"/workbench/#spatial");
  await open(reader);
  await dialog(reader).getByText("Platform administrators manage these shared settings.",{exact:true}).waitFor();
  for (const id of Object.keys(names)) assert.equal(await toggle(reader,id).isDisabled(),true);
  const saved = await read();
  assert.equal(await toggle(reader,"camera").isChecked(),false);
  const denied = await viewer.request.post(origin+path,{headers:{Origin:origin,"X-Dozo-Workspace":"workcell","X-Workcell-Action":"device-admission"}, data:{revision:saved.revision,devices:start.devices}});
  assert.equal(denied.status(),403);
  assert.deepEqual(await read(),saved);

  // Return the shared fixture's global preferences to their starting values.
  await open(page);
  await toggle(page,"arm_B").click();
  await toggle(page,"camera").click();
  await save(page);
  assert.deepEqual((await read()).devices,start.devices);

  // Temporary protocol/transport failures retain verified configuration and disable edits.
  let fault = "invalid";
  await page.route(origin+path, route => fault === "invalid" ? route.fulfill({json:{revision:0,devices:{}}})
    : fault === "unavailable" ? route.fulfill({status:503,json:{error:"Fixture gateway delayed"}})
    : fault === "denied" ? route.fulfill({status:403,json:{error:"Fixture access revoked"}}) : route.continue());
  await dialog(page).getByText("The gateway returned invalid device settings.",{exact:true}).waitFor();
  assert.equal(await toggle(page,"arm_A").isChecked(),true);
  assert.equal(await toggle(page,"arm_A").isDisabled(),true);
  fault = "unavailable";
  await dialog(page).getByText("Showing the last saved device settings.",{exact:false}).waitFor();
  assert.equal(await toggle(page,"arm_A").isChecked(),true);
  fault = "denied";
  await dialog(page).getByRole("button",{name:"Reload device settings"}).click();
  await toggle(page,"arm_A").waitFor({state:"detached"});
  await page.getByText("Workcell access required", {exact:true}).waitFor({timeout:5000});
  assert.equal(await page.getByAltText("Depth camera rgb feed", {exact:true}).count(), 0);
  fault = "";
  await dialog(page).getByRole("button",{name:"Reload device settings"}).click();
  await toggle(page,"arm_A").waitFor();
  assert.equal(await toggle(page,"arm_A").isEnabled(),true);
  assert.deepEqual(errors,[]);
  console.log("Device participation passed: durable admin settings, discard, concurrent revisions, viewer scope, retained map, camera pause, and workcell demand. Read counts:", counts);
} finally { await browser.close(); }
