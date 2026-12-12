// Run via PYTHONPATH=. python3 workbench/tests/start_fixture.py. The gateway has no Onboard Computer.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const { origin } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ channel: "chrome" });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const saved = JSON.stringify([{ i: "scene", x: 0, y: 0, w: 12, h: 13 }]);
  await context.addInitScript((layout) => {
    if (location.protocol === "about:") return;
    if (!sessionStorage.getItem("seeded")) {
      localStorage.setItem("dozo.layout.4", layout);
      sessionStorage.setItem("seeded", "1");
    }
  }, saved);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const workcellRequests = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (["/api/monitor", "/api/telemetry", "/api/calibration", "/api/workcell-controls", "/api/tasks"].includes(path))
      workcellRequests.push(path);
  });

  // The workbench opens on Home. Monitoring keeps its own entry.
  await page.goto(origin + "/workbench/");
  await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
  await page.goto(origin + "/workbench/#spatial");
  const nav = page.getByRole("navigation", { name: "Workspace" });
  await nav.getByRole("group", { name: "Monitoring" }).getByRole("link", { name: "Monitoring", exact: true }).waitFor();
  await nav.getByRole("group", { name: "Monitoring" }).getByRole("link", { name: "Hardware", exact: true }).waitFor();
  assert.equal(await nav.getByRole("group", { name: "Workcell" }).count(), 0);
  assert.equal(await nav.getByRole("link", { name: "Spatial", exact: true }).count(), 0);
  assert.equal(await nav.getByRole("link", { name: "Depth camera", exact: true }).count(), 0);
  await page.getByRole("heading", { name: "Monitoring", exact: true }).waitFor();
  for (const name of ["utilization", "CPU load", "GPU load", "Memory utilization", "GPU memory", "Network throughput", "Disk throughput"])
    await page.getByRole("region", { name: "Simulation Computer " + name, exact: true }).waitFor();
  assert.equal(await page.getByText("Spatial view is closed").count(), 0);
  assert.equal(await page.getByText("Spatial view", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Camera feed", { exact: true }).count(), 0);
  // The workcell layout is neither shown nor rewritten.
  assert.equal(await page.evaluate(() => localStorage.getItem("dozo.layout.4")), saved);

  const card = page.getByRole("button", { name: "Device connections" });
  assert.equal(await card.getByText("Camera & arms").count(), 0);
  assert.equal(await card.getByText("Onboard Computer").count(), 0);
  await card.click();
  const devices = page.getByRole("region", { name: "Devices" });
  await devices.getByText("Simulation Computer").waitFor();
  for (const gone of ["Onboard Computer", "Arm channel A", "Arm channel B", "Depth camera"])
    assert.equal(await devices.getByText(gone).count(), 0);
  assert.equal(await devices.getByRole("button", { name: "Device participation" }).count(), 0);
  assert.equal(await devices.getByRole("button", { name: "External sensors" }).count(), 0);
  await page.keyboard.press("Escape");

  // A bookmark to the depth camera opens Monitoring.
  await page.goto(origin + "/workbench/#depth");
  await nav.locator('a[aria-current="page"]', { hasText: "Monitoring" }).waitFor();
  await page.waitForTimeout(1500);
  assert.deepEqual(workcellRequests, []);
  assert.deepEqual(errors, []);
  console.log("Monitoring without an Onboard Computer passed.");

  // An open or solo installation needs no GPU, assistant provider or second account.
  const now = Date.now() / 1000;
  const gpu0 = { index: 0, util: 12, memory_used: 2 ** 30, memory_total: 24 * 2 ** 30, temperature: 40, power: 30, power_limit: 350 };
  const computeState = ({ gpus }) => ({
    machines: [{ id: "simulation", name: "Simulation Computer", kind: "server", builtin: true, status: "online",
      hardware: {}, sample: { time: now, cpu_percent: 5, memory_used: 2 ** 30, memory_total: 2 ** 34, load1: 0.1,
        disks: [], gpus, processes: [] },
      rules: { accepts: [], workspaces: "all", max_jobs: 1, keep_free_gb: 4, availability: "always", note: "" },
      paused: false, revision: null, created_by: null, created_at: null, last_seen: now }],
    jobs: [], can_manage: false, now, hold: { on: false, by: null, at: null }, ca_fingerprint: null,
    clock: { weekday: 1, hour: 12, minute: 0 },
    config: { heartbeat_s: 10, offline_after_s: 60, join_code_ttl_s: 600, kinds: [], accepts: [], scheduled: [],
      night_window: { start_hour: 20, end_hour: 8, weekends: true }, revision: "r", placed: [], history_minutes: 60,
      job_silence_s: 600, max_upload_bytes: 1, max_machines: 8, usage_retention_days: 30 },
  });
  const noGpu = computeState({ gpus: [] }), withGpu = computeState({ gpus: [gpu0] });
  let studyJobsUnavailable = false;
  await page.route("**/api/compute/state?part=jobs", r => r.fulfill({ json: { jobs: [], study_jobs_unavailable: studyJobsUnavailable } }));
  let assistantReads = 0, directoryReads = 0;
  await page.route("**/api/ra/settings", r => {
    assistantReads++;
    return r.fulfill({ status: 500, json: { error: "down" } });
  });
  await page.route("**/api/admin/directory", r => {
    directoryReads++;
    return r.fulfill({ json: { accounts: [], workspaces: [], teams: [] } });
  });
  await page.route("**/api/compute/state?part=machines", r => r.fulfill({ json: noGpu }));
  const banner = page.getByRole("status").filter({ hasText: "setup step" });
  await page.goto(origin + "/workbench/");
  await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
  assert.equal(await banner.count(), 0);
  const loaded = await page.evaluate(() => performance.getEntriesByType("resource").map(r => new URL(r.name).pathname));
  assert.deepEqual(loaded.filter(path => /\/assets\/(?:TrainingMetrics|TrainingWorkspace|RunHistory|RunHistoryPage|LossPlot|SignalPlot|ResearchPlot|plotEngine)-/.test(path)),
    [], "Home uses labels and summaries without loading chart and history panels");
  const starts = page.getByRole("region", { name: "Start from", exact: true });
  assert.match(await starts.getByRole("link", { name: "Set up a demonstration" }).getAttribute("href"),
    /sceneMode=demonstrate#simulation$/);
  const running = page.getByRole("region", { name: "Running work", exact: true });
  await running.getByText("No jobs running or queued.").waitFor();
  assert.match(await running.getByRole("link", { name: "Set up a demonstration" }).getAttribute("href"),
    /\?studio=scene&sceneMode=demonstrate#simulation$/);
  assert.ok((await running.boundingBox()).height <= 125, "An empty queue fits one Home row");
  assert.equal(assistantReads, 0, "Home does not read optional assistant settings for its banner");
  studyJobsUnavailable = true;
  await running.getByText("Study jobs unavailable.").waitFor();
  assert.equal(await running.getByText("No jobs running or queued.").count(), 0);
  studyJobsUnavailable = false;
  await running.getByText("No jobs running or queued.").waitFor();

  const admin = { required: true, user: "admin", admin: true, workspace: "solo", expires: now + 3600,
    workspaces: [{ id: "solo", name: "Solo", role: "editor" }], mfa_enabled: false };
  await page.route("**/api/auth/session", r => r.fulfill({ json: admin }));
  await page.goto("about:blank");
  await page.goto(origin + "/workbench/#spatial");
  await banner.getByText("1 setup step left").waitFor();
  assert.equal(directoryReads, 0, "Monitoring does not read the member directory for its banner");
  assert.equal(assistantReads, 0);
  await banner.getByRole("link", { name: "Open Getting started" }).click();
  const list = page.getByRole("list", { name: "Setup checklist" });
  const item = (text) => list.getByRole("listitem").filter({ hasText: text });
  await item("Turn on two-step verification").getByText("To do", { exact: true }).waitFor();
  await item("reports its GPUs (optional)").getByText("To do", { exact: true }).waitFor();
  await item("research assistant provider (optional)").getByText("Unavailable", { exact: true }).waitFor();
  await item("invite a member (optional)").getByText("To do", { exact: true }).waitFor();
  const station = item("Connect an Onboard Computer (optional)");
  await station.getByText(/setup_site\.py --update --workcell-host/).waitFor();
  await station.getByText(/restart the affected services/).waitFor();
  assert.doesNotMatch(await station.innerText(), /deploy_project/);

  admin.mfa_enabled = true;
  await page.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await response.text() +
      "\nwindow.dozoSite.research_components = { ...window.dozoSite.research_components, assistant: false };" });
  });
  const priorReads = assistantReads;
  await page.goto("about:blank");
  await page.goto(origin + "/workbench/#start");
  await item("Turn on two-step verification").getByText("Done", { exact: true }).waitFor();
  await item("reports its GPUs").getByText("To do", { exact: true }).waitFor();
  assert.equal(await item("research assistant provider").count(), 0);
  assert.equal(assistantReads, priorReads, "An installation without the assistant skips its settings");
  await page.goto(origin + "/workbench/#spatial");
  await page.getByRole("region", { name: "Simulation Computer CPU load", exact: true }).waitFor();
  assert.equal(await banner.count(), 0, "Optional steps do not keep the banner open");
  await page.unroute("**/api/compute/state?part=machines");
  await page.route("**/api/compute/state?part=machines", r => r.fulfill({ json: withGpu }));
  await page.goto(origin + "/workbench/#start");
  await item("reports its GPUs").getByText("Done", { exact: true }).waitFor();
  await page.unroute("**/workbench/site.js");
  await page.unroute("**/api/auth/session");
  await page.unroute("**/api/admin/directory");
  await page.goto("about:blank");

  // The sidebar alone switches Training views: the page repeats no tabs and titles the view the sidebar marks.
  await page.goto(origin + "/workbench/?view=runs#training");
  const sidebar = page.getByRole("navigation", { name: "Workspace" });
  await sidebar.getByRole("link", { name: "Manage runs", exact: true }).and(page.locator("[aria-current=page]")).waitFor();
  await page.getByRole("heading", { level: 1, name: "Manage runs" }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Training views" }).count(), 0);
  await sidebar.getByRole("link", { name: "Metrics", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Metrics" }).waitFor();
  await page.getByRole("link", {name: "Open Datasets for numerical training"}).waitFor();
  await page.getByRole("link", { name: "About training" }).click();
  await page.waitForURL((url) => url.searchParams.get("view") === "about");
  // The collapse button sits inside the sidebar at every interface scale, beside the whole by-line;
  // notifications live with the other account links at the foot.
  for (const [width, height] of [[1280, 800], [1700, 1000], [2000, 1250]]) {
    await page.setViewportSize({ width, height });
    const inside = await page.locator(".app-sidebar").evaluate((el) => {
      const side = el.getBoundingClientRect(), toggle = el.querySelector("[aria-controls='workspace-navigation']").getBoundingClientRect();
      const by = el.querySelector(".brand small");
      return { right: side.right - toggle.right, scroll: el.scrollWidth - el.clientWidth, clipped: by.scrollWidth - by.clientWidth,
        bells: el.querySelectorAll(".sidebar-head .nav-bell").length };
    });
    assert.ok(inside.right >= 8 && inside.scroll === 0 && inside.clipped === 0 && inside.bells === 0, JSON.stringify({ width, ...inside }));
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  // The mark is the D of the wordmark: the mark, then OZO, then the by-line on the same line.
  const brand = await page.locator(".app-sidebar .brand").evaluate((el) => {
    const box = (n) => n.getBoundingClientRect();
    const mark = box(el.querySelector(".dozo-mark")), word = el.querySelector("b"), by = box(el.querySelector("small"));
    return { word: word.textContent, label: el.getAttribute("aria-label"), size: parseFloat(getComputedStyle(word).fontSize),
      gap: box(word).left - mark.right, after: by.left - box(word).right, sameLine: by.top < box(word).bottom,
      room: box(el.closest(".app-sidebar").querySelector("[aria-controls='workspace-navigation']")).left - by.right };
  });
  assert.deepEqual([brand.word, brand.label, brand.size], ["OZO", "DOZO home", 26]);
  assert.ok(brand.gap < 0 && brand.after > 0 && brand.sameLine && brand.room >= 4, JSON.stringify(brand));
  const ink = await page.locator(".app-sidebar .brand").evaluate((el) => {
    // The D's ink spans the capitals of OZO: its stem from cap height down to the baseline.
    const b = el.querySelector("b"), svg = el.querySelector(".dozo-mark"), stem = svg.querySelector("path");
    const probe = document.createElement("i");
    probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
    b.appendChild(probe); const baseline = probe.getBoundingClientRect().top; probe.remove();
    const cs = getComputedStyle(b), ctx = document.createElement("canvas").getContext("2d");
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const box = svg.getBoundingClientRect(), k = box.height / 96, bb = stem.getBBox(), half = parseFloat(getComputedStyle(stem).strokeWidth) / 2;
    return { top: box.top + (bb.y - half) * k, bottom: box.top + (bb.y + bb.height + half) * k,
      capTop: baseline - ctx.measureText("Z").actualBoundingBoxAscent, baseline };
  });
  assert.ok(Math.abs(ink.top - ink.capTop) <= 1 && Math.abs(ink.bottom - ink.baseline) <= 1, JSON.stringify(ink));
  // A dropdown's options start where its value starts, in the same type size.
  await page.goto(origin + "/workbench/#data");
  const trigger = page.getByRole("combobox", { name: "Data channel" });
  const place = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return { x: r.x, size: s.fontSize }; };
  // An open listbox hides the rest of the page from the accessibility tree, so measure the value first.
  const t = await trigger.locator(".dozo-select-text").evaluate(place);
  await trigger.click();
  const option = page.getByRole("option").first();
  await option.waitFor();
  const o = await option.locator("span").first().evaluate(place);
  assert.ok(Math.abs(t.x - o.x) <= 1, `option text starts at ${o.x}, trigger text at ${t.x}`);
  assert.equal(o.size, t.size);
  await page.keyboard.press("Escape");
  assert.deepEqual(errors, []);
  console.log("Getting started passed.");

  // A completed scene run can be replayed even when it has no episodes for training.
  const preview = { id: "scene-run-1", scene_id: "scene-1", state: "completed", mode: "preview" };
  const demo = { ...preview, id: "scene-run-2", mode: "demonstrate", demonstrations_sha256: "a".repeat(64) };
  let scenes = [preview];
  await page.route("**/api/scenes/runs", r => r.fulfill({ json: { runs: scenes } }));
  await page.route("**/api/runs/library?view=history&limit=8", r => r.fulfill({ json: {
    operator: true, records: [], page: 0, total: 0, counts: { runs: 0, trash: 0 },
  } }));
  await page.route("**/api/data/versions", r => r.fulfill({ json: { operator: true, versions: [] } }));
  const checkpoints = [];
  await page.route("**/api/training/checkpoints", r => r.fulfill({ json: { operator: true, revision: "r", checkpoints } }));
  await page.goto(origin + "/workbench/");
  const next = page.getByRole("region", { name: "Next step", exact: true });
  const record = next.getByRole("link", { name: "Record demonstrations" });
  assert.match(await record.getAttribute("href"), /\?studio=scene&scene=scene-1&sceneMode=demonstrate#simulation$/);
  scenes = [preview, { ...demo, demonstrations_sha256: null }, { ...demo, id: "scene-run-3", state: "failed" },
    { ...demo, id: "scene-run-4", mode: "policy" }];
  await page.reload();
  await record.waitFor();
  scenes = [preview, demo];
  await page.reload();
  assert.match(await next.getByRole("link", { name: "Start a training run" }).getAttribute("href"),
    /\?view=runs&launch=scene#training$/);

  // Only the same sealed metric and protocol can compete. Lower RMSE wins, including a measured zero.
  const heldout = (saved_at, translation_rmse, extra = {}) => ({
    id: "b" + saved_at, saved_at, suite: "pi05-libero-heldout-actions", kind: "offline",
    config_revision: "v2", protocol_id: "panel-a", headline_metric: "translation_rmse", metrics: { translation_rmse, token_accuracy: 1 }, ...extra,
  });
  const checkpoint = (label, ...benchmarks) => ({ id: label, label, card: { trashed: false }, saved_at: now, benchmarks });
  checkpoints.push(checkpoint("Recent", heldout(7, 0.35), heldout(6, 0.13)), checkpoint("Zero", heldout(5, 0)),
    checkpoint("Missing", heldout(4, null)), checkpoint("Legacy", heldout(3, 0, { headline_metric: undefined })),
    checkpoint("Other dataset", heldout(3, 0, { protocol_id: "panel-b" })), checkpoint("Unverified", heldout(2, 0, { protocol_id: null })),
    checkpoint("Earlier", heldout(2, 0, { config_revision: "v1", protocol_id: "old" })), checkpoint("Other", heldout(1, 0, { suite: "other" })));
  await page.reload();
  const ranking = page.getByRole("region", { name: "Benchmark results", exact: true });
  await ranking.getByText(/Translation RMSE ↓ · native controller units/).waitFor();
  assert.deepEqual(await ranking.locator("li a").allTextContents(), ["Zero", "Recent"]);
  assert.deepEqual(await ranking.locator("li .mono").allTextContents(), ["0", "0.13"]);
  assert.equal(await ranking.locator(".home-bar").count(), 0);
  const cards = page.getByRole("region", { name: "Checkpoints", exact: true });
  await cards.getByText(/RMSE ↓ 0.35 native controller units/).waitFor();
  await cards.getByText(/RMSE ↓ —/).waitFor();

  // An unconfigured agentic example leaves Scene Studio accessible without enabling the example.
  await page.route("**/api/sim/catalog", r => r.fulfill({ json: {
    revision: "r", simulators: [{ id: "s", label: "Simulator", tasks: [{ id: "t", label: "Example",
      methods: [{ preset: "mujoco", label: "Method", models: [], default_model: null }] }] }],
  } }));
  await page.route("**/api/launch", r => r.fulfill({ json: { operator: true, run: {}, gpu: { ready: true, message: "" } } }));
  await page.route("**/api/runs/library?view=selector&*", r => r.fulfill({ json: {
    operator: true, records: [], page: 0, total: 0, latest: null,
  } }));
  await page.goto(origin + "/workbench/#simulation");
  const monitor = page.getByRole("region", { name: "Run monitor" });
  await monitor.getByText("No simulation runs yet").waitFor();
  await monitor.getByText(/Built-in examples need a vision model/).waitFor();
  assert.equal(await monitor.getByLabel("Selected run").count(), 0);
  assert.equal(await monitor.locator(".sim-frame").count(), 0);
  assert.equal(await page.getByRole("heading", { name: "Run telemetry" }).count(), 0);
  assert.match(await monitor.getByRole("link", { name: "Set up a demonstration" }).getAttribute("href"),
    /\?studio=scene&sceneMode=demonstrate#simulation$/);
  assert.match(await monitor.getByRole("link", { name: "Scene recordings" }).getAttribute("href"), /\?scope=scene#runs$/);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator("html").evaluate(el => el.scrollWidth - el.clientWidth), 0);
  await monitor.getByRole("button", { name: "View example tasks" }).click();
  await page.getByText("No vision model configured", { exact: true }).waitFor();
  assert.ok(await page.getByRole("button", { name: "Start simulation" }).isDisabled());
  const guidance = page.locator(".banner-note").filter({ hasText: "policy.local.json" });
  assert.match(await guidance.getByRole("link", { name: "Datasets" }).getAttribute("href"), /#data$/);
  assert.match(await guidance.innerText(), /eligible recorded runs/);
  assert.match(await guidance.innerText(), /scene policy training/);
  assert.match(await page.getByRole("link", { name: "Scene Studio", exact: true }).getAttribute("href"),
    /\?studio=scene#simulation$/);
  assert.deepEqual(errors, []);
  console.log("Scene recording guidance passed.");
} finally {
  await browser.close();
}
