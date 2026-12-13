// Use native gateway responses, delayed in Chrome, to inspect each loading stage.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const origin = process.argv[2];
const browser = await chromium.launch({channel:"chrome"});
try {
  const context = await browser.newContext({viewport:{width:1440,height:950}, reducedMotion:"reduce"});
  await signInFixture(context, origin);
  assert.equal((await context.request.post(origin + "/api/auth/workspace", {
    headers:{Origin:origin,"X-Workcell-Action":"auth"}, data:{workspace:"legacy"},
  })).status(), 200);
  const page = await context.newPage();
  const seen = [], errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => seen.push(new URL(r.url()).pathname));
  await page.route("**/workbench/site.js",async route=>{
    const response=await route.fetch();
    await route.fulfill({response, body:await response.text() +
      "\nwindow.dozoSite.ui.request_timeout_ms=30000;"});
  });
  let releaseSession, releaseList;
  const sessionGate = new Promise(resolve => { releaseSession = resolve; });
  const listGate = new Promise(resolve => { releaseList = resolve; });
  await page.route("**/api/auth/session", async route => { await sessionGate; await route.continue(); });
  await page.route("**/api/training/checkpoints", async route => { await listGate; await route.continue(); });
  await page.goto(origin+"/workbench/#checkpoints", {waitUntil:"commit"});
  await page.getByText("Opening workbench…", {exact:true}).waitFor();
  assert.equal(await page.locator("input, nav a").count(),0);
  // The boot frame draws the wordmark and the 62 px top bar the workbench replaces in place.
  assert.equal(await page.locator("#boot .boot-brand b").textContent(), "OZO");
  assert.equal(await page.locator("#boot .boot-bar").evaluate(el => el.getBoundingClientRect().height), 62);
  assert.ok(!seen.includes("/api/training/checkpoints"),"Do not start private reads before verifying the session");
  releaseSession();

  const table=page.getByRole("table",{name:"Checkpoint registry"});
  const progress=table.getByRole("progressbar",{name:"Loading checkpoints…"});
  await progress.waitFor();
  assert.match(await page.locator("main").innerText(), /— saved · — in Trash/);
  const header=table.getByRole("columnheader",{name:"Performance"});
  await header.evaluate(el=>{window.initialHeader=el;});
  assert.equal(await progress.getAttribute("aria-valuenow"),null);
  assert.equal(await progress.evaluate(el=>getComputedStyle(el.querySelector("i")).animationName),"none");
  const sidebar=page.getByRole("navigation",{name:"Workspace"});
  await sidebar.locator('a.nav-link[title="Research assistant"]').waitFor();
  const assistant=sidebar.getByRole("link",{name:"Research assistant"});
  assert.ok(!seen.includes("/api/ra/settings") && !seen.includes("/api/ra/sessions"));
  releaseList();
  await table.getByRole("button",{name:/Manage /}).first().waitFor();
  assert.equal(await page.locator(".workspace-bar").evaluate(el => el.getBoundingClientRect().height), 62);
  assert.equal(await page.title(), "Checkpoints · DOZO");
  // The first Tab offers to skip the navigation.
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent.trim()), "Skip to content");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.matches("main.app-main")), true);
  // A view swap that removes the focused control leaves focus in the page, not on the document body.
  await page.evaluate(() => { const b = document.createElement("button"); document.querySelector("main.app-main").append(b); b.focus(); b.remove(); });
  await page.waitForFunction(() => document.activeElement?.matches("main.app-main"));
  // "?" outside a field lists the shortcuts in a dialog without a resize handle.
  await page.keyboard.press("?");
  const shortcuts = page.getByRole("dialog",{name:"Keyboard shortcuts"});
  await shortcuts.getByRole("region",{name:"Everywhere"}).waitFor();
  assert.equal(await shortcuts.getByRole("button",{name:"Resize window"}).count(), 0);
  assert.equal(await shortcuts.getAttribute("aria-modal"), "true");
  await page.keyboard.press("Escape");
  await shortcuts.waitFor({state:"hidden"});
  assert.equal(await header.evaluate(el=>el===window.initialHeader),true);
  assert.equal(await progress.count(),0);
  // Search finds a checkpoint by name after the pages and opens its detail page.
  const checkpoint = (await table.getByRole("button",{name:/Manage /}).first().getAttribute("aria-label")).replace(/^Manage /, "");
  await page.keyboard.press("Control+k");
  const finder = page.getByRole("dialog",{name:"Search pages and records"});
  await finder.getByRole("combobox",{name:"Find a page or record"}).fill(checkpoint);
  const found = finder.locator("[data-record]").filter({hasText:"Checkpoint"}).first();
  await found.waitFor();
  assert.equal(await finder.getByRole("button",{name:"Resize window"}).count(), 0, "The command palette is not a window");
  await found.click();
  await page.waitForURL(/\?checkpoint=[^#]+#checkpoints$/);
  await finder.waitFor({state:"hidden"});
  await page.getByRole("region", {name:"Checkpoint summary"}).waitFor();

  // Pages load on demand, and the rest download while the browser is idle after the first page.
  // From then on, navigation must work even if the network cannot deliver another JS or CSS file.
  // Renderer chunks can wait, but each destination must mount its real controls.
  await page.waitForFunction(() => document.documentElement.dataset.pages === "ready");
  let releaseAssets;
  const assetsGate = new Promise(resolve => { releaseAssets = resolve; });
  const assets = /\/workbench\/assets\/.*\.(?:js|css)$/;
  await page.route(assets, async route => { await assetsGate; await route.continue(); });
  const reportPattern="**/api/training/vla/runs/*";
  let sent=0,releaseReports;
  const reportGate=new Promise(resolve=>{releaseReports=resolve;});
  await page.route(reportPattern,async route=>{
    if (sent++>0) await reportGate;
    await route.continue();
  });
  await sidebar.getByRole("link",{name:"Benchmarks",exact:true}).click();
  const reportProgress=page.getByRole("progressbar",{name:"Reading evaluation reports…"});
  await reportProgress.waitFor();
  await page.waitForFunction(()=> {
    const bar=document.querySelector('[role=progressbar][aria-label="Reading evaluation reports…"]');
    return bar && Number(bar.getAttribute("aria-valuenow")) > 0;
  });
  const completed=Number(await reportProgress.getAttribute("aria-valuenow"));
  const total=Number(await reportProgress.getAttribute("aria-valuemax"));
  assert.ok(completed>0 && completed<total);
  releaseReports();
  await reportProgress.waitFor({state:"detached"});

  await sidebar.getByRole("link",{name:"Datasets",exact:true}).click();
  await page.getByRole("button",{name:"Check eligible runs"}).waitFor();
  assert.ok(!seen.includes("/api/data/sources"),"The dataset landing page must not scan candidate trajectories");
  const requested=page.waitForRequest(r=>new URL(r.url()).pathname==="/api/data/sources");
  await page.getByRole("button",{name:"Check eligible runs"}).click();
  await requested;

  await page.getByRole("button",{name:/^Research assistant/}).waitFor();
  assert.ok(!seen.includes("/api/ra/settings") && !seen.includes("/api/ra/sessions"));
  // The idle launcher holds still on every page.
  assert.deepEqual(await page.locator(".ra-fab .ra-mark-eyes").evaluateAll(eyes => eyes.map(e => getComputedStyle(e).animationName)), ["none"]);
  const search = page.getByRole("button",{name:"Search pages and records"});
  const searchBox = await search.boundingBox();
  await assistant.click();
  await page.getByRole("heading",{name:"Research assistant",exact:true}).waitFor();
  await page.getByLabel("Message").waitFor();
  assert.ok(!seen.includes("/api/ra/sources"), "sources wait for a model menu");
  assert.equal(await assistant.getAttribute("aria-current"),"page");
  assert.equal(await page.title(), "Research assistant · DOZO");
  // The top bar keeps its launcher here, so search stays put; the launcher goes to the message field.
  const fab = page.locator("#desktop-assistant .ra-fab");
  await fab.click();
  await page.waitForFunction(() => document.activeElement?.matches(".ra-page .ra-composer textarea"));
  assert.deepEqual(await search.boundingBox(), searchBox);
  assert.equal(await page.locator(".ra-window:not([hidden])").count(), 0);
  await sidebar.getByRole("link",{name:"Checkpoints",exact:true}).click();
  await page.getByRole("button",{name:/^Research assistant/}).waitFor();
  await page.setViewportSize({width:390,height:844});
  await page.getByRole("button",{name:"Menu",exact:true}).click();
  const menu=page.getByRole("dialog",{name:"All pages"});
  await menu.getByRole("link",{name:"Research assistant"}).click();
  await page.getByLabel("Message").waitFor();
  await page.locator("#phone-assistant .ra-fab").waitFor();
  // The phone bar names the logo and keeps search, assistant, bell and menu in place.
  await page.locator(".phone-bar").getByRole("link",{name:"DOZO by CyPhAI Labs"}).waitFor();
  releaseAssets();
  await page.unroute(assets);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({public_shell_before_auth:true, stable_checkpoint_headers:true, measured_report_progress:[completed,total],
    navigation_without_new_assets:true, deferred_source_inventory:true, lightweight_launcher:true, assistant_desktop_and_phone:true, reduced_motion:true}));
} finally {await browser.close();}
