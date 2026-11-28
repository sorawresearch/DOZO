// Revisit a completed report, then interrupt its scheduled registry validation.
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
import {signInFixture} from "./gateway-login.mjs";

const origin = process.argv[2];
const browser = await chromium.launch({channel:"chrome"});
try {
  const ctx = await browser.newContext({viewport:{width:1440,height:950}});
  await signInFixture(ctx, origin);
  const page = await ctx.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  // React catches render exceptions and logs them without firing pageerror.
  page.on("console", message => {
    if (message.type() === "error" && /^(?:\w*Error:|Minified React error)/.test(message.text())) errors.push(message.text());
  });
  const appFailure = page.getByRole("alert").filter({hasText:"This page could not open"});
  await page.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({response, body:await response.text() +
      "\nObject.assign(window.dozoSite.ui,{library_poll_ms:600,catalog_poll_ms:1100,insights_poll_ms:1000});"});
  });
  let mode = "ready", release;
  const held = new Promise(resolve => { release = resolve; });
  const requested = new Set();
  const registry = "**/api/training/vla?view=registry";
  const reports = "**/api/training/vla/runs/*";
  async function intercept(route, resource) {
    if (mode === "hold" && (resource === "registry" || resource === reportId)) {
      requested.add(resource);
      await held;
    }
    if (mode === "down") return route.fulfill({status:503,json:{error:"signal timed out"}});
    if (mode === "denied" && resource === "registry") return route.fulfill({status:403,json:{error:"Access denied"}});
    return route.continue();
  }
  await page.route(registry, route => intercept(route, "registry"));
  await page.route(reports, route => intercept(route, new URL(route.request().url()).pathname.split("/").at(-1)));

  // The fixture saved a 60% spatial coverage summary without per-task rows.
  const reportId = "vla-" + "2".repeat(32);
  const pair = ["c", "f"].map(char => "vla-" + char.repeat(32)).join(",");
  await page.goto(origin + "/workbench/?runs=" + encodeURIComponent(pair) + "#compare");
  const scope = page.getByRole("combobox",{name:"Active workspace"});
  if (!(await scope.innerText()).includes("Existing lab resources")) {
    await scope.click();
    await page.getByRole("option",{name:"Existing lab resources"}).click();
  }
  const summary = page.getByRole("table",{name:"Summary, differences against the first checkpoint"});
  const score = summary.getByRole("cell", {name:"60.0%",exact:true});
  await score.waitFor();
  assert.equal(await appFailure.count(), 0);
  const nav = name => page.locator("a.nav-link[title='"+name+"']").first().click();
  await nav("Checkpoints");
  await page.getByRole("heading",{name:"Checkpoints",exact:true}).waitFor();
  assert.equal(await summary.count(), 0);

  mode = "hold";
  const heldRegistry = page.waitForRequest(registry);

  const start = performance.now();
  await page.goBack();
  await score.waitFor();
  const warmMs = Math.round(performance.now()-start);
  await heldRegistry;
  assert.ok(!requested.has(reportId), "A validated historical report should not be fetched twice");
  const position = await summary.boundingBox();

  const notice = page.getByRole("status",{name:"Data connection"});
  mode = "down";
  release();
  await notice.getByText(/Checkpoint registry/).waitFor();

  await score.waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /signal timed out|Could not load the checkpoint registry/);
  assert.equal(await notice.count(), 1);
  assert.equal((await summary.boundingBox()).y, position.y, "outage notice must not move the table");
  assert.equal(await notice.evaluate(el=>getComputedStyle(el.parentElement).position), "fixed");
  await notice.getByRole("button",{name:"Dismiss connection notice"}).click();
  await page.waitForTimeout(2100);
  assert.equal(await notice.count(), 0, "ongoing outage stays dismissed");

  mode = "ready";
  await page.waitForResponse(r=>r.url().endsWith("?view=registry") && [200,304].includes(r.status()));
  await score.waitFor();
  mode = "denied";
  await page.getByText(/Access denied/).first().waitFor();
  assert.equal(await summary.count(), 0);
  assert.equal(await appFailure.count(), 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({warm_score_before_network_ms:warmMs, historical_aggregate:"60.0%", layout_shift_px:0,
    outage_notice_count:1, dismissal_and_recovery:true, access_denial_removed_data:true}));
} finally {await browser.close();}
