// Both archives contain readings written before Chromium opened. No hardware involved.
import { signInFixture } from "./gateway-login.mjs";
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
const hosts = JSON.parse(process.argv[2]);
const browser = await chromium.launch({channel:"chrome"});
try {
  const context = await browser.newContext({viewport:{width:1400,height:880}});
  const page = await context.newPage();
  await signInFixture(page.context(), hosts.research);
  const waitHistory = () => page.waitForFunction(() =>
    Number(document.querySelector('[data-chart="utilization"]')?.dataset.sampleCount) >= 4);
  await page.goto(hosts.research + "/workbench/?panel=plot-utilization");
  await waitHistory();
  await page.reload();
  await waitHistory();
  await page.getByRole("button",{name:"Browse System utilization history"}).click();
  const history=page.getByRole("dialog",{name:"System utilization history"});
  await history.getByRole("button",{name:"Previous window"}).click();
  await history.getByText(/2 recorded samples/).waitFor();
  await history.getByRole("button",{name:"Close"}).click();
  await page.goto(hosts.research+"/workbench/#simulation");
  const rtx=page.locator('[data-chart="rtx-utilization"]');
  await rtx.waitFor();
  await page.waitForFunction(() => Number(document.querySelector('[data-chart="rtx-utilization"]')?.dataset.sampleCount)>=4);
  const readUrls = [];
  const record = request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/telemetry")) readUrls.push(url);
  };
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {value:true, configurable:true});
    document.dispatchEvent(new Event("visibilitychange"));
  });
  page.on("request", record);
  const cadence = await page.evaluate(() => window.dozoSite.ui.telemetry_poll_ms);
  await page.waitForTimeout(cadence + 400);
  assert.equal(readUrls.length, 0, "a hidden tab pauses chart and sidebar archive requests");
  const resumed = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === "/api/sim/telemetry" && url.searchParams.has("after");
  });
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await resumed;
  page.off("request", record);
  const connections = page.getByRole("button", {name: /^Device connections/});
  // The desktop sidebar shows one status dot; the button's name carries each line.
  const summary = (label, value) => ({ waitFor: () => page.waitForFunction(text =>
    document.querySelector(".app-sidebar .device-card")?.getAttribute("aria-label")?.includes(text), label + " " + value) });
  await connections.click();
  const devices=page.getByRole("region",{name:"Devices"});
  // The menu opens just above the Devices button as one list: device rows, then the actions as rows.
  const fit = await devices.evaluate((el, button) => {
    const r = (n) => n.getBoundingClientRect(), rows = [...el.querySelectorAll(".device-row, .device-actions button")];
    return { gap: r(button).top - r(el).bottom, lefts: [...new Set(rows.map((n) => Math.round(r(n).left)))], actions: el.querySelectorAll(".device-actions button").length };
  }, await connections.elementHandle());
  assert.ok(fit.gap >= 4 && fit.gap <= 16 && fit.lefts.length === 1 && fit.actions > 0, JSON.stringify(fit));
  const arm=devices.locator(".device-row").filter({hasText:"Arm channel B"});
  await arm.getByText("Last seen",{exact:false}).waitFor();
  assert.match(await arm.innerText(), /(Link state since|Last observed)/);
  const seen = await arm.locator("time").first().getAttribute("datetime");
  assert.ok(Date.parse(seen) < Date.now()-130000);
  await arm.getByRole("button",{name:"Arm channel B connection history"}).click();
  const journal=page.getByRole("dialog",{name:"Arm channel B history"});
  await journal.getByText("State changed",{exact:true}).first().waitFor();
  await journal.getByText(/Collection resumed/).first().waitFor();
  assert.ok(await journal.getByText("Controller feedback",{exact:true}).count());
  assert.ok(await journal.getByText("No signal",{exact:true}).count());
  await journal.getByRole("button",{name:"Close",exact:true}).click();
  const missing = devices.locator(".device-row").filter({hasText:"Arm channel A"});
  assert.equal(await missing.locator("time").count(),0);
  await devices.getByRole("button",{name:"Close device menu"}).click();
  let offline = false;
  await page.route(hosts.research+"/api/sim/telemetry?status_only=1", async route => {
    if (offline) return route.abort();
    const now=Date.now()/1000;
    return route.fulfill({json:{now, stale_s:2, interval_s:1, samples:[], devices:{
      research:{state:"online",state_since:now-10,last_seen:now,observed_at:now},
    }}});
  });
  let workcellMode = "partial";
  await page.route(hosts.research + "/api/telemetry?seconds=4", route => {
    const now = Date.now() / 1000 + 120; // The workstation clock is two minutes behind the Jetson.
    const observed = workcellMode === "stale" ? now - 30 : now;
    const stamp = state => ({state, state_since: observed, last_seen: observed, observed_at: observed});
    const devices = workcellMode === "unknown" ? {} : {
      workcell: stamp("online"), camera: stamp("online"), arm_A: stamp("online"),
      arm_B: stamp(workcellMode === "partial" ? "offline" : "online"),
    };
    if (workcellMode === "expired") devices.arm_B.last_seen -= 15;
    const samples = [{time:observed, arms:{arm_A:{voltage_v:workcellMode === "usb" ? null : 12.01},
      arm_B:{voltage_v:workcellMode === "usb" ? 0 : workcellMode === "brownout" ? 5 : 12.02}}}];
    return route.fulfill({json:{now, stale_s:2, interval_s:1, samples, devices}});
  });
  await summary("Onboard Computer", "Online").waitFor();
  await summary("Camera & arms", "2/3 online").waitFor();
  await connections.click();
  const workstation=devices.locator(".device-row").filter({hasText:"Simulation Computer"});
  await workstation.getByText("Online",{exact:true}).waitFor();
  offline=true;
  await workstation.getByText("Stale",{exact:true}).waitFor();
  assert.ok(await workstation.getByText("Last observed",{exact:false}).isVisible());
  await devices.getByRole("button",{name:"Close device menu"}).click();
  await page.getByRole("button", {name: "Settings", exact: true}).click();
  const settings = page.getByRole("dialog", {name: "Settings", exact: true});
  await settings.getByRole("button", {name: "Devices & access"}).click();
  const settingsStatus = (label, value) => settings.locator(".settings-row").filter({hasText: label}).getByText(value, {exact: true});
  await settingsStatus("Onboard Computer", "Online").waitFor();
  await settingsStatus("Arm channel B", "No signal").waitFor();
  await settings.getByRole("button", {name: "Close", exact: true}).last().click();
  workcellMode = "restored";
  await summary("Camera & arms", "3/3 online").waitFor();
  workcellMode = "usb";
  await summary("Camera & arms", "1/3 online").waitFor();
  await connections.click();
  await devices.locator(".device-row").filter({hasText:"Arm channel A"}).getByText("Power unverified",{exact:true}).waitFor();
  const armB = devices.locator(".device-row").filter({hasText:"Arm channel B"});
  await armB.getByText("Controller only",{exact:true}).waitFor();
  await armB.getByText(/0.00 V reported/).waitFor();
  workcellMode = "brownout";
  await armB.getByText("Voltage out of range",{exact:true}).waitFor();
  workcellMode = "expired";
  await armB.getByText("No signal",{exact:true}).waitFor();
  await devices.getByRole("button",{name:"Close device menu"}).click();
  workcellMode = "stale";
  await summary("Onboard Computer", "Stale").waitFor();
  await summary("Camera & arms", "Stale").waitFor();
  workcellMode = "unknown";
  await summary("Camera & arms", "Unknown").waitFor();
  // Closing the only chart pauses its reader. Reopening must retain its last
  // measured window while asking the archive for the missing timestamps.
  const panel = await page.context().newPage();
  const archiveUrl = hosts.research + "/api/telemetry";
  let newest = 0, resumeCursor;
  let blocked, release;
  await panel.route(archiveUrl + "**", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.has("seconds") || params.has("device")) return route.continue();
    if (blocked) {
      resumeCursor = Number(params.get("after"));
      await blocked;
      return route.fulfill({status:503, json:{error:"Archive temporarily unavailable"}});
    }
    const response = await route.fetch();
    const snapshot = await response.json();
    newest = Math.max(newest, ...snapshot.samples.map(row => row.time));
    return route.fulfill({response, json:snapshot});
  });
  await panel.goto(hosts.research + "/workbench/?panel=instruments");
  await panel.getByRole("tab", {name:"Trends"}).click();
  await panel.waitForFunction(() => Number(document.querySelector("[data-chart]")?.dataset.sampleCount) > 0);
  const count = await panel.locator("[data-chart]").getAttribute("data-sample-count");
  assert.ok(newest > 0);
  await panel.getByRole("tab", {name:"Arms"}).click();
  blocked = new Promise(done => { release = done; });
  await panel.evaluate(() => {
    window.resumedCounts = [];
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === "attributes" && record.oldValue) window.resumedCounts.push(record.oldValue);
      }
      const chart = document.querySelector("[data-chart]");
      if (chart) window.resumedCounts.push(chart.dataset.sampleCount);
    }).observe(document.body, {childList:true,subtree:true,attributes:true,attributeFilter:["data-sample-count"],attributeOldValue:true});
  });
  const read = panel.waitForRequest(request => request.url().startsWith(archiveUrl) && !request.url().includes("seconds="));
  await panel.getByRole("tab", {name:"Trends"}).click();
  await read;
  assert.equal(await panel.locator("[data-chart]").getAttribute("data-sample-count"), count);
  assert.ok(!(await panel.evaluate(() => window.resumedCounts)).includes("0"), "Reopening must not paint an empty window");
  assert.equal(resumeCursor, newest, "Resuming an existing window must use the latest accepted cursor");
  const missed = panel.waitForResponse(response => response.url().startsWith(archiveUrl) && response.status() === 503);
  release();
  await missed;
  assert.equal(await panel.locator("[data-chart]").getAttribute("data-sample-count"), count);
  await panel.close();
  console.log("Browser verified both archives, device history, separate host status and peripheral counts across loss, recovery and stale observations.");
} finally { await browser.close(); }
