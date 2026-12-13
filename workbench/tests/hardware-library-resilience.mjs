// Compare the same catalog before/after eight unbound cards, then simulate one missing package.
import assert from "node:assert/strict";
import {readFile, rename} from "node:fs/promises";
import path from "node:path";
import {chromium} from "playwright-core";
import {signInFixture} from "./gateway-login.mjs";

const {research:origin} = JSON.parse(process.argv[2]);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({channel:"chrome"});
try {
  const context = await browser.newContext();
  await signInFixture(context,origin);
  const tab = await context.newPage(), writer = await context.newPage();
  await writer.goto(origin+"/workbench/?view=library#hardware");
  const requests = [0,0], errors = [];
  tab.on("request", r => {
    // The sidebar reads device telemetry and the machines' compute reports.
    const i = ["/api/telemetry","/api/compute/state"].indexOf(new URL(r.url()).pathname);
    if (i >= 0) requests[i]++;
  });
  tab.on("pageerror", e => errors.push(e.message));
  await tab.goto(origin+"/workbench/?view=library#hardware");
  // The shell can be visible before a previous suite's library has arrived.
  await tab.locator(".hw-page > .stat-grid .stat-value").first().filter({hasText:/^\d+$/}).waitFor();
  const initial = await tab.locator(".hw-card").count();
  async function counts() {
    await tab.waitForTimeout(2200);
    const prior = [...requests];
    await tab.waitForTimeout(6000);
    return requests.map((v,i) => v-prior[i]);
  }
  const baseline = await counts();
  const upload = await context.request.post(origin+"/api/hardware/library/packages",{
    headers:{Origin:origin,"Content-Type":"application/zip","X-Workcell-Action":"hardware-library"},
    data:await readFile(process.env.DOZO_SENSOR_ARCHIVE),
  });
  assert.equal(upload.status(),200);
  const {id:pkg} = await upload.json();
  await writer.evaluate(async pkg => {
    for (let i=0; i<8; i++) {
      const reply = await fetch("/api/hardware/library",{method:"POST",
        headers:{"Content-Type":"application/json","X-Workcell-Action":"hardware-library"},
        body:JSON.stringify({action:"save_entry",id:"resilience-"+i, name:"Resilience "+i, revision:null,
          category:"Sensor",manufacturer:"Fixture", ...(i===0 ? {package:pkg} : {})})});
      if (!reply.ok) throw Error("Failed to save fixture entry");
    }
  },pkg);
  await tab.waitForFunction(count => document.querySelectorAll(".hw-card").length===count, initial+8);
  const more = await counts();
  assert.ok(baseline.every(v => v>0), "The counters saw the existing sidebar readers.");
  assert.ok(more.every((v,i) => Math.abs(v-baseline[i])<=1), "Adding cards must not add telemetry subscriptions.");
  const folder=path.join(path.dirname(process.env.DOZO_SENSOR_ARCHIVE),"research/var/dozo/hardware/packages",pkg);
  await rename(folder,folder+".missing");
  try {
    await tab.reload();
    const broken = tab.locator(".hw-card").filter({hasText:"Resilience 0"});
    await broken.getByText("Package missing",{exact:true}).waitFor();
    assert.equal(await tab.locator(".hw-card").count(),initial+8);
    await broken.click();
    await tab.getByText("Package missing. Edit this entry to restore its files.").waitFor();
    assert.deepEqual(errors,[]);
  } finally { await rename(folder+".missing",folder); }
  console.log(JSON.stringify({windowSeconds:6,cardsBefore:initial,cardsAdded:8,hostRequestsBefore:baseline,
    hostRequestsAfter:more,visibleWithMissingPackage:initial+8,liveCatalogInSiblingTab:true}));
} finally { await browser.close(); }
