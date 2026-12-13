// Test the real polling and toast provider on the research gateway.
import { signInFixture } from "./gateway-login.mjs";
import assert from "node:assert/strict";
import {chromium} from "playwright-core";

const hosts = JSON.parse(process.argv[2]);
assert.equal(new URL(hosts.research).hostname, "127.0.0.1");
const browser = await chromium.launch({channel:"chrome"});
try {
  const page = await browser.newPage({viewport:{width:1280,height:800}});
  await signInFixture(page.context(), hosts.research);
  let camera = true, reads = 0, jobsAvailable = true, missedReads = 0, monitorAvailable = true;
  let state = "running", denyMonitor = false, freezeStamp = null;
  let stalled;
  // Finished runs reach the browser as account notifications read after the newest one already seen.
  await page.route(hosts.research + "/api/notifications?after=*", async route => {
    if (!jobsAvailable) {
      missedReads++;
      return route.fulfill({status:503, json:{error:"Fixture notifications unavailable"}});
    }
    const response = await route.fetch();
    const data = await response.json();
    const after = Number(new URL(route.request().url()).searchParams.get("after"));
    const items = state === "completed" ? [{id:after+1, kind:"finished", filter:"runs", tone:"success", title:"Run completed · Tiny fixture",
      detail:"test-job-000001", workspace:null, workspace_name:null, href:"?view=runs&job=test-job-000001#training",
      resource:{type:"training", id:"test-job-000001"}, at:Date.now()/1000, read:false}] : [];
    if (items.length) state = "announced";
    return route.fulfill({response, json:{...data, items, latest:after+items.length}});
  });
  await page.route(hosts.research + "/api/monitor", async route => {
    reads++;
    if (stalled) await stalled;
    if (denyMonitor) return route.fulfill({status:403,json:{error:"Access denied"}});
    if (!monitorAvailable) return route.fulfill({status:503,json:{error:"No monitor"}});
    const sourceMs = Date.now() - 120000;
    return route.fulfill({headers:{"X-Dozo-Workcell-Date":new Date(sourceMs).toUTCString()}, json:{
      updated_unix_s: freezeStamp ?? sourceMs/1000, camera:{online:camera},
      arms:{arm_A:{online:true,age_s:.1},arm_B:{online:true,age_s:.1}},
    }});
  });
  await page.goto(hosts.research+"/workbench/#checkpoints");
  const wait = ms => new Promise(resolve => setTimeout(resolve,ms));
  const deadline = Date.now()+20000;
  while (!reads && Date.now()<deadline) await wait(70);
  assert.ok(reads);
  // The info tone colors a status badge and a toast's icon like the other tones; neutral keeps its own look.
  assert.deepEqual(await page.evaluate(() => {
    const host = document.createElement("div");
    host.innerHTML = '<span class="badge tone-info"></span><span class="badge tone-neutral"></span>'
      + '<div class="toast tone-info"><i class="icon"></i></div><div class="toast tone-neutral"><i class="icon"></i></div>'
      + '<b style="color:var(--info)"></b>';
    document.body.append(host);
    const info = getComputedStyle(host.querySelector("b")).color;
    const tinted = [...host.querySelectorAll(".badge, .icon")].map(el => getComputedStyle(el).color === info);
    host.remove();
    return tinted;
  }), [true, false, true, false]);
  const falseArmAlert = page.getByRole("status").filter({hasText:/Arm channel [AB] (lost signal|is back)/});
  const armAlerts = [];
  await page.exposeFunction("recordArmAlert", text => armAlerts.push(text));
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      for (const node of document.querySelectorAll('[role="status"]')) {
        if (/Arm channel [AB] (lost signal|is back)/.test(node.textContent)) window.recordArmAlert(node.textContent);
      }
    });
    observer.observe(document.body, {childList:true, subtree:true});
  });
  const firstStamp = reads;
  while (reads < firstStamp + 3 && Date.now() < deadline) await wait(60);
  assert.ok(reads >= firstStamp + 3);
  assert.deepEqual(armAlerts, [], "Two healthy arms must stay quiet between slow reads on a research page");
  assert.equal(await falseArmAlert.count(), 0);
  camera = false;
  const toast=page.getByRole("status").filter({hasText:"Depth camera lost signal"});
  await toast.waitFor();
  const box=await toast.boundingBox();
  assert.ok(box.y<60 && box.x>800 && box.x+box.width<=1280, "top-right notification");
  await toast.hover();
  const countdown=toast.locator(".toast-countdown"), paused=await countdown.innerText();
  const duration=await page.evaluate(()=>window.dozoSite.ui.notice_duration_ms);
  await wait(duration+200);
  assert.equal(await countdown.innerText(),paused);
  await page.mouse.move(0,700);
  await toast.waitFor({state:"detached",timeout:duration+3000});
  camera=true;
  const reconnect=page.getByRole("status").filter({hasText:"Depth camera is back"});
  await reconnect.waitFor();
  await reconnect.getByRole("button",{name:"Dismiss"}).click();
  assert.equal(await reconnect.count(),0);
  jobsAvailable = false;
  const pollMs = await page.evaluate(()=>window.dozoSite.ui.library_poll_ms);
  const missedDeadline = Date.now()+pollMs+5000;
  while (!missedReads && Date.now()<missedDeadline) await wait(60);
  assert.ok(missedReads, "Temporary loss reached the notification poll");
  state = "completed";
  jobsAvailable = true;
  const completed = page.getByRole("status").filter({hasText:"Run completed · Tiny fixture"});
  await completed.waitFor({timeout:pollMs+5000});
  const loss = page.getByRole("status").filter({hasText:"Workcell monitor lost signal"});
  const clickRoute = async (label, hash) => {
    await page.locator("a.nav-link").filter({hasText:label}).first().click();
    // Checkpoints stores its default scope and sort in the query on mount.
    await page.waitForURL(url => url.pathname === "/workbench/" && url.hash === "#" + hash);
  };
  // Keep the publisher clock precision realistic. Shorten only the test read intervals.
  await page.route(hosts.research + "/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({response, body: (await response.text()) +
      "\nObject.assign(window.dozoSite.ui,{monitor_poll_ms:140,tasks_poll_ms:450,monitor_stale_s:2,request_timeout_ms:2500});"});
  });
  await page.reload();
  const ui = await page.evaluate(()=>window.dozoSite.ui);
  assert.equal(ui.monitor_poll_ms,140);
  const horizon = ui.monitor_stale_s * 1000 + ui.request_timeout_ms + 3*ui.tasks_poll_ms;
  const stable = ui.monitor_stale_s * 1000 + 4*ui.tasks_poll_ms;
  const back = page.getByRole("status").filter({hasText:"Workcell monitor is back"});
  await wait(stable);
  monitorAvailable = false;
  await clickRoute("Depth camera","depth");
  await wait(horizon);
  assert.equal(await loss.count(),0, "A newly opened camera page must establish its own healthy baseline");
  await page.reload();
  await wait(horizon);
  assert.equal(await loss.count(),0, "Opening directly into an ongoing outage stays quiet");
  monitorAvailable = true;
  await wait(stable);
  let release;
  stalled = new Promise(resolve => { release = resolve; });
  await wait(ui.monitor_stale_s*1000 + 2*ui.tasks_poll_ms);
  assert.equal(await loss.count(),0, "A stale display and one slow request cannot independently confirm a loss");
  stalled = null;
  release();
  await wait(stable);
  // An HTTP 200 carrying a frozen publisher timestamp must eventually trigger one loss.
  freezeStamp = (Date.now()-120000)/1000;
  await loss.waitFor({timeout:horizon+2500});
  await loss.getByRole("button",{name:"Dismiss"}).click();
  freezeStamp = null;
  await wait(4*ui.monitor_poll_ms);
  monitorAvailable = false;
  await wait(horizon);
  assert.equal(await loss.count(),0, "Briefly advancing readings must not open a second incident");
  assert.equal(await back.count(),0, "A burst of fresh readings does not confirm recovery");
  monitorAvailable = true;
  await back.waitFor({timeout:stable+2500});
  await back.getByRole("button",{name:"Dismiss"}).click();
  monitorAvailable = false;
  await loss.waitFor({timeout:horizon+2500});
  // Leave with the toast open. It must not follow the viewer to an unrelated route.
  await clickRoute("Checkpoints","checkpoints");
  assert.equal(await loss.count(),0);
  await clickRoute("Spatial","spatial");
  await wait(horizon);
  assert.equal(await loss.count(),0);
  monitorAvailable = true;
  await wait(stable);
  await page.evaluate(() => {
    Object.defineProperty(document,"hidden",{configurable:true,value:true});
    document.dispatchEvent(new Event("visibilitychange"));
  });
  monitorAvailable = false;
  await wait(horizon);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await wait(horizon);
  assert.equal(await loss.count(),0, "Restoring a suspended tab into an existing outage establishes a quiet baseline");
  monitorAvailable = true;
  await wait(stable);
  denyMonitor = true;
  await wait(horizon);
  assert.equal(await loss.count(),0,"Revoking a reader's permission is not a physical disconnection");
  console.log("Verified quiet cold starts, route changes, slow requests, degraded publisher timestamps, one alert per incident, sustained recovery and permission revocation, plus device and run notices.");
} finally { await browser.close(); }
