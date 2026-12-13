// Exercise an installed chart in its detached Spatial window with a deterministic archive.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";
import { choose } from "./controls.mjs";

const { research } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({channel: "chrome"});
try {
  const page = await browser.newPage({viewport: {width: 880, height: 520}, reducedMotion: "no-preference"});
  await signInFixture(page.context(), research);
  await page.addInitScript(() => {
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    window.chartPaints = 0;
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas.closest('[data-chart="utilization"]')) window.chartPaints++;
      return clear.apply(this, args);
    };
    const animate = Element.prototype.animate;
    window.tailAnimations = 0;
    Element.prototype.animate = function (...args) {
      if (this.closest(".chart-tail")) window.tailAnimations++;
      return animate.apply(this, args);
    };
  });
  let polls = 0, deny = false, status = 200, stale = 30, offline = false, serverNow = 0;
  const start = Math.floor(Date.now()/1000);
  const sample = (time, cpu) => ({time, system: {cpu_percent: cpu, gpu_percent: 11, ram_percent: 21}, rates: {}, arms: {}});
  const rows = [sample(start-4, 20), sample(start-2, 22), sample(start, 24)];
  await page.route("**/workbench/site.js", async route => {
    const original = await route.fetch();
    await route.fulfill({response: original, body: (await original.text()) + "\nwindow.dozoSite.ui.telemetry_poll_ms = 180;"});
  });
  await page.route("**/api/telemetry*", async route => {
    const query = new URL(route.request().url()).searchParams;
    const after = Number(query.get("after") ?? 0);
    if (query.has("seconds")) return route.continue();
    if (query.has("before")) return route.fulfill({json:{devices:{}, now:start, stale_s:30, interval_s:2, samples:[], has_more:false}});
    polls++;
    if (deny || status !== 200) return route.fulfill({status: deny ? 403 : status, json: {}});
    const time = rows.at(-1)?.time ?? start;
    await route.fulfill({json: {devices:{workcell:{state:offline ? "offline" : "online",observed_at:time,last_seen:time,state_since:start-60}},
      now:serverNow || time, stale_s:stale, interval_s:2, samples:rows.filter(row=>row.time>after), has_more:false}});
  });
  await page.goto(research+"/workbench/?panel=plot-utilization");
  const card = page.locator('[data-chart="utilization"]');
  const waitCount = n => page.waitForFunction(count =>
    Number(document.querySelector('[data-chart="utilization"]')?.dataset.sampleCount)===count, n);
  const waitPolls = async (count) => {
    const until = Date.now()+10000;
    while (polls < count && Date.now()<until) await page.waitForTimeout(30);
    assert.ok(polls>=count, "the archive must reply before measuring the chart");
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  };
  await waitCount(3);
  await waitPolls(polls+2);
  const paints = () => page.evaluate(()=>window.chartPaints);
  const atRest = await paints();
  await waitPolls(polls+4);
  const idlePaints = await paints()-atRest;
  const originalCanvas = await card.locator("canvas").elementHandle();
  assert.equal(await card.locator(".uplot").count(), 1);
  assert.equal(await page.evaluate(() => performance.getEntriesByType("resource")
    .some(entry => /\/(?:ResearchPlot|plotEngine)-/.test(entry.name))), false, "live telemetry must not load ECharts");
  const baseline = process.env.DOZO_CHART_BASELINE === "1";
  if (!baseline) assert.equal(idlePaints, 0, "empty archive deltas must not repaint a chart");
  rows.push(sample(start+2,24)); // Same numeric measurement at a new timestamp is a real plateau.
  await waitCount(4);
  await waitPolls(polls+1);
  const plateauPaints = (await paints()) - atRest - idlePaints;
  rows.push(sample(start+4,38));
  await waitCount(5);
  await waitPolls(polls+1);
  const connected=await card.locator(".chart-tail line").count();
  if (!baseline) {
    assert.equal(connected,3,"only valid channels get a new segment");
    assert.ok(await page.evaluate(()=>window.tailAnimations)>0,"a new sample reveals its line toward the measured point");
    assert.equal(plateauPaints,1,"one draw per new plateau sample");
  }
  const gpu = card.getByRole("button",{name:"GPU",exact:true});
  await gpu.click();
  assert.equal(await gpu.getAttribute("aria-pressed"),"false");
  await card.locator(".u-over").hover();
  await card.locator(".chart-tooltip").waitFor();
  const tooltip = await card.locator(".chart-tooltip").innerText();
  assert.ok(tooltip.includes("CPU")&&!tooltip.includes("GPU"));
  await page.emulateMedia({reducedMotion:"reduce"});
  const motions = await page.evaluate(()=>window.tailAnimations);
  rows.push(sample(start+6,40));
  await waitCount(6);
  await waitPolls(polls+1);
  assert.equal(await page.evaluate(()=>window.tailAnimations),motions);
  rows.push(sample(start+20,41)); // Deliberate gap exceeds the archive's expected cadence.
  await waitCount(7);
  await waitPolls(polls+1);
  assert.equal(await card.locator(".chart-tail line").count(),0,"never draw through a capture gap");
  assert.ok(await originalCanvas.evaluate(node=>node.isConnected),"chart canvas remains mounted");
  let retainedEvidence;
  if (!baseline) {
    await page.mouse.move(0,0);
    const legend = name => card.getByRole("button", {name,exact:true}).locator("../..").locator("dd");
    const cpuValues = () => legend("CPU").innerText();
    const timestampOf = reading => reading.locator("time").getAttribute("datetime");
    // Count CPU trace pixels inside the axes, excluding ticks, labels and the tooltip.
    const trace = () => card.evaluate(el => {
      const canvas = el.querySelector("canvas"), over = el.querySelector(".u-over"), c = canvas.getBoundingClientRect();
      const b = over.getBoundingClientRect(), k = canvas.width / c.width;
      const context = canvas.getContext("2d"), swatch = el.querySelector(".chart-readouts i");
      const rgb = getComputedStyle(swatch).backgroundColor.match(/\d+/g).slice(0,3).map(Number);
      const image = context.getImageData(Math.round((b.left-c.left)*k),Math.round((b.top-c.top)*k),
        Math.max(1,Math.floor(b.width*k)),Math.max(1,Math.floor(b.height*k))).data;
      let pixels=0;
      for (let i=0; i<image.length; i+=4) if (image[i+3]>140 && rgb.every((v,j)=>Math.abs(image[i+j]-v)<12)) pixels++;
      return {pixels,width:b.width,height:b.height};
    });
    const healthy = await trace();
    assert.ok(healthy.pixels>30 && healthy.height>32 && healthy.width>100, "the measured CPU line must actually be drawn");
    const measured = await cpuValues();
    assert.match(measured, /41/);
    stale=0.7;
    await waitPolls(polls+1);
    status=503;
    await card.locator('[class="chart-stale"]').first().waitFor();
    await waitPolls(polls+2);
    assert.equal(await card.getAttribute("data-sample-count"),"7");
    assert.equal(await cpuValues(),measured,"keep the actual CPU legend after the stream expires");
    assert.ok((await legend("GPU").innerText()).includes("11"),"keep the actual GPU legend");
    assert.equal(await card.locator(".chart-empty").count(),0);
    const frozen = await trace();
    retainedEvidence = {healthy,frozen};
    assert.ok(frozen.height>=healthy.height*0.8 && frozen.width>=healthy.width*0.8 && frozen.pixels>=healthy.pixels*0.75,
      "a visible, painted trace must survive staleness");
    status=200; offline=true; serverNow=start+86400;
    await waitPolls(polls+2);
    assert.equal(await cpuValues(),measured,"an offline device with an aged-out empty delta retains its measured window");
    assert.equal(await card.getAttribute("data-freshness"),"stale");
    assert.ok((await trace()).pixels>=healthy.pixels*0.75);
    await card.getByRole("button",{name:/Browse.*history/}).click();
    const archive = page.getByRole("dialog");
    await archive.getByText("No recorded samples in this window").waitFor();
    assert.equal(await archive.getByRole("button",{name:"CPU",exact:true}).locator("../..").locator("dd").innerText(),"—");
    await archive.getByRole("button",{name:"Close"}).click();
    // Fresh data can include genuine zero and missing channels. Never draw missing observations.
    const nextTime=serverNow;
    stale=30; offline=false;
    const partial=sample(nextTime,0);
    delete partial.system.gpu_percent;
    rows.push(partial);
    await waitCount(1);
    assert.match(await cpuValues(),/^0(?:\.0)?%/);
    assert.equal(await card.getAttribute("data-freshness"),"live");
    assert.equal(await timestampOf(legend("GPU")),new Date((start+20)*1000).toISOString());
    assert.match(await legend("GPU").innerText(),/11/);
    assert.equal(await card.locator(".chart-tail line").count(),0,"missing channels have no new line segment");
    assert.equal(await legend("Disk busy").innerText(),"—","never-measured channels stay missing");
    deny=true;
    await waitCount(0);
    assert.equal(await legend("GPU").innerText(),"—","revocation clears values cached across the visible window");
    rows.splice(0); await waitPolls(polls+1);
    deny=false; serverNow=0;
    await waitPolls(polls+2);
    assert.equal(await legend("CPU").innerText(),"—","a successful empty archive cannot recover a revoked value");
    // Restore a new, authorized window for the visibility/catch-up checks.
    for(let i=0;i<7;i++) rows.push(sample(start+2*i,41));
    await waitCount(7);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {value:true, configurable:true});
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const hiddenAt = polls, hiddenPaints = await paints();
    rows.push(sample(start+22,41), sample(start+24,42));
    await page.waitForTimeout(450);
    assert.equal(polls, hiddenAt, "a hidden document stops archive polling");
    assert.equal(await paints(), hiddenPaints, "hidden charts do not repaint");
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitCount(9);
  }
  if (!baseline) {
    let responseStatus=200, rtxTime=start;
    const rtxRows = [start-2,start].map(time => ({time, cpu_percent:7.9, gpu_percent:20.8, ram_percent:40,
      vram_percent:25, vram_used_mib:6144, vram_total_mib:24576, rx_mib_s:1.5, tx_mib_s:0,
      disk_read_mib_s:2.25, disk_write_mib_s:1, disk_free_gib:120}));
    await page.route("**/api/sim/telemetry*", route => {
      const q=new URL(route.request().url()).searchParams;
      if (q.has("status_only")) return route.continue();
      if (responseStatus!==200) return route.fulfill({status:responseStatus,json:{}});
      return route.fulfill({json:{now:rtxTime, stale_s:30, interval_s:2, has_more:false,
        devices:{research:{state:"online",observed_at:rtxTime,last_seen:rtxTime,state_since:start-60}},
        samples:rtxRows.filter(row=>row.time>Number(q.get("after") || 0))}});
    });
    await page.goto(research+"/workbench/#simulation");
    const region = page.getByRole("region",{name:"Simulation Computer telemetry"});
    const picker = region.getByRole("combobox");
    const memory = region.locator(".rtx-memory");
    await region.locator('[data-chart="rtx-utilization"][data-sample-count="2"]').waitFor();
    assert.match(await memory.innerText(),/VRAM 6.0 \/ 24.0 GiB/);
    responseStatus=503;
    await memory.getByText(/Last measured/).waitFor();
    assert.match(await memory.innerText(),/VRAM 6.0 \/ 24.0 GiB/);
    const measured = channel => region.getByRole("button",{name:channel,exact:true}).locator("../..").locator("dd").innerText();
    assert.match(await measured("CPU"),/^7.9%/);
    assert.match(await measured("GPU"),/^20.8%/);
    await choose(picker,"network");
    assert.match(await measured("Receive"),/^1.5/);
    assert.match(await measured("Transmit"),/^0.0/);
    await choose(picker,"disk");
    assert.match(await measured("Read"),/^2.[23]/);
    await choose(picker,"storage");
    assert.match(await measured("Free"),/^120.0/);
    await choose(picker,"utilization");
    rtxTime+=2;
    rtxRows.push({...rtxRows[1],time:rtxTime,cpu_percent:11,vram_used_mib:8192});
    responseStatus=200;
    await region.locator('[data-freshness="live"][data-sample-count="3"]').waitFor();
    assert.match(await measured("CPU"),/^11.0%/);
    assert.match(await memory.innerText(),/VRAM 8.0 \/ 24.0 GiB/);
    assert.equal(await memory.locator("time").count(),0);
  }
  console.log(JSON.stringify({empty_polls:4, idle_paints:idlePaints, plateau_paints:plateauPaints,
    connected_series:connected, hover_and_legend:true, canvas_retained:true, reduced_motion:true, gaps:true,
    retained_plot:retainedEvidence, rtx_capacity_network_disk:!baseline, stale_after_timeout:!baseline, denied_history_cleared:!baseline, hidden_catchup:!baseline}));
} finally { await browser.close(); }
