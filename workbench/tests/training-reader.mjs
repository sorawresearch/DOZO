import { choose, selectedValue } from "./controls.mjs";
import assert from "node:assert/strict";

// Run only against vla-monitor's isolated fixture. Each run has a different
// measured time axis; the fixture includes missing samples and an actual zero.
export async function checkTrainingReader(
  page,
  { origin, parent, comparison, sim, held },
) {
  const address = new URL("/workbench/#training", origin);
  const urlHas = (key, value) =>
    page.waitForURL(
      (url) => url.hash === "#training" && url.searchParams.get(key) === value,
    );
  await page.goto(address.href);
  await page.getByRole("link", { name: "About training", exact: true }).focus();
  await page.keyboard.press("Enter");
  await urlHas("view", "about");
  await page.goBack();
  await page
    .getByRole("combobox", { name: "Primary run", exact: true })
    .waitFor();
  const primary = page.getByRole("combobox", {
    name: "Primary run",
    exact: true,
  });
  const compare = page.getByRole("combobox", {
    name: "Compare run",
    exact: true,
  });
  // Switch away from the automatically selected pair to exercise a real route change.
  await choose(primary, comparison);
  await choose(primary, parent);
  await choose(compare, "");
  await choose(compare, comparison);
  await urlHas("compare", comparison);
  assert.equal(await selectedValue(primary), parent);
  const benchmarks = page.getByRole("region", { name: "Robot benchmarks" });
  const suite = (label) =>
    benchmarks
      .getByRole("tablist", { name: "Benchmark suite" })
      .getByRole("tab", { name: label, exact: true });
  await suite(sim.label).click();
  assert.equal(await suite(sim.label).getAttribute("aria-selected"), "true");
  await benchmarks
    .getByText(/0 \/ 1 scored episodes succeeded/)
    .first()
    .waitFor();
  await suite(held.label).click();
  await benchmarks
    .getByText(/9 held-out frames/)
    .first()
    .waitFor();
  assert.equal(
    await benchmarks.getByText(/scored episodes succeeded/).count(),
    0,
  );
  // Metrics is a section of the Training page. Its explorer follows the same Primary and Compare runs.
  const compareUrl = origin + "/api/training/vla/runs/" + comparison;
  // A card shows each measurement's latest recorded value: train loss was last logged at step 4 of 20.
  const comparisonLoss = page.getByRole("region", { name: "Compare run" })
    .getByText("Train loss · step 4", { exact: true });
  await comparisonLoss.waitFor();
  assert.equal(await page.getByRole("region", { name: "Compare run" }).getByText("5.5", { exact: true }).count(), 1);
  await page.getByRole("region", { name: "Metrics explorer" }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Metrics", exact: true }).count(), 0);
  // An old Metrics link opens the Training page with the same pair.
  await page.goto(origin + "/workbench/?view=metrics&job=" + parent + "&compare=" + comparison + "#training");
  await page.getByRole("heading", { level: 1, name: "Training" }).waitFor();
  await page.getByRole("region", { name: "Metrics explorer" }).waitFor();
  assert.equal(await selectedValue(primary), parent);
  assert.equal(await selectedValue(compare), comparison);
  await comparisonLoss.waitFor();
  const search = page
    .getByRole("searchbox", { name: "Filter metrics" })
    .or(page.getByRole("textbox", { name: "Filter metrics" }));
  // Step/Time, Linear/Log and smoothing sit above the charts and apply to all of them.
  const axis = (name) =>
    page.getByRole("group", { name: "Horizontal axis" }).getByRole("button", { name, exact: true });
  const scale = (name) =>
    page.getByRole("group", { name: "Vertical scale" }).getByRole("button", { name, exact: true });
  await search.fill("Training loss");
  const expand = page.getByRole("button", {
    name: "Open Training loss chart",
    exact: true,
  });
  await expand.focus();
  await page.keyboard.press("Enter");
  await urlHas("chart", "train_loss");
  // The expanded chart opens inline above the chart grid.
  const detail = page.getByRole("region", {
    name: "Training loss",
    exact: true,
  });
  await detail.getByRole("img").waitFor();
  // The primary chart stays mounted while the independent comparison read is pending.
  await choose(compare, "");
  const primaryChart = await detail.getByRole("img").elementHandle();
  let releaseComparison;
  const heldComparison = new Promise(done => { releaseComparison = done; });
  await page.route(compareUrl, async route => { await heldComparison; return route.fallback(); });
  const pendingComparison = page.waitForRequest(compareUrl);
  await choose(compare, comparison);
  await pendingComparison;
  assert.ok(await primaryChart.evaluate(node => node.isConnected));
  releaseComparison();
  await page.unroute(compareUrl);
  const stats = detail
    .getByRole("row")
    .filter({ has: page.getByRole("rowheader", { name: /^Compare ·/ }) });
  await stats.waitFor();
  assert.deepEqual(await stats.getByRole("cell").allTextContents(), [
    "2",
    "5.5",
    "5.5",
    "7.5",
  ]);
  const other = detail.getByRole("button", { name: /^Compare ·/ });
  await other.click();
  assert.equal(await other.getAttribute("aria-pressed"), "false");
  await other.click();
  assert.equal(await other.getAttribute("aria-pressed"), "true");
  await axis("Time").click();
  const elapsed = detail.getByRole("img", { name: /elapsed/ });
  await elapsed.locator("svg").waitFor();
  const color = await elapsed.evaluate(el => getComputedStyle(el).getPropertyValue("--series-2").trim());
  const isolated = elapsed.locator('svg path[fill="' + color + '"]');
  await isolated.nth(1).waitFor();
  assert.equal(await isolated.count(), 2, "sparse loss samples must remain visible across gaps");
  await isolated.nth(1).hover();
  await other.filter({ hasText: "5.5 · —" }).waitFor();
  await scale("Log").click();
  const smoothing = page.getByRole("slider", { name: "Smoothing" });
  await smoothing.focus();
  await page.keyboard.press("ArrowRight");
  assert.ok(Number(await smoothing.inputValue()) > 0);
  // The table describes recorded values even when the graph is smoothed.
  assert.deepEqual(await stats.getByRole("cell").allTextContents(), [
    "2",
    "5.5",
    "5.5",
    "7.5",
  ]);
  await scale("Linear").click();
  await smoothing.focus();
  await page.keyboard.press("Home");
  await axis("Step").click();
  const share = page.url();
  await page.reload();
  await detail.getByRole("img").waitFor();
  await page.keyboard.press("Escape");
  await urlHas("chart", null);
  assert.equal(await detail.count(), 0);
  assert.equal(await selectedValue(primary), parent);
  assert.equal(await selectedValue(compare), comparison);
  await page.goto(share);
  await detail.getByRole("img").waitFor();
  await detail.getByRole("button", { name: "Close Training loss" }).click();
  await urlHas("chart", null);
  await search.fill("this-metric-does-not-exist");
  assert.equal(await expand.count(), 0);
  await search.fill("");
  await page.getByRole("button", { name: "Resources", exact: true }).click();
  await urlHas("group", "Resources");
  assert.equal(await expand.count(), 0);
  const memory = page.getByRole("button", {
    name: "Open Peak GPU memory chart",
  });
  await memory.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await memory.click();
  await page.getByRole("region", { name: "Peak GPU memory" }).waitFor();
  assert.equal(
    await page
      .locator("html")
      .evaluate((el) => el.scrollWidth - el.clientWidth),
    0,
  );
  await page.keyboard.press("Escape");
  // On a phone the bottom bar's Training opens the overview; the other views are in the All pages menu.
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Training", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Training" }).waitFor();
  const overview = new URL(page.url()).searchParams;
  assert.equal(overview.get("job"), parent);
  assert.equal(overview.get("compare"), comparison);
  assert.ok(!overview.has("group") && !overview.has("chart"));
  await page.setViewportSize({ width: 320, height: 740 });
  await page.getByRole("button", {name: "Manage training runs", exact: true}).waitFor();
  await suite(sim.label).waitFor();
  assert.ok(await benchmarks.locator(".tc-path, .tc-caption, .to-suite-head .seg").evaluateAll(nodes =>
    nodes.length && nodes.every(el => el.scrollWidth <= el.clientWidth + 1)),
    "Suite names, metrics and selectors fit the phone view");
  assert.equal(
    await page
      .locator("html")
      .evaluate((el) => el.scrollWidth - el.clientWidth),
    0,
  );
  await page.setViewportSize({ width: 1440, height: 900 });
}
