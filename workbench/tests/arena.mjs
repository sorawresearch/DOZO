// Exercise reference evidence, scoped lab measurements and protected manual refresh through the browser.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const origin = process.argv[2];
const browser = await chromium.launch({channel:"chrome"});
try {
  const ctx = await browser.newContext({viewport:{width:1440,height:1000}});
  await signInFixture(ctx,origin);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  const main = page.locator("main");
  const go = async query => { await page.goto(origin + "/workbench/" + query + "#arena"); };
  const rows = main.locator("tr");
  page.setDefaultTimeout(10000);
  const started = performance.now();
  await go("");
  await main.getByRole("heading",{name:"Model arena"}).waitFor();
  const scope = page.getByRole("combobox",{name:"Active workspace"});
  if (!(await scope.innerText()).includes("Existing lab resources")) {
    await scope.click();
    await page.getByRole("option",{name:"Existing lab resources"}).click();
  }
  let data = await (await page.request.get(origin + "/api/arena")).json();
  assert.ok(data.operator && data.can_review);
  const matrix = main.getByRole("table",{name:"Benchmark matrix"});
  const columnNames = () => matrix.locator("thead tr:last-child th a").allTextContents();
  await matrix.waitFor();
  assert.deepEqual(await columnNames(), ["RoboDojo Sim", "RoboDojo Real", "LIBERO", "RoboCasa"]);
  // Rows are base models with a result. Variants and RoboDojo entrants are not rows by default.
  const bases = data.models.filter(m => !m.parent_model && m.family !== "robodojo-entries");
  const firstCount = await matrix.locator('tbody th[scope="row"]').count();
  assert.ok(firstCount > 0 && firstCount <= bases.length);
  assert.equal(data.full_list, false);
  assert.ok(data.models.every(m => data.tracked_models.includes(m.id)));
  assert.ok(!data.models.some(m => m.family === "robodojo-entries"));
  const firstPaint = Math.round(performance.now() - started);
  const timings = [];
  let responseBytes = 0;
  for (let i = 0; i < 7; i++) {
    const began = performance.now();
    const result = await page.request.get(origin + "/api/arena");
    responseBytes = (await result.body()).length;
    timings.push(performance.now() - began);
  }
  console.log("Signed-in Arena fixture", JSON.stringify({firstNavigationAndWorkspaceMs:firstPaint,
    snapshotMedianMs:Number(timings.sort((a,b)=>a-b)[3].toFixed(1)), snapshotBytes:responseBytes,
    models:data.models.length, checkpoints:data.checkpoints.length, results:data.lab.length}));
  // A private native registration has a versioned row before it has any score.
  const adapters = origin + "/api/integrations/adapters";
  const headers = {Origin:origin,"X-Workcell-Action":"adapter","X-Dozo-Workspace":"legacy"};
  const registry = await (await page.request.get(adapters)).json();
  assert.equal((await page.request.post(adapters, {headers, data:registry.example})).status(),201);
  await page.reload();
  const localName = registry.example.name + " · " + registry.example.version;
  const localRow = matrix.getByRole("row").filter({has:page.getByRole("link",{name:localName,exact:true})});
  await localRow.waitFor();
  assert.match(await localRow.innerText(), /Registered (model|algorithm)/);
  assert.equal(await localRow.locator("td.mx-blank").count(),4);
  await localRow.getByRole("link").click();
  await main.getByText("No measured result is linked to this registration.").waitFor();
  assert.equal((await page.request.post(adapters + "/" + registry.example.id + "/" + registry.example.version + "/archive", {headers,data:{}})).status(),200);
  await go("?tab=robodojo-sim");
  const detail = main.getByRole("region", {name:"Publisher task results"});
  await detail.getByRole("combobox", {name:"Task results for model"}).click();
  await page.getByRole("option", {name:"π0.5 · RoboDojo", exact:true}).click();
  const task = detail.getByRole("row", {name:/^arrange_largest_number /});
  assert.match(await task.innerText(), /5\.13[\s\S]*1\.33%/);
  await go("");
  const fullList = main.getByRole("checkbox", {name:"Full model list"});
  await fullList.check();
  await matrix.locator("tr.entrant").first().waitFor();
  await page.reload();
  await matrix.locator("tr.entrant").first().waitFor();
  assert.equal(await fullList.isChecked(), true);
  data = await (await page.request.get(origin + "/api/arena")).json();
  assert.ok(data.models.some(m => m.family === "robodojo-entries"));
  await main.getByRole("button", {name:"Hide entrant rows"}).click();

  // A transient network deadline keeps the current matrix visible. Repeated misses share one status until recovery.
  const outage = await ctx.newPage();
  try {
    await outage.route("**/workbench/site.js", async route => {
      const response = await route.fetch();
      await route.fulfill({response, body: await response.text() +
        "\nwindow.dozoSite.ui.insights_poll_ms = 1200; window.dozoSite.ui.library_poll_ms = 650;"});
    });
    await outage.goto(origin + "/workbench/#arena");
    const visibleMatrix = outage.getByRole("table", {name: "Benchmark matrix"});
    await visibleMatrix.waitFor();
    const sync = outage.getByRole("status", {name: "Data connection"});
    let mode = "timeout", requests = 0;
    await outage.evaluate(() => { window.dozoSite.ui.request_timeout_ms = 550; });
    await outage.route("**/api/arena", async route => {
      requests++;
      if (mode === "timeout" && requests === 1) {
        await new Promise(resolve => setTimeout(resolve, 1100));
        await route.abort().catch(() => {});
      } else if (mode === "denied") {
        await route.fulfill({status: 403, json:{error:"Access denied"}});
      } else if (mode === "recovered") {
        await route.continue();
      } else {
        await route.fulfill({status: 503, json:{error:"Gateway unavailable"}});
      }
    });
    await outage.waitForRequest(request => new URL(request.url()).pathname === "/api/arena");
    await outage.waitForTimeout(600);
    assert.equal(await sync.count(), 0, "one missed background read stays quiet");
    await sync.waitFor();
    assert.equal(await visibleMatrix.count(), 1, "temporary gateway failure preserves the last matrix");
    const stamp = await sync.locator("time").getAttribute("datetime");
    assert.ok(Number.isFinite(Date.parse(stamp)));
    await outage.waitForRequest(request => new URL(request.url()).pathname === "/api/arena");
    assert.equal(await sync.count(), 1);
    assert.equal(await sync.locator("time").getAttribute("datetime"), stamp);
    mode = "recovered";
    await outage.evaluate(() => { window.dozoSite.ui.request_timeout_ms = 5000; });
    await sync.getByRole("button", {name:"Retry now"}).click();
    await sync.waitFor({state:"detached"});
    await visibleMatrix.waitFor();
    mode = "denied";
    await outage.getByRole("alert").filter({hasText:"Access denied"}).waitFor();
    assert.equal(await visibleMatrix.count(), 0, "access denial removes retained data");
  } finally {
    await outage.close();
  }
  const search = main.getByRole("searchbox",{name:"Search models or publishers"});
  await search.fill("pi0.5");
  const variant = data.models.find(m => m.id === "pi05-robodojo");
  const official = data.published.find(s => s.model === variant.id && s.benchmark === "robodojo-sim" && s.suite === "average");
  const base = matrix.getByRole("row").filter({has:page.getByRole("link",{name:"π0.5",exact:true})});
  const rolled = base.getByRole("link",{name:/RoboDojo Sim points .*Publisher rank/});
  const label = await rolled.getAttribute("aria-label");
  assert.ok(label.includes("Publisher rank #"+official.official_rank+" of "+official.ranked_entries), label);
  assert.ok(label.includes("result of "+variant.name), "a variant's result is named on its base row");
  await rolled.hover();
  await page.getByRole("tooltip").getByText("Shown on π0.5's row as its variant "+variant.name+".").waitFor();
  // Another protocol is ranked with a mark, or left unranked when only the same protocol counts.
  const libero = base.getByRole("link",{name:/π0.5 · LIBERO /});
  assert.match(await libero.getAttribute("aria-label"), /Arena rank [#=]\d+ · other protocol/);
  await main.getByRole("button",{name:"Same protocol only",exact:true}).click();
  assert.match(await libero.getAttribute("aria-label"), /not ranked · other protocol/);
  await main.getByRole("button",{name:"All results, protocol marked",exact:true}).click();
  await main.getByRole("button",{name:"Variants as rows",exact:true}).click();
  const own = matrix.getByRole("row").filter({has:page.getByRole("link",{name:variant.name,exact:true})});
  assert.ok((await own.getByRole("link",{name:/RoboDojo Sim points/}).getAttribute("aria-label")).includes("Publisher rank"));
  assert.equal(await base.locator("td").first().innerText(),"—","with variants as rows the base row keeps only its own results");
  await main.getByRole("button",{name:"Variants as rows",exact:true}).click();
  await search.fill("");
  if (process.env.DOZO_MATRIX_SCREENSHOT) await page.screenshot({path:process.env.DOZO_MATRIX_SCREENSHOT});
  const openColumns = () => main.getByRole("button",{name:/^Columns · /}).click();
  const settings = page.getByRole("dialog",{name:"Columns"});
  await openColumns();
  await settings.getByRole("checkbox",{name:"Meta-World MT50",exact:true}).check();
  await settings.getByRole("button",{name:"4 suites"}).first().click();
  await settings.getByRole("checkbox",{name:"LIBERO · Long",exact:true}).check();
  await settings.getByRole("listitem",{name:/^LIBERO · Long, position/}).press("ArrowLeft");
  await settings.getByRole("button",{name:"Save columns"}).click();
  await settings.waitFor({state:"hidden"});
  await go("");
  await matrix.waitFor();
  assert.deepEqual(await columnNames(),["RoboDojo Sim","RoboDojo Real","LIBERO","RoboCasa","LIBERO · Long","Meta-World MT50"]);
  await openColumns();
  await settings.getByRole("checkbox",{name:"RoboCasa",exact:true}).uncheck();
  await settings.getByRole("button",{name:"Close",exact:true}).click();
  await page.getByRole("button",{name:"Discard changes",exact:true}).click();
  await settings.waitFor({state:"hidden"});
  assert.equal((await columnNames()).length,6);
  await openColumns();
  await settings.getByRole("button",{name:"Reset to lab default"}).click();
  await settings.getByRole("button",{name:"Save columns"}).click();
  await settings.waitFor({state:"hidden"});
  assert.deepEqual(await columnNames(),["RoboDojo Sim","RoboDojo Real","LIBERO","RoboCasa"]);

  const labId = "pi05-libero-heldout-actions";
  const smokeId = "libero-spatial-smoke";
  const suiteLabel = id => data.lab_suites.find(s=>s.id===id).label;
  await openColumns();
  const labOptions=settings.getByRole("group",{name:/Lab · ours/});
  await labOptions.getByRole("checkbox",{name:suiteLabel(labId),exact:true}).check();
  await labOptions.getByRole("checkbox",{name:suiteLabel(smokeId),exact:true}).check();
  await settings.getByRole("button",{name:"Save columns"}).click();
  await settings.waitFor({state:"hidden"});
  await go("");
  const localGroup=matrix.getByRole("rowgroup").filter({has:page.getByRole("rowheader",{name:/CyPhAI Labs/})});
  await localGroup.waitFor();
  assert.ok(await localGroup.locator('th[scope="row"]').count() >= 2);
  const native=data.lab.filter(r=>r.suite===labId && r.comparable).sort((a,b)=>a.value-b.value);
  assert.equal(native.length,2);
  for (const [index,measurement] of native.entries()) {
    const tile=localGroup.getByRole("link",{name:new RegExp("Lab rank #"+(index+1)+" of 2.*"+measurement.run_id+".*lower is better")});
    assert.match(await tile.innerText(),/controller units/);
    const href=new URL(await tile.getAttribute("href"),origin);
    assert.equal(href.searchParams.get("job"),measurement.run_id);
    assert.equal(href.hash,"#training");
    const row=tile.locator("xpath=ancestor::tr");
    assert.equal(await row.locator("td").first().innerText(),"—","lab measurements never supply a published result");
    assert.equal(new URL(await row.getByRole("rowheader").getByRole("link").getAttribute("href"),origin).searchParams.get("job"),measurement.checkpoint);
  }
  assert.ok(await localGroup.getByRole("link",{name:/not ranked/}).count(),"legacy measurements remain visible and unranked");
  const labHead=matrix.getByRole("columnheader",{name:new RegExp(suiteLabel(labId))});
  assert.match(await labHead.innerText(),/Translation RMSE · controller units/);
  const withResults=await matrix.locator('tbody th[scope="row"]').count();
  const filter=main.getByRole("button",{name:"Has a result",exact:true});
  await filter.click();
  assert.ok(await matrix.locator('tbody th[scope="row"]').count()>withResults, "models without a result appear on request");
  await filter.click();
  assert.equal(await matrix.locator('tbody th[scope="row"]').count(),withResults);
  await openColumns();
  await settings.getByRole("button",{name:"Reset to lab default"}).click();
  await settings.getByRole("button",{name:"Save columns"}).click();
  await settings.waitFor({state:"hidden"});
  assert.equal(await matrix.locator(".mx-local").count(),0);
  await matrix.getByRole("columnheader",{name:/RoboDojo Sim/}).getByRole("link").click();
  const drilldown = main.getByRole("link",{name:variant.name,exact:false}).filter({hasText:variant.name}).first();
  await drilldown.waitFor();
  assert.ok(await main.getByRole("link",{name:variant.name+" "+data.protocols["robodojo-sim"].suites.find(s=>s.id===official.suite).label+" "+official.value+" points · source "+official.source}).count());
  await drilldown.click();
  await main.getByText("Publisher rank "+official.official_rank+" of "+official.ranked_entries,{exact:true}).waitFor();
  await go("?utm_source=shared-link");
  await matrix.waitFor();
  await go("?q=OpenVLA");
  await main.getByRole("button",{name:"Clear all",exact:true}).click();
  await page.reload();
  await main.getByText("No action needed",{exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("view"),"board");
  const arenaNav=page.locator("a.nav-link[href$='#arena']").first();
  assert.equal(new URL(await arenaNav.getAttribute("href"),origin).search,"");
  await arenaNav.click();
  await matrix.waitFor();
  await go("?tab=libero");
  await main.getByText("OpenVLA-OFT",{exact:true}).first().waitFor();
  assert.ok(await main.locator('[title*="· other protocol:"]').count(), "a deviating published checkpoint is ranked with a mark");
  assert.equal(await main.locator(".ab-attn").count(),0, "verified publisher snapshots require no operator action");
  await main.getByText("No action needed",{exact:true}).waitFor();
  const receipt = data.published.find(p => p.model==="openvla" && p.suite==="average");
  assert.ok(await main.getByRole("link",{name:/^OpenVLA Average .*source/i}).getAttribute("href") === receipt.evidence_url);
  const chartDot = main.locator(".ab-plot svg a").first();
  await page.evaluate(() => { window.__arenaDocument = true; });
  await chartDot.locator("circle").click();
  await main.getByRole("heading",{name:"Published results",exact:true}).waitFor();
  assert.equal(await page.evaluate(() => window.__arenaDocument),true, "SVG chart uses in-document navigation");
  await page.goBack();
  await main.getByRole("heading",{name:"Model arena"}).waitFor();
  await main.getByRole("button",{name:"Series",exact:true}).click();
  await main.getByLabel("MiMo",{exact:false}).first().check();
  await page.keyboard.press("Escape");
  await main.getByText("MiMo-Embodied",{exact:true}).first().waitFor();
  assert.equal(await main.locator("tbody a").filter({hasText:"OpenVLA-OFT"}).count(),0);
  await main.getByRole("button",{name:"Clear all",exact:true}).click();
  await main.getByRole("button",{name:"Ranked",exact:true}).click();
  assert.equal(new URL(page.url()).searchParams.get("group"),"ranked");
  await main.getByRole("button",{name:"Same protocol only"}).click();
  assert.equal(await main.locator('[title*="other protocol"]').count(),0);
  await main.getByRole("button",{name:"Clear all",exact:true}).click();
  assert.equal(new URL(page.url()).searchParams.has("reference"),false);
  assert.ok(await main.locator('[title*="other protocol"]').count());
  await main.getByRole("checkbox",{name:"Compare OpenVLA",exact:true}).check();
  await main.getByRole("checkbox",{name:"Compare OpenVLA-OFT",exact:true}).check();
  await main.getByRole("link",{name:"Compare",exact:true}).click();
  await main.getByText("Suite by suite",{exact:true}).waitFor();
  assert.ok((await main.locator(".arc-verdict").allTextContents()).some(text=>text.includes("leads")));
  await main.getByRole("combobox",{name:"Comparison benchmark"}).click();
  await page.getByRole("option",{name:data.protocols.robocasa365.label,exact:true}).click();
  await main.getByText(/no published RoboCasa365 result/i).waitFor();
  await go("?view=compare&models=molmoact2-droid,pi05-droid&benchmark=molmospace");
  await main.getByText("Suite by suite",{exact:true}).waitFor();
  assert.ok(await main.getByRole("link",{name:/MolmoAct 2.*37.7%.*source/i}).count());
  const plotted = main.locator(".arc-score-point");
  for (const anchor of await plotted.all()) {
    await anchor.scrollIntoViewIfNeeded();
    assert.equal(await anchor.evaluate(a => {
      const {x,y,width,height} = a.getBoundingClientRect();
      return document.elementFromPoint(x+width/2, y+height/2)?.closest("a") === a;
    }), true, "each plotted source opens its own evidence");
  }
  await main.locator(".arc-name a").first().click();
  await main.getByRole("combobox",{name:"Published benchmark"}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("benchmark"),"molmospace");
  await main.getByRole("link",{name:"← Overview",exact:true}).waitFor();
  await go("?tab=molmospace");
  await main.locator(".ab-table .ab-model a").first().click();
  await main.getByRole("combobox",{name:"Published benchmark"}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("benchmark"),"molmospace");
  await go("?view=model&model=pi05");
  await main.getByRole("heading",{name:"π0.5",exact:true}).waitFor();
  assert.ok((await main.getByRole("link",{name:"Fine-tune in the lab",exact:true}).first().getAttribute("href")).includes("model=pi05"));
  await main.getByRole("heading",{name:"Training and model files"}).waitFor();
  await main.getByText("Does not fit",{exact:true}).first().waitFor();
  assert.ok(await main.getByText(/GiB total/).count());
  await go("?view=model&model=openvla");
  await main.getByText("Estimate exceeds memory",{exact:true}).first().waitFor();
  await go("?view=model&model=wall-oss-1");
  await main.getByRole("heading",{name:"WALL-OSS-1.0",exact:true}).waitFor();
  assert.equal(await main.getByRole("link",{name:"Fine-tune in the lab",exact:true}).count(),0);
  await go("?view=model&model=xiaomi-robotics-1-robocasa");
  await main.getByRole("combobox",{name:"Published benchmark"}).waitFor();
  assert.equal(await main.locator(".arp-hero .ar-publisher-logo").evaluate(img=>img.complete && img.naturalWidth>0),true);
  await go("?tab=lab:libero-heldout-actions");
  await main.getByText("Unranked measurements",{exact:true}).waitFor();
  await rows.filter({hasText:"Token accuracy"}).first().waitFor();
  await main.getByText(/No GPU device available/).waitFor();
  const selectable = main.getByRole("checkbox",{name:/Compare run vla-/});
  assert.equal(await selectable.count(),2);
  await selectable.nth(0).check();
  await selectable.nth(1).check();
  const comparison = main.locator('[aria-label="Selected local runs"]');
  await comparison.getByText("75.0%").waitFor();
  await comparison.getByText("50.0%").waitFor();
  assert.equal(await main.getByRole("link",{name:"Report",exact:true}).count(),3, "historical and comparable reports remain accessible");
  assert.equal(await main.getByRole("button",{name:"Run benchmark"}).isEnabled(),true);
  await main.getByRole("button",{name:"Run benchmark"}).click();
  const launch = page.getByRole("dialog",{name:"Run task benchmark"});
  await launch.waitFor();
  await launch.getByText(/GPU|compute/i).first().waitFor();
  await launch.getByRole("combobox",{name:"Benchmark suite"}).click();
  assert.equal(await page.getByRole("option").count(),1);
  await page.keyboard.press("Escape");
  await launch.getByRole("combobox",{name:"Fine-tuned checkpoint"}).click();
  assert.equal(await page.getByRole("option",{name:/π0.5/}).count(),0);
  await page.keyboard.press("Escape");
  await launch.getByRole("button",{name:"Cancel",exact:true}).click();

  await go("?tab=lab:pi05-libero-heldout-actions&checkpoint=missing-checkpoint");
  await main.getByText(/linked checkpoint is unavailable/).waitFor();
  assert.equal(await main.getByRole("button",{name:"Run benchmark"}).isDisabled(), true);
  await main.getByRole("link",{name:"Clear checkpoint selection"}).click();
  assert.equal(new URL(page.url()).searchParams.has("checkpoint"),false);
  await main.getByRole("heading",{name:"Translation RMSE"}).waitFor();
  await main.getByRole("table", {name:"Recorded task results"}).getByText("Reach target", {exact:true}).first().waitFor();
  const summaryValue = main.locator(".ab-kpi").filter({hasText:"Latest lab measurement"}).locator(".ab-kpi-val");
  assert.equal(await summaryValue.locator("span").innerText(),"controller units");
  assert.equal(await summaryValue.evaluate(el => el.scrollWidth <= el.clientWidth + 1
    && el.lastElementChild.scrollWidth <= el.lastElementChild.clientWidth + 1),true);
  const activeTab = main.getByRole("tab",{selected:true});
  assert.equal(await activeTab.evaluate(el => {
    const tab = el.getBoundingClientRect(), strip = el.closest('[role="tablist"]').getBoundingClientRect();
    return tab.left >= strip.left - 1 && tab.right <= strip.right + 1;
  }),true,"the benchmark selected by a deep link is visible inside the tab strip");
  const nativeRows = main.locator(".ab-table.lab tbody tr");
  assert.match(await nativeRows.nth(0).innerText(), /#1[\s\S]*0\.0625 controller units/);
  assert.match(await nativeRows.nth(1).innerText(), /#2[\s\S]*0\.125 controller units/);
  assert.equal(await main.getByRole("button",{name:"Run benchmark"}).isEnabled(),true);
  await main.getByRole("button",{name:"Run benchmark"}).click();
  await launch.waitFor();
  await launch.getByRole("button",{name:"Cancel",exact:true}).waitFor();
  assert.match(await launch.innerText(), /π0.5/);
  await launch.getByRole("button",{name:"Cancel",exact:true}).click();

  const nativeParents = data.lab.filter(row => row.suite === "pi05-libero-heldout-actions" && row.comparable).map(row => row.checkpoint);
  await page.goto(origin + "/workbench/?runs=" + nativeParents.join(",") + "&suite=pi05-libero-heldout-actions#compare");
  const bars = main.getByRole("region",{name:"Translation RMSE by task"});
  await bars.getByText(/native controller units axis/).waitFor();
  await bars.getByText(/change from the first to the last checkpoint, in native controller units/).waitFor();
  await bars.locator(".ev-bar").nth(1).waitFor();
  const heights = await bars.locator(".ev-bar").evaluateAll(elements => elements.map(el => parseFloat(el.style.height)).sort((a,b) => a-b));
  assert.deepEqual(heights,[50,100], "continuous actions scale against their measured maximum");
  await page.goto(origin + "/workbench/?suite=pi05-libero-heldout-actions#benchmarks");
  await main.getByRole("link",{name:"Run benchmark",exact:true}).first().waitFor();
  const benchmarkLink = new URL(await main.getByRole("link",{name:"Run benchmark",exact:true}).first().getAttribute("href"), origin);
  assert.ok(nativeParents.includes(benchmarkLink.searchParams.get("checkpoint")));
  assert.equal(benchmarkLink.searchParams.get("tab"),"lab:pi05-libero-heldout-actions");
  await go("?tab=robocasa");
  await main.getByRole("tab", {name:/RoboCasa/}).first().waitFor();
  const xiaomi = main.locator("tr.ab-famrow").filter({has:page.getByText("Xiaomi",{exact:true})});
  assert.equal(await xiaomi.evaluate(group => {
    let models = 0;
    for (let row = group.nextElementSibling; row && !row.matches(".ab-famrow,.ab-missing"); row = row.nextElementSibling) models++;
    return group.innerText.includes(models + " models") && models > 1;
  }),true,"the family header counts all its displayed models");
  await go("?view=sources&tab=review");
  const card = main.locator(".arsrc-review").filter({has:page.getByRole("link",{name:/SmolVLA/i})}).first();
  const done = page.waitForResponse(r=>r.url().endsWith("/api/arena/review") && r.request().method()==="POST");
  await main.getByText(/verified publisher scores are available for optional lab attestation/).waitFor();
  await card.getByRole("button",{name:/^Confirm /}).click();
  assert.equal((await done).status(),200);
  const after = await (await page.request.get(origin + "/api/arena")).json();
  assert.ok(after.published.filter(p=>p.source==="4").every(p=>p.status==="confirmed"));
  await go("");
  const pull = page.waitForResponse(r=>r.url().endsWith("/api/arena/pull") && r.request().method()==="POST");
  await main.getByRole("button",{name:"Refresh results"}).click();
  assert.equal((await pull).status(),202);
  await main.getByRole("heading",{name:"Sources",exact:true}).waitFor();
  await main.getByText("Unreachable",{exact:true}).first().waitFor();

  const reader = await browser.newContext();
  const logged = await reader.request.post(origin + "/api/auth/login",{headers:{Origin:origin},data:{user:"reader",password:process.env.DOZO_TEST_ACCOUNT_PASSWORD}});
  assert.equal(logged.status(),200);
  const viewer = await reader.newPage();
  await viewer.goto(origin+"/workbench/?tab=lab:libero-heldout-actions#arena");
  await viewer.getByText("No measured score yet",{exact:true}).waitFor({timeout:10000}).catch(async err => {
    const status = await (await reader.request.get(origin+"/api/auth/session")).json();
    const api = await reader.request.get(origin+"/api/arena");
    const payload = await api.json();
    throw new Error(err.message + " · reader workspace=" + status.workspace + ", HTTP " + api.status() +
      ", lab count=" + payload.lab?.length + ", current page=" + viewer.url() +
      ", visible content=" + (await viewer.locator("body").innerText()).slice(0,2200));
  });
  assert.equal((await (await reader.request.get(origin+"/api/arena")).json()).lab.length,0);
  assert.equal(await viewer.getByRole("button",{name:"Run benchmark"}).isDisabled(),true);
  await viewer.goto(origin+"/workbench/#arena");
  assert.equal(await viewer.getByRole("button",{name:"Refresh results"}).isDisabled(),true);
  await viewer.getByRole("button",{name:/^Columns · /}).click();
  const mine = viewer.getByRole("dialog",{name:"Columns"});
  assert.equal(await mine.getByRole("button",{name:"Lab default",exact:true}).count(),0,"only workspace editors change the lab default");
  await mine.getByRole("checkbox",{name:"RoboCasa",exact:true}).uncheck();
  await mine.getByRole("button",{name:"Save columns"}).click();
  await mine.waitFor({state:"hidden"});
  assert.deepEqual((await (await reader.request.get(origin+"/api/arena")).json()).matrix.visible_benchmarks,["robodojo-sim","robodojo-real","libero"]);
  assert.deepEqual((await (await page.request.get(origin+"/api/arena")).json()).matrix.visible_benchmarks,["robodojo-sim","robodojo-real","libero","robocasa"]);
  await viewer.close();
  await page.setViewportSize({width:390,height:844});
  for (const path of ["", "?view=model&model=pi05", "?view=compare&models=molmoact2-droid,pi05-droid&benchmark=molmospace", "?view=sources", "?tab=lab:libero-heldout-actions"]) {
    await go(path);
    await main.locator(".ar-page").first().waitFor();
    await main.locator(".ar-page h1").first().waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"mobile overflow: "+path);
    if (!path) {
      const search = await main.getByRole("searchbox",{name:"Search models or publishers"}).boundingBox();
      assert.ok(search.width >= 180 && search.height >= 40, "the mobile search remains readable and touchable");
      const region = main.getByRole("region",{name:/Benchmark matrix, scroll/});
      assert.ok(await region.evaluate(el => {
        const label=el.querySelector(".mx-corner");
        const start=label.getBoundingClientRect();
        el.scrollLeft=120; el.scrollTop=280;
        const after=label.getBoundingClientRect();
        return el.scrollLeft>0 && el.scrollTop>0 && Math.abs(after.left-start.left)<2 && Math.abs(after.top-start.top)<2;
      }), "model names stay visible when browsing wide matrices");
      assert.ok(await main.locator(".mx-group .ar-mark").first().evaluate(el=>el.getBoundingClientRect().width>=26));
    }
    if (path.includes("pi05-droid")) {
      const mark = main.locator('[data-family="pi"] .ar-publisher-logo').last();
      await mark.scrollIntoViewIfNeeded();
      assert.equal(await mark.evaluate(img => img.naturalWidth > 0 && getComputedStyle(img).backgroundColor === "rgb(36, 36, 42)"), true, "white PI artwork has a contrasting background");
    }
  }
  assert.deepEqual(errors,[]);
  console.log("Signed-in Model arena passed the default matrix with variant results and protocol-marked ranks, the Columns drawer with reordering and persistence, workspace lab columns with native units, scoped latest-run ranks and links, coverage filtering, separate benchmark variants, official rank and units, published ranking, per-score sources, cross-benchmark comparison, hardware and logos, local outcomes and launch dialog, review and manual refresh, read-only workspace isolation, and mobile navigation.");
} finally {
  await browser.close();
}
