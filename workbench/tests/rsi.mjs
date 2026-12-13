// RSI lines as an editor runs them, with the rsi research component installed and without it: starting a line,
// answering a promotion while the generation records are stale, unreadable or missing, pause and rollback, the gain
// and calibration plots, refused writes, generation runs shown read-only on Studies, a study that takes an RSI
// revision as input, and what stays readable once the component is removed.
// Run via PYTHONPATH=. python3 workbench/tests/rsi_fixture.py. The harness starts two installations: `on` lists
// the rsi research component in its receipt, `off` has no receipt. Both register the coin-flip study and the
// rsi-input study, whose one parameter is an RSI revision. At the end the script removes the `on` receipt, so
// RSI is off in an installation that holds generation runs.
// Each installation is a loopback gateway on its own temporary root with the study dispatcher and the RSI driver.
// The RSI profile is a temporary copy with small line defaults, so a generation of the example plug-in takes
// seconds. argv[2] is JSON with both origins and the path of the `on` receipt. Route stubs only replay or hold
// reads of the line under test; every write goes to the real gateway.
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
import { rmSync } from "node:fs";
import { chromium } from "playwright-core";
import { choose } from "./controls.mjs";
import { openAccountItem } from "./account-menu.mjs";

const { on, off, on_receipt: onReceipt } = JSON.parse(process.argv[2]);
const TITLE = "Fixture tilted lift";
// With the fixture's line defaults these settings promote a candidate in both generations, so each one waits
// for an editor (seed and credit chosen by replaying the example plug-in in process).
const SEED = "293";
const CREDIT = "forecast_miss";
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const navLink = (name) => page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name, exact: true });
  /** The RSI line section, in the given data-state when one is named (awaiting_approval, paused, completed). */
  const line = (state) => page.locator(`section.rsi-line[aria-label="RSI line"]${state ? `[data-state="${state}"]` : ""}`);
  const approval = page.getByRole("region", { name: "Pending approval" });
  const revisions = page.getByRole("region", { name: "Lineage" });
  const run = page.getByRole("region", { name: "Study run" });
  const json = async (url) => (await page.request.get(url)).json();
  /** A POST from the page itself: same origin, so the browser adds Origin and the session as an operator would. */
  const post = (url, headers, body) => page.evaluate(async ({ url, headers, body }) => {
    const sent = body === undefined ? { headers } : { headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) };
    const response = await fetch(url, { method: "POST", ...sent });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { url, headers, body });
  /** Wait until generation `g` waits for an editor's verdict on a promotion; a completed line means it never will. */
  const promotionAwaits = async (g) => {
    const heading = approval.getByRole("heading", { name: `Generation ${g} proposes a promotion` });
    // Before the first verdict any generation may be the one waiting; after it, only generation g can be.
    const shown = g === 0 ? approval.getByRole("heading", { name: /^Generation \d+ proposes a / }) : heading;
    await shown.or(line("completed")).first().waitFor({ timeout: 120000 });
    assert.equal(await heading.count(), 1, `Generation ${g} no longer promotes under seed ${SEED}. Choose settings that promote in both generations.`);
  };
  /** Open Settings → Components, wait for the RSI row to read `expected` ("Installed" or "Not installed"), then close. */
  const settingsRow = async (expected) => {
    await openAccountItem(page, "Settings");
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await button("Components", dialog).click();
    await dialog.locator(".settings-row").filter({ has: page.getByText("RSI", { exact: true }) }).getByText(expected, { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  };

  // ---- Component on ---------------------------------------------------------------------------------
  // The handbook's RSI topic links to the page. The page opens empty in the `local` workspace, the catalog lists
  // the example plug-in with the fixture's line defaults, and Settings lists RSI as installed.
  const guideHeading = page.getByRole("heading", { name: "Run RSI lines", exact: true });
  const guideLinks = page.getByRole("navigation", { name: "Open in DOZO" });
  await page.goto(on + "/workbench/?topic=rsi&lang=en#handbook");
  await guideHeading.waitFor();
  await guideLinks.getByRole("link", { name: "RSI", exact: true }).waitFor();
  await page.goto(on + "/workbench/#rsi");
  await page.getByRole("heading", { name: "RSI", exact: true }).waitFor();
  assert.equal(await navLink("RSI").getAttribute("aria-current"), "page");
  await page.getByText("No line has been started in this workspace. Start one with New line.").waitFor();
  const catalog = await json(on + "/api/rsi/catalog");
  assert.equal(catalog.workspace, "local");
  assert.deepEqual(catalog.plugins.map((p) => p.id), ["example"]);
  assert.equal(catalog.line_defaults.ledger_cases, 8);
  await settingsRow("Installed");

  // An editor starts an example line with two generations, editor approval and fixed margins.
  await button("New line").click();
  const dialog = page.getByRole("dialog", { name: "New line" });
  await dialog.getByRole("textbox", { name: "Title" }).fill(TITLE);
  // Escape on a dirty form asks first, and Escape on that prompt keeps the draft. No plug-in is preselected.
  await page.keyboard.press("Escape");
  await decideDraft(page, "Discard the settings you entered for this line?", "Escape");
  assert.equal(await dialog.getByRole("textbox", { name: "Title" }).inputValue(), TITLE);
  assert.equal(await dialog.locator('input[name="plugin"]:checked').count(), 0);
  assert.ok(await button("Start line", dialog).isDisabled());
  await dialog.getByText("Example rule table", { exact: true }).click();
  // Credit rule, proposer, gate and approval are option cards backed by native radios.
  const options = (name) => dialog.getByRole("radiogroup", { name: new RegExp("^" + name) });
  await options("Credit rule").getByText(CREDIT, { exact: true }).click();
  assert.ok(await options("Credit rule").getByRole("radio", { name: new RegExp("^" + CREDIT) }).isChecked());
  assert.ok(await options("Gate").getByRole("radio", { name: /^paired_fixed/ }).isChecked());
  assert.ok(await options("Proposer").getByRole("radio", { name: /^single_rule/ }).isChecked());
  // paired_fixed has no default margins: both are required.
  assert.equal(await dialog.getByText("Required: no default").count(), 2);
  assert.ok(await button("Start line", dialog).isDisabled());
  await dialog.getByText(/0.05 means 5 percentage points/).waitFor();
  await dialog.getByText(/all paired healthy starts/).waitFor();
  await dialog.getByRole("textbox", { name: "gain_margin" }).fill("5");
  const lineSummary = dialog.getByRole("complementary", { name: "This line" });
  await lineSummary.getByText(/For 5 percentage points, enter 0.05/).waitFor();
  await dialog.getByText(/Review the highlighted gate values/).waitFor();
  await dialog.getByRole("textbox", { name: "gain_margin" }).fill("0.05");
  await dialog.getByText("gain_margin · 0.05", {exact:true}).waitFor();
  await dialog.getByRole("textbox", { name: "healthy_loss_tolerance" }).fill("-0.01");
  await dialog.getByText("Enter a value of zero or more.").waitFor();
  assert.ok(await button("Start line", dialog).isDisabled());
  await dialog.getByRole("textbox", { name: "healthy_loss_tolerance" }).fill("3");
  await lineSummary.getByText(/For 3%, enter 0.03/).waitFor();
  await dialog.getByRole("textbox", { name: "healthy_loss_tolerance" }).fill("0.0");
  await dialog.getByRole("textbox", { name: "Generations" }).fill("0");
  assert.ok(await button("Start line", dialog).isDisabled());
  assert.ok(await options("Approval").getByRole("radio", { name: /^An editor approves/ }).isChecked());
  // The summary follows the choices.
  await dialog.getByRole("complementary", { name: "This line" }).getByText(CREDIT, { exact: true }).waitFor();
  await dialog.getByRole("textbox", { name: "Generations" }).fill("2");
  // A seed outside the safe integer range (±2^53 − 1) is refused.
  await dialog.getByRole("textbox", { name: "Seed" }).fill("9007199254740993");
  await dialog.getByText(/Enter a value from -9007199254740991 to 9007199254740991/).waitFor();
  assert.ok(await button("Start line", dialog).isDisabled());
  await dialog.getByRole("textbox", { name: "Seed" }).fill(SEED);
  await button("Start line", dialog).click();
  await page.waitForURL((url) => url.hash === "#rsi" && /^rsi-line-[0-9a-f]{32}$/.test(url.searchParams.get("line") ?? ""));
  const lineId = new URL(page.url()).searchParams.get("line");
  await line().and(page.locator(`[data-line="${lineId}"]`)).waitFor();
  await page.getByRole("heading", { name: TITLE }).waitFor();

  // Generation 0 promotes a candidate, which waits for an editor; approving it makes it current.
  await promotionAwaits(0);
  assert.equal(await line("awaiting_approval").count(), 1);
  const initial = await revisions.locator("li[data-revision]").filter({ hasText: "Initial" }).getAttribute("data-revision");
  assert.equal(await revisions.locator("li[data-current]").getAttribute("data-revision"), initial);
  // A delayed response can have the right line and pending generation but the wrong revision.
  // `endpoint` matches the line's detail reads, both the head (part=line) and the generation records.
  const endpoint = (address) => address.pathname === "/api/rsi/lines/" + lineId;
  const snapshot = await json(on + "/api/rsi/lines/" + lineId + "?part=generations");
  const { candidate, assigned } = snapshot.generations[0].decision.gate;
  // The candidate's pass count explains itself on hover, stays open once clicked, and closes on Escape.
  const passes = approval.getByRole("button", { name: /^Candidate · / });
  const passTip = page.getByRole("tooltip").filter({ hasText: `Candidate · ${candidate} of ${assigned} passed` });
  await passes.hover();
  await passTip.waitFor();
  await passes.click();
  await page.mouse.move(1, 1);
  assert.ok(await passTip.isVisible());
  await passes.press("Escape");
  await passTip.waitFor({ state: "hidden" });
  let evidence = "older";
  const releaseReads = Promise.withResolvers();
  /**
   * Answer the line's reads from the evidence state in `evidence`. "held" keeps every read pending until
   * releaseReads resolves. The head (part=line) passes through, except under "staleHead" (503). The generation
   * records (part=generations) replay `snapshot`: "older" and "newer" shift its revision n so the two parts
   * disagree, "current" keeps it, "interrupted" records an approval without its decision, "missing" drops the
   * decision and the credit, "unreadable" and "staleHead" answer 409, and "outage" answers 503.
   */
  const replayEvidence = async (route) => {
    if (evidence === "held") await releaseReads.promise;
    if (evidence === "staleHead" && new URL(route.request().url()).searchParams.get("part") === "line")
      return route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } });
    if (new URL(route.request().url()).searchParams.get("part") !== "generations") return route.continue();
    if (evidence === "outage") return route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } });
    if (evidence === "unreadable" || evidence === "staleHead") return route.fulfill({ status: 409, json: { error: "0/decision.json of this line is unreadable." } });
    if (evidence === "interrupted") return route.fulfill({ json: {
      ...snapshot, generations: [{ ...snapshot.generations[0], decision: null,
        approval: { generation: 0, actor: "editor", verdict: "approve", at: new Date().toISOString() } }],
    } });
    if (evidence === "missing") return route.fulfill({ json: {
      ...snapshot, generations: [{ ...snapshot.generations[0], decision: null }], credit: null, gains: [],
    } });
    const n = snapshot.n + (evidence === "older" ? -1 : evidence === "newer" ? 1 : 0);
    return route.fulfill({ json: { ...snapshot, n } });
  };
  /** Switch the replayed evidence to `mode` and announce a write to /api/rsi/lines, so the page reads the line again. */
  const refreshEvidence = async (mode) => {
    evidence = mode;
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("dozo:catalog-write", { detail: "/api/rsi/lines" })));
  };
  /** Assert that the approval card offers neither Approve promotion nor Decline. */
  const noVerdict = async () => {
    assert.equal(await button("Approve promotion", approval).count(), 0);
    assert.equal(await button("Decline", approval).count(), 0);
  };
  // Generation records one revision behind the head say so, keep the line and lineage shown, and offer no verdict.
  await page.route(endpoint, replayEvidence);
  await page.reload();
  const mismatch = page.getByText(/line and generation records have different revisions/);
  await mismatch.waitFor();
  await line("awaiting_approval").waitFor();
  await revisions.locator("li[data-current]").waitFor();
  await noVerdict();
  // An editor may decline if the decision file is missing or unreadable. The line still pins the verdict.
  await refreshEvidence("interrupted");
  await button("Keep current revision and pause", approval).waitFor();
  await noVerdict();
  await refreshEvidence("missing");
  await approval.getByText(/decision for this generation is unavailable/).waitFor();
  const decline = button("Decline", approval);
  await decline.waitFor();
  await approval.getByText(/next generation still requires the original decision file/).waitFor();
  assert.equal(await button("Approve promotion", approval).count(), 0);
  // Decline sends the line revision it was shown and the catalog revision; a conflict reply is shown as is.
  const declineURL = on + "/api/rsi/lines/" + lineId + "/decline";
  await page.route(declineURL, route => route.fulfill({ status: 409, json: { error: "Another editor already answered this approval." } }));
  const [request] = await Promise.all([page.waitForRequest(declineURL), decline.click()]);
  assert.deepEqual(request.postDataJSON(), { base_revision: snapshot.n });
  assert.equal(request.headers()["x-dozo-rsi-config"], catalog.revision);
  await page.getByText("Another editor already answered this approval.").waitFor();
  await page.unroute(declineURL);
  // On a phone an unreadable decision file still allows Decline and the card fits. When the head read fails too,
  // the last verified reading stays without a verdict; current records bring Approve back.
  evidence = "unreadable";
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await approval.getByText(/decision.json of this line is unreadable/).waitFor();
  await decline.waitFor();
  assert.ok(await approval.evaluate(card => card.scrollWidth <= card.clientWidth + 1));
  assert.equal(await button("Approve promotion", approval).count(), 0);
  await refreshEvidence("staleHead");
  await page.getByText(/Showing the last verified reading of this line/).waitFor();
  await noVerdict();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await refreshEvidence("current");
  await button("Approve promotion", approval).waitFor();
  // Both requests are still pending. Historical evidence stays mounted but cannot authorize a verdict.
  // Resolves when the page requests `part` ("line" or "generations") of the line.
  const pendingRead = part => page.waitForRequest(request => {
    const url = new URL(request.url());
    return endpoint(url) && url.searchParams.get("part") === part;
  });
  try {
    await Promise.all([pendingRead("line"), pendingRead("generations"), refreshEvidence("held")]);
    await button("Approve promotion", approval).waitFor({ state: "detached" });
    await noVerdict();
    assert.ok(await line().locator("svg.rsi-evolution").isVisible());
  } finally {
    evidence = "outage";
    releaseReads.resolve();
  }
  // After an outage of the generation records, and with records newer than the head, the verified evidence
  // stays mounted without a verdict. Unstubbed reads let the editor approve, and generation 1 then waits.
  await page.getByText(/Showing the last verified generation records/).waitFor();
  await promotionAwaits(0);
  await noVerdict();
  await refreshEvidence("newer");
  await mismatch.waitFor();
  assert.ok(await line().locator("svg.rsi-evolution").isVisible());
  assert.ok(await line().locator('tr[data-generation="0"]').isVisible());
  await noVerdict();
  await page.unroute(endpoint, replayEvidence);
  await refreshEvidence("current");
  await button("Approve promotion", approval).click();
  await promotionAwaits(1);
  const approved = await revisions.locator("li[data-current]").getAttribute("data-revision");
  assert.notEqual(approved, initial);
  await revisions.locator(`li[data-revision="${approved}"]`).getByText("Approved", { exact: true }).waitFor();
  // The evolution tree and the Generations table select together; the promoted node names its generation.
  const generations = page.getByRole("table", { name: "Generations" });
  assert.equal(await generations.locator("tbody tr").count(), 2);
  const tree = page.locator("svg.rsi-evolution");
  const promoted = tree.locator('.node[data-kind="promoted"]');
  await promoted.hover();
  await page.locator(".rsi-tree-side").getByText("g0 · promoted").waitFor();
  await promoted.click();
  assert.equal(await promoted.getAttribute("aria-pressed"), "true");
  await generations.locator('tr[data-generation="0"][data-selected]').waitFor();
  await tree.locator('.node[data-kind="pending"]').waitFor();
  await generations.locator('tr[data-generation="0"]').getByText("Approved", { exact: true }).waitFor();
  await generations.locator('tr[data-generation="1"]').getByText("Awaiting approval", { exact: true }).waitFor();

  // Pause the line, then roll back to the initial revision: a new revision restores it and the history keeps both.
  await button("Pause").click();
  await line("paused").waitFor();
  await approval.getByText("The line is paused. Resume it to answer this approval.").waitFor();
  await button("Cancel line").click();
  const cancelLine = page.getByRole("alertdialog", { name: "Cancel this line?" });
  await button("Keep line", cancelLine).click();
  await line("paused").waitFor();
  const rollback = button("Roll back to this revision", revisions.locator(`li[data-revision="${initial}"]`));
  const decision = page.getByRole("alertdialog", { name: /^Roll back to revision/ });
  await rollback.click();
  await button("Cancel", decision).click();
  assert.equal(await revisions.locator("li[data-current]").getAttribute("data-revision"), approved);
  await rollback.click();
  await button("Roll back", decision).click();
  await revisions.locator("li[data-current]").getByText("Rolled back", { exact: true }).waitFor();
  const restored = await revisions.locator("li[data-current]").getAttribute("data-revision");
  assert.ok(![initial, approved].includes(restored));
  await revisions.locator("li[data-current]").getByText(initial.slice(-8)).waitFor();
  await approval.waitFor({ state: "detached" });
  await tree.getByRole("button", { name: /^Manual rollback/ }).waitFor();
  assert.equal(await promoted.count(), 1);
  assert.equal(await tree.locator('.node[data-kind="considered"][tabindex="-1"]').count(), 0);
  await page.getByText("History", { exact: true }).click();
  const latest = page.locator(".rsi-history li").first();
  assert.match(await latest.innerText(), /rollback[\s\S]*Paused[\s\S]*operator/);
  const detail = await json(on + "/api/rsi/lines/" + lineId);
  assert.equal(detail.line.current, restored);
  assert.equal(detail.line.state, "paused");
  assert.equal(detail.line.pending, null);
  assert.equal(detail.revisions.find((r) => r.id === restored).restored, initial);
  assert.deepEqual(detail.line.history.slice(-2).map((h) => h.action), ["pause", "rollback"]);
  const [run0, run1] = detail.generations.map((g) => g.run);

  // Replay boundary values only in the browser. No fixture measurements are written to the line.
  const sample = structuredClone(detail);
  sample.gains[0].measured_gain = 0;
  sample.gains[1].measured_gain = -0.25;
  Object.assign(sample.generations[0].decision.proposal, { predicted_gain: 0, interval: [-0.1, 0.1] });
  Object.assign(sample.generations[1].decision.proposal, { predicted_gain: null, interval: null });
  sample.calibration.generations = [
    { generation: 0, cases: 8, predicted: 0, observed: 1 },
    { generation: 1, cases: 8, predicted: null, observed: 0 },
  ];
  // The page reads the line's head and its generations as two parts of the same record.
  await page.route(endpoint, (route) => {
    const { line, revisions, active_run, pending, ...rows } = sample;
    const part = new URL(route.request().url()).searchParams.get("part");
    return route.fulfill({ json: part === "line" ? { line, revisions, active_run, pending }
      : part === "generations" ? { line_id: lineId, n: line.n, ...rows } : sample });
  });
  await page.reload();
  const gain = page.getByRole("img", { name: /^Measured paired gain and forecast/ });
  const calibration = page.getByRole("img", { name: /^Predicted and observed deployment success/ });
  for (const plot of [gain, calibration]) {
    await plot.locator("svg text").filter({ hasText: /^g0$/ }).first().waitFor();
    assert.ok(await plot.getAttribute("_echarts_instance_"));
    assert.doesNotMatch(await plot.innerHTML(), /NaN|Infinity/);
  }
  assert.ok(await gain.locator("svg path").evaluateAll(paths => paths.some(path => {
    const box = path.getBoundingClientRect();
    return box.width >= 20 && box.width <= 25 && box.height >= 1.5 && box.height <= 2.1;
  })), "measured zero has a baseline marker");
  const gainReadings = await page.getByRole("list", { name: "Gain readings" }).locator("li").allTextContents();
  assert.match(gainReadings[0], /Measured +0\nForecast +0\n95% interval +−0.1 to \+0.1/);
  assert.match(gainReadings[1], /Measured +−0.25\nForecast +—\n95% interval +—/);
  const calibrationReadings = page.getByRole("list", { name: "Calibration readings" }).locator("li");
  assert.match(await calibrationReadings.last().textContent(), /Predicted +—\nObserved +0/);
  const bounds = await gain.boundingBox();
  await gain.hover({ position: { x: bounds.width * 0.32, y: bounds.height * 0.4 } });
  await gain.locator("svg text").filter({ hasText: /95% interval/ }).first().waitFor();
  await page.unroute(endpoint);

  // A reload reopens the line from its address.
  await page.reload();
  await line("paused").and(page.locator(`[data-line="${lineId}"]`)).waitFor();
  assert.equal(await revisions.locator("li[data-current]").getAttribute("data-revision"), restored);

  // A write without the action header is refused, and one without the catalog revision must reload first.
  const resume = `/api/rsi/lines/${lineId}/resume`;
  const stale = { base_revision: detail.line.n - 1 };
  assert.equal((await post(resume, { "X-Dozo-RSI-Config": catalog.revision }, stale)).status, 403);
  assert.equal((await post(resume, { "X-Workcell-Action": "rsi" }, stale)).status, 428);
  assert.equal((await post(resume, { "X-Workcell-Action": "rsi", "X-Dozo-RSI-Config": "0".repeat(64) }, stale)).status, 409);
  assert.equal((await post("/api/rsi/lines", { "X-Dozo-RSI-Config": catalog.revision }, {})).status, 403);
  assert.equal((await post("/api/rsi/lines", { "X-Workcell-Action": "rsi" }, {})).status, 428);
  assert.equal((await json(on + "/api/rsi/lines/" + lineId)).line.n, detail.line.n);
  assert.equal((await json(on + "/api/rsi/lines")).lines.length, 1);

  // The list shows the line, its state and its newest decision.
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "RSI", exact: true }).click();
  const row = page.getByRole("table", { name: "RSI lines" }).locator(`tr[data-line="${lineId}"]`);
  await row.getByRole("link", { name: TITLE }).waitFor();
  assert.equal(await row.getAttribute("data-state"), "paused");
  await row.getByText("Promote · g1").waitFor();

  // Studies shows a generation run read-only, with the line that started it.
  await row.getByRole("link", { name: TITLE }).click();
  await line("paused").waitFor();
  await page.getByRole("table", { name: "Generations" }).locator('tr[data-generation="0"]').getByRole("link", { name: run0.slice(-8) }).click();
  await page.locator(`[aria-label="Study run"][data-run="${run0}"][data-state="completed"]`).waitFor();
  assert.equal(new URL(page.url()).hash, "#studies");
  assert.equal(await navLink("Studies").getAttribute("aria-current"), "page");
  await page.getByRole("heading", { name: "RSI generation" }).waitFor();
  await page.getByText("Started by RSI lines.").waitFor();
  assert.equal(await page.getByRole("list", { name: "Study phases" }).count(), 0);
  assert.equal(await button("Run phase").count(), 0);
  assert.equal(await page.getByRole("button", { name: /^Run Generation/ }).count(), 0);
  await run.getByText(/the gate promoted the candidate/i).first().waitFor();
  const owner = run.getByRole("link", { name: TITLE });
  await owner.waitFor();  // the title comes from the line list
  assert.match(await run.locator(".study-run-head").innerText(), new RegExp("Run by RSI line " + TITLE));
  assert.equal(new URL(await owner.getAttribute("href"), on).search, "?line=" + lineId);
  assert.equal(await button("Cancel run", run).count(), 0);
  assert.equal(await button("Edit", run.getByRole("region", { name: "Notes" })).count(), 0);
  const runs = page.getByRole("table", { name: "Study runs" });
  assert.equal(await runs.locator("tbody tr").count(), 2);
  for (const id of [run0, run1]) await runs.locator(`tr[data-run="${id}"] .chip`, { hasText: /^RSI$/ }).waitFor();
  // Compared side by side, a generation run cannot be run again from Studies.
  for (const id of [run0, run1]) await runs.locator(`tr[data-run="${id}"]`).getByRole("checkbox").check();
  await button("Compare 2").click();
  const compare = page.getByRole("region", { name: "Run comparison" });
  await compare.getByRole("table", { name: "Compared runs" }).waitFor();
  assert.equal(await compare.getByRole("table", { name: "Across the runs" }).count(), 0);
  assert.equal(await compare.getByRole("button", { name: "Run again" }).count(), 0);
  assert.equal(await compare.getByRole("link", { name: "Files" }).count(), 2);
  await button("Close", compare).click();
  await page.locator(`[aria-label="Study run"][data-run="${run0}"]`).waitFor();
  // Studies refuses to launch the managed study and to cancel or annotate its runs.
  const studies = await json(on + "/api/studies/catalog");
  const studyHeaders = { "X-Workcell-Action": "study", "X-Dozo-Study-Config": studies.revision };
  assert.deepEqual(studies.studies.map((s) => s.id).sort(), ["coin-flip", "rsi-generation", "rsi-input"]);
  let refused = await post(`/api/studies/runs/${run0}/notes`, studyHeaders, { note: "x", tags: [] });
  assert.deepEqual([refused.status, refused.body.error], [400, "This run is managed by RSI."]);
  refused = await post(`/api/studies/runs/${run0}/cancel`, studyHeaders);
  assert.deepEqual([refused.status, refused.body.error], [400, "Cancel the RSI line instead."]);
  refused = await post("/api/studies/runs", studyHeaders, { study_id: "rsi-generation", phase: "generation", params: {} });
  assert.deepEqual([refused.status, refused.body.error], [400, "This study is started by RSI."]);
  // The owner link reopens the line.
  await owner.click();
  await line("paused").and(page.locator(`[data-line="${lineId}"]`)).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("line"), lineId);

  // A study with an RSI revision parameter takes the line's current revision, on the Simulation Computer, one run
  // at a time. The run pins the revision's line and SHA-256, and its input links back to the line.
  await page.goto(on + "/workbench/?study=rsi-input#studies");
  await page.getByRole("heading", { name: "RSI revision input" }).waitFor();
  await button("Run phase", page.locator('.study-pipeline [data-phase="read"]')).click();
  const form = page.getByRole("form", { name: "Run Read" });
  assert.ok(await button("Sweep", form.getByRole("group", { name: "Run mode" })).isDisabled());
  await form.getByText("A sweep cannot take an RSI revision. Launch each run on its own.").waitFor();
  await form.getByText("RSI inputs run on the Simulation Computer.").waitFor();
  assert.equal(await form.getByRole("radiogroup", { name: "Run on" }).count(), 0);
  const picker = form.getByRole("combobox", { name: "revision" });
  // The picker waits for the workspace's lines.
  for (const until = Date.now() + 20000; !(await picker.isEnabled()); await page.waitForTimeout(100))
    assert.ok(Date.now() < until, "The revision picker stayed disabled.");
  assert.ok(await button("Start run", form).isDisabled());
  await choose(picker, restored);
  assert.match(await picker.innerText(), new RegExp(`${TITLE} · rollback g2 · ${restored.slice(8, 20)} \\(current\\)`));
  await button("Start run", form).click();
  await page.locator('[aria-label="Study run"][data-state="completed"]').waitFor({ timeout: 60000 });
  const reader = await run.getAttribute("data-run");
  assert.notEqual(reader, run0);
  await run.getByText(/The pinned revision holds \d+ rules\./).first().waitFor();
  const inputs = run.locator("section", { has: page.getByRole("heading", { name: "RSI inputs" }) });
  await inputs.locator("dt", { hasText: /^revision$/ }).waitFor();
  const input = inputs.getByRole("link", { name: restored });
  assert.equal(new URL(await input.getAttribute("href"), on).search, "?line=" + lineId);
  await inputs.getByText(TITLE, { exact: false }).waitFor();
  const record = await json(on + "/api/studies/runs/" + reader);
  assert.equal(record.rsi_inputs.revision.revision, restored);
  assert.equal(record.rsi_inputs.revision.line, lineId);
  assert.equal(record.rsi_inputs.revision.sha256, detail.revisions.find((r) => r.id === restored).sha256);
  assert.equal(record.placement, "local");
  // An ordinary run can be annotated, unlike the generation run above.
  await button("Edit", run.getByRole("region", { name: "Notes" })).waitFor();
  refused = await post("/api/studies/sweeps", studyHeaders, { study_id: "rsi-input", phase: "read", params: {}, vary: { revision: [restored, initial] } });
  assert.deepEqual([refused.status, refused.body.error], [400, "A sweep cannot take an RSI revision. Launch each run on its own."]);
  await input.click();
  await line("paused").and(page.locator(`[data-line="${lineId}"]`)).waitFor();

  // A live generation run offers no Cancel run either. Generations end within seconds here, so each run's
  // reading is replayed as running; under the same reading the ordinary run offers Cancel run.
  /** Open run `id` on Studies with its reading replayed as running, and check whether Cancel run is offered. */
  const live = async (id, cancellable) => {
    const reading = await json(on + "/api/studies/runs/" + id);
    const address = `**/api/studies/runs/${id}`;
    await page.route(address, (route) => route.fulfill({ json: { ...reading, state: "running", reason: null, finished_at: null } }));
    await page.goto(on + `/workbench/?run=${id}#studies`);
    await page.locator(`[aria-label="Study run"][data-run="${id}"][data-state="running"]`).waitFor();
    if (cancellable) await button("Cancel run", run).waitFor();
    else assert.equal(await button("Cancel run", run).count(), 0);
    await page.unroute(address);
  };
  await live(reader, true);
  await live(run1, false);
  await run.getByText("Run by RSI line").waitFor();

  // ---- Component off --------------------------------------------------------------------------------
  await page.goto(off + "/workbench/#studies");
  await page.getByRole("heading", { name: "Studies", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Two-arm coin flip" }).waitFor();
  assert.equal(await navLink("Studies").count(), 1);
  assert.equal(await navLink("RSI").count(), 0);
  // Only the coin flip is listed: neither the managed study nor the one that takes a revision.
  assert.deepEqual((await json(off + "/api/studies/catalog")).studies.map((s) => s.id), ["coin-flip"]);
  assert.equal(await page.getByRole("combobox", { name: "Study" }).count(), 0);
  // A link to the managed study says it is unavailable, and the RSI pages answer with the 404 page.
  await page.goto(off + "/workbench/?study=rsi-generation#studies");
  await page.getByRole("heading", { name: "Study unavailable" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("study"), "rsi-generation");
  assert.equal(await page.getByRole("heading", { name: "Two-arm coin flip" }).count(), 0);
  assert.equal(await button("Run phase").count(), 0);
  assert.equal(await page.getByRole("heading", { name: "RSI generation" }).count(), 0);
  assert.equal(await page.getByText("Started by RSI lines.").count(), 0);
  for (const address of ["/workbench/#rsi", `/workbench/?line=${lineId}#rsi`]) {
    await page.goto(off + address);
    await page.getByRole("heading", { name: "This page isn’t on the table" }).waitFor();
    await page.getByText("Error 404").waitFor();
    assert.equal(await navLink("RSI").count(), 0);
  }
  // The RSI API answers 404 to reads and writes, and Settings lists RSI as not installed.
  for (const path of ["/api/rsi/catalog", "/api/rsi/lines", "/api/rsi/lines/" + lineId])
    assert.equal((await page.request.get(off + path)).status(), 404);
  assert.equal((await post("/api/rsi/lines", { "X-Workcell-Action": "rsi", "X-Dozo-RSI-Config": catalog.revision }, {})).status, 404);
  await settingsRow("Not installed");
  // The guide still documents RSI, and it links to no page this installation lacks.
  await page.goto(off + "/workbench/?topic=rsi&lang=en#handbook");
  await guideHeading.waitFor();
  assert.equal(await guideLinks.count(), 0);

  // Switched off after the line ran, the `on` installation still opens a generation run linked from elsewhere.
  rmSync(onReceipt);
  assert.equal((await page.request.get(on + "/api/rsi/catalog")).status(), 404);
  assert.ok(!(await json(on + "/api/studies/catalog")).studies.some((s) => s.id === "rsi-generation"));
  await page.goto(on + `/workbench/?run=${run0}#studies`);
  await page.locator(`[aria-label="Study run"][data-run="${run0}"][data-state="completed"]`).waitFor();
  await page.getByText("This run belongs to the study rsi-generation, which this installation does not list. It stays readable here.").waitFor();
  assert.equal(await page.getByRole("heading", { name: "Two-arm coin flip" }).count(), 0);
  assert.equal(await button("Run phase").count(), 0);
  await run.getByText(/the gate promoted the candidate/i).first().waitFor();
  assert.equal(await button("Cancel run", run).count(), 0);
  assert.equal(await button("Edit", run.getByRole("region", { name: "Notes" })).count(), 0);
  assert.equal(new URL(page.url()).searchParams.get("run"), run0);
  await page.reload();
  await page.locator(`[aria-label="Study run"][data-run="${run0}"]`).waitFor();

  assert.deepEqual(errors, []);
  console.log("RSI on: navigation, a two-generation line with an approved promotion, pause and rollback, reload, refused writes, "
    + "read-only generation runs on Studies and a revision input. RSI off: no navigation, pages, routes, managed study "
    + "or guide link to the page, and a generation run made while on stays readable on Studies.");
} finally {
  await browser.close();
}
