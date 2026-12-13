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
  const budgetLabel = budget => budget.label + " · " + budget.capacity_gib + " GiB";
  const fitMenu = main.locator(".mx-menu:has(input[name=mx-fit])");
  await fitMenu.locator("summary").click();
  for (const budget of Object.values(data.computers)) {
    await fitMenu.getByRole("radio", {name:"Inference · " + budgetLabel(budget), exact:true}).waitFor();
  }
  await fitMenu.locator("summary").click();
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
  await page.setViewportSize({width:1024,height:768});
  await page.evaluate(() => document.fonts.ready);
  assert.ok(await matrix.locator(".mx-cell").first().evaluate(cell => {
    const bounds = cell.getBoundingClientRect();
    return bounds.right <= innerWidth && bounds.bottom <= innerHeight;
  }), "The first reported score and rank are visible on a tablet before scrolling");
  for (const width of [1024, 961, 820]) {
    await page.setViewportSize({width,height:768});
    assert.ok(await main.locator(".mx-heading").evaluate(header => {
      const [columns, upload] = Array.from(header.querySelectorAll(".btn"), button => button.getBoundingClientRect());
      return columns.top === upload.top && upload.right <= header.getBoundingClientRect().right;
    }), "Columns and Import stay together at " + width);
  }
  await page.setViewportSize({width:1440,height:1000});
  // Open a reported score in the same ranking context, then revisit the matrix.
  const openLibero = matrix.getByRole("link",{name:/^OpenVLA · LIBERO .*76\.5 /});
  const liberoHeader = matrix.locator("thead").getByRole("link",{name:"LIBERO",exact:true});
  const reference = main.getByRole("button",{name:"Same protocol only",exact:true});
  assert.equal(new URL(await openLibero.getAttribute("href"),origin).searchParams.has("reference"),false);
  await reference.click();
  const expectedRank = await openLibero.locator("small").innerText();
  assert.match(expectedRank,/^Arena #\d+\/\d+$/);
  assert.equal(new URL(await liberoHeader.getAttribute("href"),origin).searchParams.get("reference"),"1");
  const trackedLink = await openLibero.getAttribute("href");
  assert.equal(new URL(trackedLink, origin).searchParams.get("list"), "tracked");
  await openLibero.click();
  await main.getByRole("heading", {name:"Scores by memory budget"}).waitFor();
  const budgetHint = await main.locator(".ab-published .ar-fit").first().getAttribute("aria-label");
  for (const budget of Object.values(data.computers)) assert.ok(budgetHint.includes(budgetLabel(budget)));
  const openRank = main.locator(".ab-table tr").filter({has:page.getByText("OpenVLA",{exact:true})}).locator(".ar-rank");
  assert.equal(await openRank.innerText(),expectedRank.replace("Arena ",""));
  assert.equal(await reference.getAttribute("aria-pressed"),"true");
  assert.equal(new URL(page.url()).searchParams.get("tab"),"libero");
  await page.goBack();
  assert.equal(await openLibero.locator("small").innerText(),expectedRank);
  await main.getByRole("button",{name:"All results, protocol marked",exact:true}).click();
  assert.equal(new URL(await liberoHeader.getAttribute("href"),origin).searchParams.has("reference"),false);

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
  // Start from grouped rows in the tracked list. Both scores belong to distinct named variants.
  await go("");
  const pair = ["pi05", "xiaomi-robotics-1"];
  const pairQuery = "?view=compare&models=" + pair.join(",");
  const scores = pair.map(id => data.published.find(p => p.model === id + "-robodojo" && p.benchmark === "robodojo-sim" && p.suite === "average"));
  for (const id of pair) {
    const name = data.models.find(m => m.id === id).name;
    await matrix.getByRole("checkbox",{name:"Compare " + name, exact:true}).check();
  }
  const tray = main.getByRole("region",{name:"Models to compare"});
  await tray.getByRole("link",{name:"Compare", exact:true}).click();
  const benchmarkSelect = main.getByRole("combobox",{name:"Comparison benchmark"}).and(main.locator(":enabled"));
  assert.match(await benchmarkSelect.innerText(), /RoboDojo Sim/);
  const cards = main.locator(".arc-card");
  for (const [i, score] of scores.entries()) {
    const card = cards.nth(i);
    await card.getByText(budgetLabel(data.computers.simulation), {exact:true}).waitFor();
    const variantName = data.models.find(m => m.id === score.model).name;
    const link = new URL(await card.getByRole("link",{name:variantName,exact:true}).getAttribute("href"),origin);
    assert.equal(link.searchParams.get("model"),score.model);
    assert.equal(link.searchParams.get("benchmark"),score.benchmark);
    assert.equal(await card.locator(".arc-big").first().innerText(),score.value + " points");
    assert.equal(await card.locator(".ar-rank").innerText(),"#" + score.official_rank + "/" + score.ranked_entries);
    assert.match(await card.locator(".ar-rank-label").innerText(), /Publisher/);
    assert.ok(await main.getByRole("link",{name:variantName + " · " + score.value + " points · source " + score.source}).count());
  }
  const suiteChart = main.getByRole("group",{name:"Suite chart"});
  const pointsButton = suiteChart.getByRole("button",{name:"Points"});
  const heatmapButton = suiteChart.getByRole("button",{name:"Heatmap"});
  const percentMap = main.getByRole("group",{name:"Suite scores (%)"});
  const pointsMap = main.getByRole("group",{name:"Suite scores (points)"});
  assert.equal(await pointsButton.getAttribute("aria-pressed"),"true");
  await heatmapButton.click();
  for (const [panel, suite] of [[pointsMap,"average"],[percentMap,"success_rate"]]) {
    await panel.locator("svg text").first().waitFor();
    const labels = await panel.locator("svg text").allTextContents();
    assert.ok(["A","B"].every(letter => labels.includes(letter)), "column letters match the checkpoint legend");
    const expected = scores.map(score => data.published.find(p => p.model === score.model && p.benchmark === score.benchmark && p.suite === suite));
    assert.deepEqual(await panel.getByRole("link").allTextContents(),expected.map(p=>String(p.value)), "each unit has its own scale");
    assert.equal(await panel.getByRole("link").first().getAttribute("href"),expected[0].evidence_url);
  }
  await pointsButton.click();
  assert.equal(await main.locator(".arc-score-point").count(),4);
  await benchmarkSelect.click();
  await page.getByRole("option",{name:data.protocols.robocasa.label, exact:true}).click();
  await main.getByText(/XR1 paper evaluation uses another protocol/).waitFor();
  assert.equal(await main.locator(".arc-verdict").filter({hasText:"leads"}).count(),0,"deviating results cannot win");
  await page.reload();
  assert.equal(await benchmarkSelect.innerText(),data.protocols.robocasa.label,"an explicit benchmark survives a reload");
  const arenaTabs = main.getByRole("navigation",{name:"Model arena"});
  await arenaTabs.getByRole("link",{name:/^Sources/}).click();
  await main.getByRole("heading",{name:"Sources",exact:true}).waitFor();
  await arenaTabs.getByRole("link",{name:/^Compare/}).click();
  assert.equal(await benchmarkSelect.innerText(),data.protocols.robocasa.label,"the Compare tab reopens the chosen benchmark");
  assert.equal(new URL(page.url()).searchParams.get("models"),pair.join(","));
  await go("?view=compare&models=openvla,pi05-libero-lerobot,pi05-libero&benchmark=libero");
  // Every selected model has its own series color, and lab checkpoints are compared on their own page.
  await main.locator(".arc-pick").nth(2).waitFor();
  const pickColours = await main.locator(".arc-pick").evaluateAll(picks => picks.map(el => getComputedStyle(el).borderColor));
  assert.equal(new Set(pickColours).size, 3, "each compared model has a distinct colour");
  assert.equal(new URL(await main.getByRole("link",{name:"Compare lab checkpoints"}).getAttribute("href"), origin).hash, "#compare");
  // Run in the lab opens a lab suite with recorded runs, where a checkpoint can be benchmarked.
  assert.match(new URL(await main.getByRole("link",{name:"Run in the lab"}).getAttribute("href"), origin).searchParams.get("tab"), /^lab:/);
  const specs = main.locator(".arp-table-card").filter({hasText:"Specifications"});
  await specs.getByText("Parameters",{exact:true}).waitFor();
  const parameters = specs.locator(".arc-cell");
  assert.match(await parameters.nth(0).innerText(),/Stated · 1/);
  for (const index of [1,2]) {
    assert.match(await parameters.nth(index).innerText(),/Not stated/);
    assert.equal(await parameters.nth(index).locator(".ar-prov").count(),0);
  }
  // Exercise boundary cases in a browser-only response. The two pi05 variants use other protocols.
  const liberoComparison = url => url.pathname === "/api/arena" && url.searchParams.get("models") === "openvla,pi05-libero-lerobot,pi05-libero";
  await heatmapButton.click();
  await page.route(liberoComparison, async route => {
    const response = await route.fetch({headers:{...route.request().headers(),"if-none-match":""}});
    const snapshot = await response.json();
    const score = suite => snapshot.published.find(p => p.model === "openvla" && p.benchmark === "libero" && p.suite === suite);
    score("spatial").value = 0;
    score("object").metric_unit = "points";
    score("goal").value = 101;
    Object.assign(score("long"),{status:"unconfirmed",verification:null});
    await route.fulfill({json:snapshot});
  });
  await page.reload();
  await percentMap.locator("svg text").first().waitFor();
  assert.deepEqual(await percentMap.getByRole("link").allTextContents(),["0","76.5"]);
  assert.equal(await percentMap.getByText("—",{exact:true}).count(),13,"unverified, mismatched and out-of-range scores are distinct from zero");
  await page.unroute(liberoComparison);
  await go("?view=compare&models=pi05-droid,xiaomi-robotics-1-robodojo&benchmark=robodojo-sim");
  await main.getByText(/π0.5-DROID has no published RoboDojo Sim result/).waitFor();
  assert.equal(await cards.first().locator(".arc-big").first().innerText(),"—","an explicit variant cannot borrow a sibling's score");
  await heatmapButton.click();
  assert.equal(await pointsMap.getByText("—",{exact:true}).count(),1,"missing measurements have no heatmap value");
  await go("");
  await tray.getByRole("button",{name:"Clear",exact:true}).click();
  await go("?tab=robodojo-sim");
  await page.setViewportSize({width:1094,height:820});
  const bestScore = main.locator(".ab-kpi-val b").first();
  assert.match(await bestScore.innerText(), /points/);
  assert.ok(await bestScore.evaluate(el => getComputedStyle(el).color === getComputedStyle(el.parentElement).color),
    "summary scores use the readable text color even at the darkest end of the heatmap");
  await page.setViewportSize({width:1440,height:1000});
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
  assert.equal(new URL(await openLibero.getAttribute("href"), origin).searchParams.get("list"), "full");
  await page.goto(new URL(trackedLink, origin).href);
  assert.equal(await openRank.innerText(), expectedRank.replace("Arena ", ""));
  assert.equal(await fullList.isChecked(), false);
  await go("");
  await matrix.locator("tr.entrant").first().waitFor();
  assert.equal(await fullList.isChecked(), true, "a shared ranking link does not change the saved list");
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
    // The column headings persist. It is the protected rows that must clear on access loss.
    const visibleMatrix = outage.getByRole("table", {name: "Benchmark matrix"})
      .filter({ has: outage.locator('tbody th[scope="row"]') });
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
  await search.fill("no-matching-model-fixture");
  await main.getByRole("button", {name:"Clear filters"}).click();
  assert.equal(await search.inputValue(), "");
  assert.ok(await search.evaluate(el => document.activeElement === el));
  await matrix.waitFor();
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
  assert.match(await libero.getAttribute("aria-label"), /Arena rank [#=]\d+ of \d+ · other protocol/);
  await main.getByRole("button",{name:"Same protocol only",exact:true}).click();
  assert.match(await libero.getAttribute("aria-label"), /not ranked · other protocol/);
  const scoreLink = new URL(await libero.getAttribute("href"), origin);
  const sourceModel = data.models.find(m => m.id === scoreLink.searchParams.get("score_model"));
  assert.ok(sourceModel);
  await libero.click();
  const linkedRow = main.locator(".ab-published tr").filter({ has: page.getByRole("checkbox", { name: "Compare " + sourceModel.name, exact: true }) });
  await linkedRow.locator(".ar-evidence").first().waitFor();
  assert.equal(await linkedRow.locator(".ar-rank").innerText(), "≠");
  assert.equal(await reference.getAttribute("aria-pressed"), "true");
  await page.goBack();
  await libero.waitFor();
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
  const columnsResize = settings.getByRole("button", {name: "Resize window"});
  const beforeResize = await settings.boundingBox();
  await columnsResize.press("ArrowLeft");
  const wider = await settings.boundingBox();
  assert.ok(wider.width > beforeResize.width && wider.height === beforeResize.height, "Columns widens from the left edge");
  await columnsResize.press("Enter");
  assert.equal((await settings.boundingBox()).width, beforeResize.width);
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
  const boardRank = drilldown.locator("xpath=ancestor::tr").locator(".ar-rank");
  assert.equal(await boardRank.innerText(),"#" + official.official_rank + "/" + official.ranked_entries);
  assert.ok(await main.getByRole("link",{name:variant.name+" "+data.protocols["robodojo-sim"].suites.find(s=>s.id===official.suite).label+" "+official.value+" points · source "+official.source}).count());
  const publishedBoard = main.locator(".ab-published");
  const metricNames = await publishedBoard.locator("th.sc .ab-sort").allTextContents();
  for (const width of [390, 320]) {
    await page.setViewportSize({width,height:844});
    assert.deepEqual(await publishedBoard.locator("th.sc .ab-sort").allTextContents(),metricNames);
    assert.ok(await publishedBoard.evaluate(pane => {
      const bounds = pane.getBoundingClientRect();
      const controls = pane.querySelectorAll(".ab-sort,.ab-model b,.ab-pick,.ar-rank,.ar-cell");
      return pane.scrollWidth <= pane.clientWidth + 1 && bounds.left >= 0 && bounds.right <= innerWidth
        && Array.from(controls).every(control => {
          const box = control.getBoundingClientRect();
          return box.width > 0 && box.left >= bounds.left && box.right <= bounds.right;
        });
    }),"model names, rank, sort controls and scores fit together at " + width);
    const score = drilldown.locator("xpath=ancestor::tr").locator(".avg .ar-evidence");
    await score.evaluate(el => el.scrollIntoView({block:"center"}));
    await score.click({trial:true});
    assert.ok(await score.evaluate(link => {
      const name = link.closest("tr").querySelector(".ab-model b").getBoundingClientRect();
      const cell = link.closest("td");
      return name.top >= 0 && name.bottom <= cell.getBoundingClientRect().top
        && getComputedStyle(cell, "::before").content.includes("points");
    }),"the publisher score, its unit and its model remain visible together");
  }
  await publishedBoard.locator("th.sc .ab-sort.on").click();
  await publishedBoard.locator('th.sc[aria-sort="ascending"]').waitFor();
  await page.setViewportSize({width:1440,height:1000});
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
  const receipt = data.published.find(p => p.model==="openvla" && p.benchmark==="libero" && p.suite==="average");
  assert.ok(await main.getByRole("link",{name:/^OpenVLA Average .*source/i}).getAttribute("href") === receipt.evidence_url);
  const memoryData = main.locator(".ab-plot-data");
  const openMemory = memoryData.getByRole("row").filter({has:page.getByRole("link",{name:"OpenVLA",exact:true})});
  const openModel = data.models.find(m => m.id === receipt.model);
  await memoryData.locator("summary").press("Enter");
  assert.match(await openMemory.innerText(), /Verified reference[\s\S]*18 GB[\s\S]*estimated/i);
  assert.equal(await openMemory.getByRole("link",{name:/76\.5%/}).getAttribute("href"),receipt.evidence_url);
  assert.ok(await memoryData.getByText("Other protocol",{exact:true}).count());
  const memoryMode = main.getByRole("group",{name:"Memory for"});
  await memoryMode.getByRole("button",{name:"Full",exact:true}).click();
  assert.ok((await openMemory.innerText()).includes(openModel.memory.full.gb + " GB"));
  await openMemory.getByRole("link",{name:"OpenVLA",exact:true}).press("Enter");
  await main.getByRole("heading",{name:"Published results",exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("model"),receipt.model);
  const memoryBar = main.locator("button.ar-membar").first();
  await memoryBar.hover();
  const memoryTip = page.getByRole("tooltip").filter({ hasText: /18 GB · reference capacity/ });
  await memoryTip.waitFor();
  await memoryBar.click();
  await page.mouse.move(2, 2);
  assert.ok(await memoryTip.isVisible());
  await memoryBar.press("Escape");
  await memoryTip.waitFor({ state:"hidden" });
  await page.goBack();

  // Click the reported value using the visible log and score axes, independent of SVG symbol markup.
  const scatter = main.getByRole("img",{name:/LIBERO Average .*Inference memory/});
  await scatter.locator("svg text").first().waitFor();
  await scatter.evaluate(el => el.scrollIntoView({block:"center"}));
  const tick = async value => {
    const box = await scatter.locator("svg").getByText(String(value),{exact:true}).boundingBox();
    return {x:box.x+box.width/2, y:box.y+box.height/2};
  };
  const [one, sixtyFour, zero, hundred] = await Promise.all([1,64,0,100].map(tick));
  await page.evaluate(() => { window.__arenaDocument = true; });
  await page.mouse.click(one.x + (sixtyFour.x-one.x) * Math.log2(openModel.memory.inference.gb)/6,
    zero.y + (hundred.y-zero.y) * receipt.value/100);
  await main.getByRole("heading",{name:"Published results",exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("model"),receipt.model);
  assert.equal(new URL(page.url()).searchParams.get("benchmark"),receipt.benchmark);
  assert.equal(await page.evaluate(() => window.__arenaDocument),true, "the memory scatter uses in-document navigation");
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
  const sortedRanks = await main.locator(".ab-table tbody .ar-rank-label .ar-rank").allInnerTexts();
  const positions = sortedRanks.map(label => Number(label.match(/\d+/)[0]));
  assert.deepEqual(positions, [...positions].sort((a,b) => a-b), "Ranked orders all displayed protocols by score");
  await main.getByRole("button",{name:"Same protocol only"}).click();
  assert.equal(await main.locator('[title*="other protocol"]').count(),0);
  await main.getByRole("button",{name:"Clear all",exact:true}).click();
  assert.equal(new URL(page.url()).searchParams.has("reference"),false);
  assert.ok(await main.locator('[title*="other protocol"]').count());
  await main.getByRole("checkbox",{name:"Compare OpenVLA",exact:true}).check();
  await main.getByRole("checkbox",{name:"Compare OpenVLA-OFT",exact:true}).check();
  const directComparison = new URL(await main.getByRole("link",{name:"Compare",exact:true}).getAttribute("href"), origin);
  await arenaTabs.getByRole("link",{name:/^Sources/}).click();
  await main.getByRole("heading",{name:"Sources",exact:true}).waitFor();
  const indirectComparison = new URL(await arenaTabs.getByRole("link",{name:/^Compare/}).getAttribute("href"), origin);
  for (const key of ["models", "benchmark", "exact"]) assert.equal(indirectComparison.searchParams.get(key), directComparison.searchParams.get(key));
  await page.goBack();
  await main.getByRole("link",{name:"Compare",exact:true}).click();
  await main.getByText("Suite by suite",{exact:true}).waitFor();
  assert.ok((await main.locator(".arc-verdict").allTextContents()).some(text=>text.includes("leads")));
  assert.match(await cards.first().locator(".ar-rank-label").innerText(),/Arena\s*#\d+\/\d+/);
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
  for (const budget of Object.values(data.computers)) {
    const group = main.locator(".arp-hw-group").filter({hasText:budget.label});
    await group.getByText(budget.card + " · " + budget.capacity_gib + " GiB", {exact:true}).waitFor();
  }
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

  // Fixture timestamps tie, and the service puts the attempt that records its exact weights first.
  // Reorder the registry by ID instead, so a legacy attempt reads as the newest one.
  const compareRegistry = "**/api/training/vla?view=registry";
  await page.route(compareRegistry, async route => {
    const response = await route.fetch({headers:{...route.request().headers(),"if-none-match":""}});
    const snapshot = await response.json();
    snapshot.runs.sort((a,b) => b.created_at - a.created_at || b.id.localeCompare(a.id));
    await route.fulfill({json:snapshot});
  });
  // The two newest checkpoints in this order (f, c) have no shared protocol.
  // Only f and b have verified latest attempts for the same suite.
  await page.goto(origin + "/workbench/#compare");
  await main.getByRole("region",{name:"Translation RMSE by task"}).waitFor();
  const automatic = new URL(page.url()).searchParams;
  assert.deepEqual(automatic.get("runs").split(",").map(id => id.slice(-6)).sort(), ["bbbbbb", "ffffff"]);
  assert.equal(automatic.get("suite"), "pi05-libero-heldout-actions");
  await main.locator(".ev-compare-summary .delta").first().waitFor();

  // Legacy aggregates identify the suite on the run, without repeating it in the report.
  await page.goto(origin + "/workbench/?view=overview&job=vla-" + "c".repeat(32) + "&compare=vla-" + "a".repeat(32) + "#training");
  const compared = main.getByRole("group",{name:"Compared training runs"});
  const success = "LIBERO Spatial · ten tasks · Task success · Latest attempt ";
  await compared.getByRole("region",{name:"Primary run"}).getByTitle(success + "222222",{exact:true}).locator("..").getByText("60%").waitFor();
  await compared.getByRole("region",{name:"Compare run"}).getByTitle(success + "000000",{exact:true}).locator("..").getByText("80%").waitFor();
  await compared.getByTitle("LIBERO · held-out action prediction · Token accuracy · Latest attempt eeeeee",{exact:true}).locator("..").getByText("37.5%").waitFor();
  assert.doesNotMatch(await compared.innerText(), /undefined/);
  await main.getByRole("table",{name:/LIBERO Spatial · ten tasks/}).getByText("60%",{exact:true}).waitFor();
  await page.goto(origin + "/workbench/#checkpoints");
  // Performance is the latest saved evaluation of the exact weights, the record Compare and Model arena rank.
  const registryTable = main.getByRole("table",{name:"Checkpoint registry"});
  const rowOf = suffix => registryTable.getByRole("row").filter({has:page.getByRole("checkbox",{name:new RegExp("Select .*" + suffix + "$")})});
  await rowOf("aaaaaa").locator(".ck-performance").getByText("50.0%",{exact:true}).waitFor();
  assert.match(await rowOf("aaaaaa").locator(".ck-performance").innerText(), /Token accuracy · LIBERO/);
  assert.match(await rowOf("bbbbbb").locator(".ck-performance").innerText(), /0\.0625[\s\S]*native controller units[\s\S]*Translation RMSE/);
  // Every policy checkpoint with a benchmark suite can be compared, foundation checkpoints included.
  assert.equal(await rowOf("bbbbbb").getByRole("checkbox").isEnabled(), true);
  assert.equal(await main.getByRole("button",{name:"Previous"}).count(), 0, "one page of checkpoints has no pagination");
  // The checkpoint name opens its own page, with an address that can be shared.
  await registryTable.getByRole("link",{name:/cccccc$/}).click();
  assert.equal(new URL(page.url()).searchParams.get("checkpoint"), "vla-" + "c".repeat(32));
  await main.getByRole("heading",{level:1,name:/cccccc$/}).waitFor();
  const summaryStats = main.getByRole("region",{name:"Checkpoint summary"});
  await summaryStats.getByText("75.0%").waitFor();
  assert.match(await summaryStats.innerText(), /Published openvla weights/);
  assert.doesNotMatch(await summaryStats.innerText(), /From scratch/);
  await main.getByRole("table",{name:"Saved evaluations"}).getByRole("link",{name:"Run 000051"}).waitFor();
  await main.getByRole("button",{name:"Run benchmark"}).click();
  await page.getByRole("dialog",{name:"Run task benchmark"}).getByRole("button",{name:"Cancel",exact:true}).click();
  await page.goBack();
  await registryTable.waitFor();
  for (const suffix of ["cccccc", "aaaaaa"]) {
    await main.getByRole("checkbox",{name:new RegExp("Select .*" + suffix + "$")}).check();
  }
  await main.getByRole("link",{name:"Compare 2 selected"}).click();
  const summary = main.getByRole("table",{name:/^Summary, differences/});
  const tokenRow = summary.getByRole("row").filter({has:page.getByRole("rowheader",{name:/Token accuracy/})});
  const verified = tokenRow.getByRole("cell",{name:"75.0%",exact:true});
  const historical = tokenRow.getByRole("cell",{name:"37.5%",exact:true});
  await verified.getByText(/^Protocol /).waitFor();
  await historical.getByText("Unranked",{exact:true}).waitFor();
  // The reason is stated once for the table, not in every cell.
  assert.equal(await main.getByText(/^Unranked · .+/).count(), 1);
  await main.getByText(/newest attempt per checkpoint and suite/).waitFor();
  assert.equal(await tokenRow.locator(".delta, .best").count(),0);
  const tokenLab = data.lab.filter(r => r.suite === "libero-heldout-actions");
  for (const [cell, name, value] of [[verified,"Run 000051",75], [historical,"Run eeeeee",37.5], [historical,"Arena 50.0% · Run 000050",50]]) {
    const target = new URL(await cell.getByRole("link",{name, exact:true}).getAttribute("href"),origin);
    assert.equal(target.hash,"#training");
    assert.equal(target.searchParams.get("view"),"runs");
    assert.equal(target.searchParams.get("job"),tokenLab.find(r => r.value === value).run_id);
  }
  await page.setViewportSize({width:390,height:844});
  await verified.getByText("cccccc",{exact:true}).waitFor();
  await historical.getByText("aaaaaa",{exact:true}).waitFor();
  assert.ok(await tokenRow.evaluate(row => {
    const header = row.querySelector('[role="rowheader"]').getBoundingClientRect();
    const cells = Array.from(row.querySelectorAll('[role="cell"]'), el => el.getBoundingClientRect());
    return header.left >= 0 && header.right <= innerWidth && cells.every(cell =>
      cell.top >= header.bottom && cell.left >= 0 && cell.right <= innerWidth);
  }),"mobile metrics and checkpoint scores fit together without horizontal scrolling");
  await page.unroute(compareRegistry);
  await tokenRow.getByRole("link",{name:/Model arena/}).click();
  await main.getByText("Unranked measurements",{exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("tab"),"lab:libero-heldout-actions");
  const checkLabWidth = async () => {
    const tables = main.locator(".ab-lab .ab-scroll");
    assert.ok(await tables.evaluateAll(panes => panes.length > 0 && panes.every(pane => {
      const bounds = pane.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && pane.scrollWidth <= pane.clientWidth + 1
        && Array.from(pane.querySelectorAll("tbody tr > *, tbody a")).every(el => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
        });
    })), "Lab scores, tasks and attempts fit their panels without horizontal scrolling");
  };
  await main.getByText(/No GPU device available/).waitFor();
  await checkLabWidth();
  for (const result of tokenLab) {
    const run = page.getByRole("link",{name:"Run " + result.run_id.slice(-6),exact:true});
    const row = main.locator(".ab-table.lab tbody tr").filter({has:run});
    assert.equal(await row.locator(".ab-ckpt small").innerText(),result.checkpoint.slice(-8));
    assert.equal(await row.locator(".ar-cell").innerText(),String(result.value));
    assert.equal(await row.getByRole("link",{name:"Report",exact:true}).getAttribute("href"),result.evidence_url);
    assert.equal(new URL(await run.getAttribute("href"),origin).searchParams.get("job"),result.run_id);
  }
  await page.setViewportSize({width:1440,height:1000});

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
  await page.setViewportSize({width:390,height:844});
  await checkLabWidth();
  await main.getByText("Suite for new runs", {exact:true}).waitFor();
  await main.getByText(/2 recorded frames · lower is better/).waitFor();
  await selectable.nth(1).check();
  await selectable.nth(0).check();
  await comparison.getByText(/controller units · lower is better/).waitFor();
  assert.deepEqual(await comparison.locator("b").allTextContents(), ["0.0625 controller units", "0.125 controller units"]);
  assert.ok(await comparison.locator("b").evaluateAll(values => values.every(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getClientRects().length === 1 && el.getBoundingClientRect().right <= innerWidth;
  })));
  await page.setViewportSize({width:1440,height:1000});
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
  const columns = bars.locator("svg path[fill]:not([fill=none]):not(defs *)");
  await columns.nth(1).waitFor();
  const heights = await columns.evaluateAll(paths => paths.map(path => path.getBBox().height).sort((a, b) => a - b));
  assert.equal(heights.length, 2, "both checkpoints render as SVG bars");
  assert.ok(heights[0] > 0 && Math.abs(heights[0] * 2 - heights[1]) < 1, "continuous actions share a proportional axis");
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
  // A source that failed can be pulled again on its own; the header offers every problem source at once.
  await go("?view=sources&tab=pull");
  await main.getByRole("button",{name:/^Pull \d+ with problems$/}).waitFor();
  const failed = main.locator(".arsrc-table tbody tr").filter({hasText:"Unreachable"}).first();
  const sourceList = main.locator(".arsrc-list");
  assert.ok(await sourceList.evaluate(table => table.parentElement.scrollWidth <= table.parentElement.clientWidth + 1),
    "the source, state and retry control fit at 1440px");
  const single = page.waitForResponse(r=>r.url().endsWith("/api/arena/pull") && r.request().method()==="POST");
  await failed.getByRole("button",{name:/^Pull .+ again$/}).click();
  const reply = await single;
  assert.equal(reply.status(),202);
  assert.equal(JSON.parse(reply.request().postData()).sources.length,1);
  assert.equal((await reply.json()).only.length,1);
  await go(pairQuery + "&benchmark=robodojo-sim");
  const saved = main.locator(".arc-source-state");
  await saved.getByText("Unreachable",{exact:true}).waitFor();
  assert.match(await saved.innerText(),/Showing saved scores/);
  assert.equal(await cards.first().locator(".arc-big").first().innerText(),scores[0].value + " points");
  await saved.getByRole("link").click();
  await sourceList.waitFor();
  assert.ok(await sourceList.evaluate(table => table.parentElement.scrollWidth <= table.parentElement.clientWidth + 1),
    "all sources fit at 1440px");
  assert.equal(new URL(page.url()).searchParams.get("source"), scores[0].source);
  const targetSource = sourceList.locator('tr[aria-current="true"]');
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    assert.equal(await targetSource.locator(".ar-srcid").innerText(), scores[0].source);
    assert.match(await targetSource.innerText(), /Unreachable[\s\S]*Saved scores available[\s\S]*No live version/);
    await page.waitForFunction(() => {
      const link = document.querySelector('.arsrc-list tr[aria-current="true"] a');
      const rect = link?.getBoundingClientRect();
      return link === document.activeElement && rect.top >= 0 && rect.bottom <= innerHeight;
    });
  }

  // An unreachable source counts alongside changes and missing evidence in both summaries.
  await go("");
  const attention = main.locator(".mx-stat").filter({hasText:"Needs attention"});
  await attention.getByText(/unreachable/).waitFor();
  const total = await attention.locator("b").innerText();
  const snapshot = await (await page.request.get(origin + "/api/arena")).json();
  assert.equal(Number(total), snapshot.pending.length + snapshot.sources.filter(s=>s.state==="unreachable").length
    + snapshot.published.filter(p=>p.status==="unconfirmed" && !p.verification).length);
  await arenaTabs.getByRole("link",{name:"Leaderboards"}).click();
  assert.equal(await main.locator(".ab-kpi").filter({hasText:"Needs attention"}).locator("b").innerText(),total);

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
  for (const path of ["", "?tab=libero", "?view=model&model=pi05", "?view=compare&models=molmoact2-droid,pi05-droid&benchmark=molmospace", "?view=sources", "?tab=lab:libero-heldout-actions"]) {
    await go(path);
    await main.locator(".ar-page").first().waitFor();
    await main.locator(".ar-page h1").first().waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),"mobile overflow: "+path);
    if (!path) {
      await matrix.locator('tbody th[scope="row"]').first().waitFor();
      for (const menu of await main.locator(".mx-menu").all()) {
        const trigger = menu.locator("summary");
        await trigger.click();
        assert.ok(await menu.getByRole("group").evaluate(el => {
          const panel = el.getBoundingClientRect();
          const card = el.closest(".mx-card").getBoundingClientRect();
          return panel.left >= card.left && panel.right <= card.right && el.scrollWidth <= el.clientWidth + 1;
        }), "Both matrix filters open fully inside the mobile card");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Escape");
        assert.ok(await trigger.evaluate(el => document.activeElement === el && !el.parentElement.open),
          "Escape closes a matrix filter and restores focus");
      }
      const search = await main.getByRole("searchbox",{name:"Search models or publishers"}).boundingBox();
      assert.ok(search.width >= 180 && search.height >= 40, "the mobile search remains readable and touchable");
      const region = main.getByRole("region",{name:/Benchmark matrix, scroll/});
      assert.ok(await region.evaluate(el => {
        const corner = el.querySelector(".mx-corner").getBoundingClientRect();
        const first = el.querySelector(".mx-corner + th").getBoundingClientRect();
        return corner.width < el.clientWidth / 2 && first.right <= el.getBoundingClientRect().right + 1;
      }), "the first benchmark and its rank fit beside the pinned model on a phone");
      await openLibero.evaluate(el => el.scrollIntoView({inline:"center",block:"center"}));
      assert.ok(await openLibero.evaluate(el => {
        const table = el.closest("table");
        const left = table.querySelector(".mx-corner").getBoundingClientRect().right;
        const right = table.parentElement.getBoundingClientRect().right;
        const heading = table.querySelectorAll("thead tr:last-child th")[el.closest("td").cellIndex];
        return [heading,el,el.querySelector("small")].every(node => {
          const box = node.getBoundingClientRect();
          return box.left >= left - 1 && box.right <= right + 1 && node.scrollWidth <= node.clientWidth + 1;
        });
      }), "automatic scrolling reveals the complete LIBERO heading, score and rank");
      await openLibero.click();
      await main.locator(".ab-table").waitFor();
      await page.goBack();
      await openLibero.waitFor();
      await page.waitForFunction(() => {
        const cell = document.querySelector('.mx-cell[aria-label^="OpenVLA · LIBERO "]')?.getBoundingClientRect();
        const corner = document.querySelector(".mx-corner")?.getBoundingClientRect();
        return cell && corner && cell.top > 0 && cell.bottom < innerHeight && cell.left >= corner.right - 1 && cell.right <= innerWidth;
      }, null, {timeout: 5000});
      assert.ok(await region.evaluate(el => {
        const label=el.querySelector(".mx-corner");
        const start=label.getBoundingClientRect();
        el.scrollLeft=120; el.scrollTop=280;
        const after=label.getBoundingClientRect();
        return el.scrollLeft>0 && el.scrollTop>0 && Math.abs(after.left-start.left)<2 && Math.abs(after.top-start.top)<2;
      }), "model names stay visible when browsing wide matrices");
      assert.ok(await main.locator(".mx-group .ar-mark").first().evaluate(el=>el.getBoundingClientRect().width>=26));
    }
    assert.ok(await main.locator(".an-tabs").evaluate(nav => nav.scrollWidth <= nav.clientWidth + 1),
      "all Arena tabs, including Sources, remain visible on phones");
    if (path === "?tab=libero") {
      await scatter.locator("svg text").first().waitFor();
      assert.ok(await main.locator(".ab-published .ab-inlab.two > *").evaluateAll(labels =>
        labels.every(el => el.scrollWidth <= el.clientWidth + 1)), "Local scores retain their units and benchmark names");
      await memoryData.locator("summary").click();
      await openMemory.waitFor();
      assert.ok(await scatter.evaluate(el => el.parentElement.scrollWidth <= el.parentElement.clientWidth + 1),
        "memory chart and expanded publication details fit on a phone");
    }
    if (path.includes("pi05-droid")) {
      const verdicts = main.locator(".arc-verdict");
      await verdicts.first().waitFor();
      assert.ok(await verdicts.evaluateAll(nodes => nodes.every(node => {
        const rect = node.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && node.scrollWidth <= node.clientWidth + 1;
      })), "all suite verdicts fit without horizontal scrolling on phones");
      await heatmapButton.click();
      await percentMap.locator("svg text").first().waitFor();
      assert.ok(await percentMap.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll("a")].every(a => {
        const box = a.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && a.scrollWidth <= a.clientWidth + 1;
      })), "suite heatmap and evidence links fit on phones");
      const chips = main.locator(".arc-grid .ar-chip");
      await chips.first().waitFor();
      assert.ok(await chips.evaluateAll(nodes => nodes.every(chip =>
        chip.getBoundingClientRect().right <= chip.parentElement.getBoundingClientRect().right + 1 &&
        chip.scrollHeight <= chip.clientHeight + 1)), "hardware fit labels stay inside their column");
      const mark = main.locator('[data-family="pi"] .ar-publisher-logo').last();
      await mark.scrollIntoViewIfNeeded();
      assert.equal(await mark.evaluate(img => img.naturalWidth > 0 && getComputedStyle(img).backgroundColor === "rgb(36, 36, 42)"), true, "white PI artwork has a contrasting background");
    }
    if (path.includes("sources")) {
      await sourceList.waitFor();
      assert.ok(await sourceList.evaluate(table => {
        const wrap = table.parentElement;
        const cell = table.tBodies[0].rows[0].cells[0];
        const start = cell.getBoundingClientRect().left;
        wrap.scrollLeft = wrap.scrollWidth;
        return wrap.scrollLeft > 0 && Math.abs(cell.getBoundingClientRect().left - start) < 2;
      }), "source names stay visible while scrolling to retry controls");
    }
  }
  assert.deepEqual(errors,[]);
  console.log("Signed-in Model arena passed the default matrix with variant results and protocol-marked ranks, the Columns drawer with reordering and persistence, workspace lab columns with native units, scoped latest-run ranks and links, coverage filtering, separate benchmark variants, official rank and units, published ranking, per-score sources, cross-benchmark comparison, hardware and logos, local outcomes and launch dialog, review and manual refresh, read-only workspace isolation, and mobile navigation.");
} finally {
  await browser.close();
}
