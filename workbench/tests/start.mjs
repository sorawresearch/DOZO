// Run via PYTHONPATH=. python3 workbench/tests/start_fixture.py. The gateway has no Onboard Computer.
//
// Operator flows on a site without an Onboard Computer: Home (lazy page code, shortcuts, Running work,
// the setup banner, Next step, benchmark ranking and GPU sparkline), Monitoring in place of Spatial and
// Depth camera bookmarks, the Hardware status popover, Getting started and its setup checklist, the
// sidebar's Training views and brand, dropdown alignment, the Jobs page, and the Simulation page with no
// runs yet.
//
// Setup: start_fixture.py serves a copy of the built workbench with the workcell disabled in the site
// profile and accounts off, and passes {"origin": ...} as argv[2]; there is no sign-in. The suite stubs
// most reads it checks with page routes (telemetry, compute state, assistant settings, the directory,
// the session, site.js, the Jobs sources, scene runs, datasets, checkpoints, the simulation catalog and
// launch state) and seeds a saved Spatial layout in localStorage.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const { origin } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ channel: "chrome" });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // A saved Spatial layout under its older key, seeded once per tab session.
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
  // Count the hh:mm:ss tick labels uPlot draws and record any that would be clipped at a plot edge.
  await page.addInitScript(() => {
    window.clippedClockTicks = [];
    window.clockTicks = 0;
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, ...args) {
      if (/^\d\d:\d\d:\d\d$/.test(text) && this.canvas.closest(".uplot")) {
        window.clockTicks++;
        const half = this.measureText(text).width / 2;
        if (x < half - 1 || x + half > this.canvas.width + 1)
          window.clippedClockTicks.push({text, x, half, width:this.canvas.width});
      }
      return draw.call(this, text, x, ...args);
    };
  });
  // A site without an Onboard Computer must never read its APIs.
  const workcellRequests = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (["/api/monitor", "/api/telemetry", "/api/calibration", "/api/workcell-controls", "/api/tasks"].includes(path))
      workcellRequests.push(path);
  });

  // The workbench opens on Home. Monitoring keeps its own entry.
  // Each page's code loads when the page opens: Home downloads neither other pages nor a whole-app bundle.
  // The other pages download only after Home is up, while the browser is idle.
  const scripts = [];
  page.on("response", async (response) => {
    const path = new URL(response.url()).pathname;
    if (path.endsWith(".js") && path.includes("/assets/")) scripts.push({ path, size: (await response.body().catch(() => Buffer.alloc(0))).length });
  });
  // Delay idle prefetch independently of the time needed to observe the first render.
  await page.addInitScript(() => {
    if (location.protocol === "about:" || window !== window.top || sessionStorage.prefetchTest) return;
    sessionStorage.prefetchTest = "1";
    const idle = window.requestIdleCallback?.bind(window);
    window.requestIdleCallback = (callback, opts) => {
      window.releasePrefetch = () => idle ? idle(callback, opts) : setTimeout(callback, 0);
      return 1;
    };
  });
  const requested = [];
  page.on("request", request => requested.push(new URL(request.url()).pathname));
  await page.goto(origin + "/workbench/");
  await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
  const otherPage = /\/(ArenaPage|SimulationPage|TrainingWorkspace|StudiesPage|ComputePage|HardwarePage|AssistantPage)-/;
  assert.deepEqual(requested.filter(path => otherPage.test(path)), [], "Home loads only its own page code first");
  await page.waitForFunction(() => !!window.releasePrefetch);
  await page.evaluate(() => window.releasePrefetch());
  await page.waitForFunction(() => document.documentElement.dataset.pages === "ready");
  assert.ok(requested.some(path => otherPage.test(path)), "the other pages follow once Home is up");
  await page.waitForLoadState("networkidle");
  const entry = scripts.find(s => /\/main-[^/]+\.js$/.test(s.path));
  assert.ok(entry && entry.size < 300_000, `the shared entry stays small (${entry?.size} bytes)`);
  // Home's shortcuts open their pages; Inspect workcell needs a workcell.
  const shortcuts = page.getByRole("navigation", { name: "Research shortcuts" });
  for (const [name, target] of [
    ["Build a scene", "?studio=scene#simulation"], ["Prepare data", "#data"],
    ["Train a policy", "?view=runs#training"], ["Evaluate", "#benchmarks"],
  ]) {
    const link = shortcuts.getByRole("link", { name, exact: true });
    assert.equal(await link.evaluate(a => a.search + a.hash), target);
  }
  assert.equal(await shortcuts.getByRole("link", { name: "Inspect workcell" }).count(), 0);
  // In a narrow chart the next full two-minute tick lies outside this measured window.
  const startTime = 1_728_000_004, sampleEnd = startTime + 100;
  const samples = Array.from({length:51}, (_, i) => ({time:startTime + i * 2, cpu_percent:7, gpu_percent:14,
    ram_percent:40, vram_percent:25, vram_used_mib:6144, vram_total_mib:24576, rx_mib_s:1, tx_mib_s:0.5,
    disk_read_mib_s:0.1, disk_write_mib_s:0.4}));
  const telemetry = "**/api/sim/telemetry*";
  await page.route(telemetry, route => route.fulfill({json:{now:sampleEnd, stale_s:30, interval_s:2, has_more:false,
    devices:{research:{state:"online",observed_at:sampleEnd,last_seen:sampleEnd,state_since:startTime}},
    samples:new URL(route.request().url()).searchParams.has("after") ? [] : samples}}));
  // Without a workcell a Spatial bookmark opens Monitoring, the same chart page a workcell site lists.
  await page.goto(origin + "/workbench/#spatial");
  const nav = page.getByRole("navigation", { name: "Workspace" });
  await nav.getByRole("group", { name: "Monitoring" }).getByRole("link", { name: "Monitoring", exact: true }).waitFor();
  await nav.getByRole("group", { name: "Monitoring" }).getByRole("link", { name: "Hardware", exact: true }).waitFor();
  assert.equal(await nav.getByRole("group", { name: "Workcell" }).count(), 0);
  assert.equal(await nav.getByRole("link", { name: "Spatial", exact: true }).count(), 0);
  assert.equal(await nav.getByRole("link", { name: "Depth camera", exact: true }).count(), 0);
  await page.getByRole("heading", { name: "Monitoring", exact: true }).waitFor();
  for (const name of ["utilization", "GPU memory", "Network throughput", "Disk throughput"])
    await page.getByRole("region", { name: "Simulation Computer " + name, exact: true }).waitFor();
  // Utilization already plots CPU, GPU and memory. The page does not repeat them as separate charts.
  for (const name of ["CPU load", "GPU load", "Memory utilization"])
    assert.equal(await page.getByRole("region", { name: "Simulation Computer " + name, exact: true }).count(), 0);
  const chartCard = id => page.locator('[data-panel="plot-rtx-' + id + '"]');
  await chartCard("utilization").locator(".chart-readouts").waitFor();
  assert.deepEqual(await chartCard("utilization").locator(".chart-readouts dt").allTextContents(), ["CPU", "GPU", "Host RAM", "VRAM"]);
  // The cards keep one width each and stay inside the page at every width, a phone included.
  for (const width of [1280, 960, 390]) {
    const previous = await page.evaluate(() => window.clockTicks);
    await page.setViewportSize({ width, height: 850 });
    await page.waitForFunction(count => window.clockTicks > count, previous);
    const overflow = await page.locator(".monitoring-page").evaluate(node => node.scrollWidth - node.clientWidth);
    assert.ok(overflow <= 1, "Monitoring fits " + width + " px");
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.unroute(telemetry);
  assert.deepEqual(await page.evaluate(() => window.clippedClockTicks), [], "Clock labels stay inside narrow plots");
  assert.equal(await page.getByText("Spatial view is closed").count(), 0);
  assert.equal(await page.getByText("Spatial view", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Camera feed", { exact: true }).count(), 0);
  // The workcell layout is neither shown nor rewritten.
  assert.equal(await page.evaluate(() => localStorage.getItem("dozo.layout.4")), saved);

  const now = Date.now() / 1000;
  const gpu0 = { index: 0, util: 12, memory_used: 2 ** 30, memory_total: 24 * 2 ** 30, temperature: 40, power: 30, power_limit: 350 };
  /** A /api/compute/state reply with only the built-in Simulation Computer, reporting the given GPUs. */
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
  // The device summary reads the machines from Compute, as Hardware → Status does.
  await page.route("**/api/compute/state?part=machines", r => r.fulfill({ json: noGpu }));
  // This fixture serves no compute API, so the sidebar's first read ended in a 404. Reload to read the routed reply.
  await page.reload();
  await nav.locator('a[aria-current="page"]', { hasText: "Monitoring" }).waitFor();
  // The Hardware status popover lists only the Simulation Computer: no Onboard Computer, arms, camera or
  // workcell controls.
  const card = page.getByRole("button", { name: "Hardware status" });
  assert.equal(await card.getByText("Camera & arms").count(), 0);
  assert.equal(await card.getByText("Onboard Computer").count(), 0);
  await card.click();
  const devices = page.getByRole("region", { name: "Hardware status" });
  await devices.getByText("Simulation Computer").waitFor();
  for (const gone of ["Onboard Computer", "Arm channel A", "Arm channel B", "Depth camera"])
    assert.equal(await devices.getByText(gone).count(), 0);
  assert.equal(await devices.getByRole("button", { name: "Device participation" }).count(), 0);
  assert.equal(await devices.getByRole("button", { name: "External sensors" }).count(), 0);
  await devices.getByRole("link", { name: "Open Hardware status", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.unroute("**/api/compute/state?part=machines");

  // A bookmark to the depth camera opens Monitoring.
  await page.goto(origin + "/workbench/#depth");
  await nav.locator('a[aria-current="page"]', { hasText: "Monitoring" }).waitFor();
  await page.waitForTimeout(1500);
  assert.deepEqual(workcellRequests, []);
  assert.deepEqual(errors, []);
  console.log("Monitoring without an Onboard Computer passed.");

  // An open or solo installation needs no GPU, assistant provider or second account.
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
  // Signed out of an open installation, Home shows no setup banner and loads no chart or history panel code.
  const banner = page.getByRole("status").filter({ hasText: "setup step" });
  await page.goto(origin + "/workbench/");
  await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
  assert.equal(await banner.count(), 0);
  const loaded = await page.evaluate(() => performance.getEntriesByType("resource").map(r => new URL(r.name).pathname));
  assert.deepEqual(loaded.filter(path => /\/assets\/(?:TrainingMetrics|TrainingWorkspace|RunHistory|RunHistoryPage|LossPlot|SignalPlot|ResearchPlot|plotEngine)-/.test(path)),
    [], "Home uses labels and summaries without loading chart and history panels");
  // Nothing running is one quiet line with a link to every job, not a picture.
  const running = page.getByRole("region", { name: "Running work", exact: true });
  await running.getByText("No jobs running or queued.").waitFor();
  assert.match(await running.getByRole("link", { name: "Open Jobs" }).getAttribute("href"), /#jobs$/);
  assert.equal(await running.locator("img").count(), 0);
  assert.ok((await running.boundingBox()).height <= 125, "An empty Running work takes one grid row");
  // Card titles do not repeat their section's title, and every size uses the same title style.
  const sectionTitles = await page.locator(".home-section h2").allInnerTexts();
  const cardTitles = await page.locator(".home-widget h3").allInnerTexts();
  assert.deepEqual(cardTitles.filter(title => sectionTitles.includes(title)), []);
  assert.equal(new Set(await page.locator(".home-widget h3").evaluateAll(hs => hs.map(h => {
    const s = getComputedStyle(h); return [s.fontSize, s.fontWeight, s.color].join(); }))).size, 1);
  assert.equal(assistantReads, 0, "Home does not read optional assistant settings for its banner");
  studyJobsUnavailable = true;
  await running.getByText("Study jobs unavailable.").waitFor();
  assert.equal(await running.getByText("No jobs running or queued.").count(), 0);
  studyJobsUnavailable = false;
  await running.getByText("No jobs running or queued.").waitFor();

  // An administrator without two-step verification sees "1 setup step left" on Home only, and the banner
  // reads neither the directory nor the assistant settings.
  const admin = { required: true, user: "admin", admin: true, workspace: "solo", expires: now + 3600,
    workspaces: [{ id: "solo", name: "Solo", role: "editor" }], mfa_enabled: false };
  await page.route("**/api/auth/session", r => r.fulfill({ json: admin }));
  await page.goto("about:blank");
  // The setup hint lives on Home only.
  await page.goto(origin + "/workbench/#spatial");
  await page.getByRole("region", { name: "Simulation Computer utilization", exact: true }).waitFor();
  assert.equal(await banner.count(), 0, "Monitoring has no setup hint");
  await page.goto(origin + "/workbench/");
  await banner.getByText("1 setup step left").waitFor();
  assert.equal(directoryReads, 0, "Home does not read the member directory for its banner");
  assert.equal(assistantReads, 0);
  await banner.getByRole("link", { name: "Open Getting started" }).click();
  // Above the checklist: what each area is for and the common paths, each linking to its page.
  const areas = page.getByRole("region", { name: "What each area is for" });
  const monitoringArea = areas.getByRole("listitem").filter({ hasText: "Monitoring" });
  await monitoringArea.getByText("Watch the CPU, GPUs, network and disk of the Simulation Computer.").waitFor();
  assert.match(await monitoringArea.getByRole("link", { name: "Monitoring" }).getAttribute("href"), /#monitoring$/);
  const paths = page.getByRole("region", { name: "Common paths" });
  for (const [path, link, href] of [["Evaluate a checkpoint", "Benchmarks", /#benchmarks$/], ["Compare models", "Compare checkpoints", /#compare$/],
    ["Build a dataset", "Datasets", /#data$/], ["Train a policy", "Manage runs", /\?view=runs#training$/], ["Run a study", "Studies", /#studies$/],
    ["Use the assistant", "Research assistant", /#assistant$/]])
    assert.match(await paths.getByRole("listitem").filter({ hasText: path }).getByRole("link", { name: link }).getAttribute("href"), href);
  // Two-step verification is the one required step. Connect an Onboard Computer names the site setup
  // command rather than a redeployment.
  const list = page.getByRole("list", { name: "Setup checklist" });
  /** The checklist item whose text contains `text`. */
  const item = (text) => list.getByRole("listitem").filter({ hasText: text });
  await item("Turn on two-step verification").getByText("To do", { exact: true }).waitFor();
  await item("reports its GPUs (optional)").getByText("To do", { exact: true }).waitFor();
  await item("research assistant provider (optional)").getByText("Unavailable", { exact: true }).waitFor();
  await item("invite a member (optional)").getByText("To do", { exact: true }).waitFor();
  const station = item("Connect an Onboard Computer (optional)");
  await station.getByText(/setup_site\.py --update --workcell-host/).waitFor();
  await station.getByText(/restart the affected services/).waitFor();
  assert.doesNotMatch(await station.innerText(), /deploy_project/);

  // With two-step verification on and the assistant component off, the assistant step disappears without
  // a settings read, and optional steps leave Home's banner closed. A machine reporting a GPU marks its step Done.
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
  await page.goto(origin + "/workbench/");
  await page.getByRole("region", { name: "Running work", exact: true }).waitFor();
  assert.equal(await banner.count(), 0, "Optional steps do not keep the banner open");
  await page.unroute("**/api/compute/state?part=machines");
  await page.route("**/api/compute/state?part=machines", r => r.fulfill({ json: withGpu }));
  await page.route("**/api/compute/machines/simulation/history", r => r.fulfill({ json: { points: [
    { t: now - 1800, gpus: { "0": { util: 0 } } },
    { t: now - 1740, gpus: { "0": { util: 21 } } },
    { t: now, gpus: { "0": { util: 12 } } },
  ] } }));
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
  await sidebar.getByRole("link", { name: "Overview", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Training" }).waitFor();
  await page.getByRole("link", {name: "Open Datasets for numerical training"}).waitFor();
  await page.getByRole("link", { name: "About training" }).click();
  await page.waitForURL((url) => url.searchParams.get("view") === "about");
  // The collapse button sits inside the sidebar at every interface scale, beside the whole by-line;
  // notifications have a separate place in the workspace bar.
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
  assert.deepEqual([brand.word, brand.label, brand.size], ["OZO", "DOZO by CyPhAI Labs", 26]);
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

  // Jobs: this workspace's simulation runs, scene recordings, training runs and evaluations in one list, newest first.
  const jobsData = {
    studies: { runs: [{ id: "study-1", study_id: "probe", title: "Policy probe", state: "completed", actor: "alice", created_at: 1 }] },
    runs: { operator: true, page: 0, total: 1, counts: { runs: 1, trash: 0 }, records: [{ id: "run-1", name: "run-1", task: "yellow_cube_grasp",
      simulator: "MuJoCo", state: "completed", outcome: "success", updated_at: now - 100, started_at: now - 200, owner: "alice" }] },
    scenes: { runs: [{ id: "scene-run-9", scene_id: "scene-1", state: "running", mode: "demonstrate", engine: "mujoco", created_at: now - 50,
      updated_at: now, instruction: "pick the cube", owner: "bob" }] },
    training: { recipes: [{ id: "mlp", label: "MLP dynamics" }], jobs: [{ id: "train-1", recipe: "mlp", state: "failed", epochs: 5,
      created_at: now - 300, updated_at: now - 250, owner: "alice" }] },
    vla: { suites: [], runs: [
      { id: "vla-2", kind: "benchmark", label: "LIBERO eval", state: "starting", created_at: now - 30, started_at: now - 20, updated_at: now,
        suite: "libero-spatial", recipe: null, parent_id: "vla-1", owner: "carol" },
      { id: "vla-1", kind: "finetune", label: "OpenVLA LoRA", state: "cancelled", created_at: now - 1000, updated_at: now - 900,
        recipe: "openvla-lora", suite: null, parent_id: null }] },
  };
  let jobsDenied = false;
  /** Answer one Jobs source from jobsData[key], or with 403 once access is withdrawn. */
  const jobsReply = key => r => jobsDenied ? r.fulfill({ status: 403, json: { error: "Workspace unavailable." } }) : r.fulfill({ json: jobsData[key] });
  const jobRoutes = [["**/api/studies/runs", "studies"], ["**/api/runs/library?view=history&limit=100", "runs"], ["**/api/scenes/runs", "scenes"],
    ["**/api/training/jobs?view=registry", "training"], ["**/api/training/vla?view=registry", "vla"]];
  for (const [url, key] of jobRoutes) await page.route(url, jobsReply(key));
  await page.goto(origin + "/workbench/");
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("group", { name: "Platform" })
    .getByRole("link", { name: "Jobs", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Jobs" }).waitFor();
  const jobsTable = page.getByRole("table", { name: "Jobs" });
  /** The first line of the first four cells (name, type, status, owner) of each Jobs row. */
  const jobRows = () => jobsTable.locator("tbody tr").evaluateAll(rows => rows.map(r => [...r.cells].slice(0, 4).map(c => c.innerText.split("\n")[0])));
  await jobsTable.getByRole("link", { name: /LIBERO eval/ }).waitFor();
  await jobsTable.getByRole("link", { name: /Policy probe/ }).waitFor();
  assert.deepEqual(await jobRows(), [
    ["LIBERO eval", "Evaluation", "Starting", "carol"], ["Demonstrations", "Simulation", "Running", "bob"],
    ["Yellow cube grasp", "Simulation", "Completed", "alice"], ["Train MLP dynamics", "Training", "Failed", "alice"],
    ["OpenVLA LoRA", "Training", "Cancelled", "—"], ["Policy probe", "Study", "Completed", "alice"],
  ]);
  for (const [name, href] of [[/Policy probe/, /\?study=probe&run=study-1#studies$/], [/LIBERO eval/, /\?view=runs&job=vla-2#training$/], [/Demonstrations/, /\?studio=scene&scene=scene-1&sceneRun=scene-run-9#simulation$/],
    [/Yellow cube grasp/, /\?run=run-1#simulation$/], [/Train MLP dynamics/, /\?view=runs&job=train-1#training$/]])
    assert.match(await jobsTable.getByRole("link", { name }).getAttribute("href"), href);
  // Type and status filters, and a way back when nothing matches.
  const jobType = page.getByRole("group", { name: "Job type" }), jobStatus = page.getByRole("group", { name: "Status" });
  await jobType.getByRole("button", { name: /^Training/ }).click();
  assert.deepEqual((await jobRows()).map(r => r[0]), ["Train MLP dynamics", "OpenVLA LoRA"]);
  await jobStatus.getByRole("button", { name: "Failed", exact: true }).click();
  assert.deepEqual((await jobRows()).map(r => r[0]), ["Train MLP dynamics"]);
  await jobStatus.getByRole("button", { name: "Active", exact: true }).click();
  await page.getByText("No jobs match these filters").waitFor();
  await page.getByRole("button", { name: "Clear filters" }).click();
  assert.equal((await jobRows()).length, 6);
  // Live statuses refresh with the site's training polling while a job is active.
  jobsData.vla.runs[0].state = "running";
  await jobsTable.locator("tbody tr").first().getByText("Running").waitFor();
  // Losing access to the workspace clears the list.
  jobsDenied = true;
  await page.getByText("This workspace's jobs are no longer available to your account.").waitFor();
  assert.equal(await jobsTable.count(), 0);
  for (const [url] of jobRoutes) await page.unroute(url);
  // Search finds the page by what it lists.
  await page.getByRole("button", { name: "Search pages" }).click();
  await page.getByRole("combobox", { name: "Find a page" }).fill("evaluation queue");
  await page.getByRole("option").filter({ hasText: "Jobs" }).first().waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(errors, []);
  console.log("Jobs passed.");

  // A completed preview leads back to its scene to record demonstrations.
  const preview = { id: "scene-run-1", scene_id: "scene-1", state: "completed", mode: "preview" };
  const demo = { ...preview, id: "scene-run-2", mode: "demonstrate", demonstrations_sha256: "a".repeat(64) };
  let scenes = [{...preview, updated_at: now, replay: "/api/scenes/runs/scene-run-1/replay"}];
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
  // Only a completed demonstration run with recorded demonstrations moves Next step on to a training run.
  scenes = [preview, { ...demo, demonstrations_sha256: null }, { ...demo, id: "scene-run-3", state: "failed" },
    { ...demo, id: "scene-run-4", mode: "policy" }];
  await page.reload();
  await record.waitFor();
  scenes = [preview, demo];
  await page.reload();
  assert.match(await next.getByRole("link", { name: "Start a training run" }).getAttribute("href"),
    /\?view=runs&launch=scene#training$/);

  // Only the same sealed metric and protocol can compete. Lower RMSE wins, including a measured zero.
  /** A held-out offline benchmark record saved at `saved_at` with its translation RMSE and any overrides. */
  const heldout = (saved_at, translation_rmse, extra = {}) => ({
    id: "b" + saved_at, saved_at, suite: "pi05-libero-heldout-actions", kind: "offline",
    config_revision: "v2", protocol_id: "panel-a", headline_metric: "translation_rmse", metrics: { translation_rmse, token_accuracy: 1 }, ...extra,
  });
  /** A checkpoint card carrying the given benchmark records. */
  const checkpoint = (label, ...benchmarks) => ({ id: label, label, card: { trashed: false }, saved_at: now, benchmarks });
  checkpoints.push(checkpoint("Recent", heldout(7, 0.35), heldout(6, 0.13)), checkpoint("Zero", heldout(5, 0)),
    checkpoint("Missing", heldout(4, null)), checkpoint("Legacy", heldout(3, 0, { headline_metric: undefined })),
    checkpoint("Other dataset", heldout(3, 0, { protocol_id: "panel-b" })), checkpoint("Unverified", heldout(2, 0, { protocol_id: null })),
    checkpoint("Earlier", heldout(2, 0, { config_revision: "v1", protocol_id: "old" })), checkpoint("Other", heldout(1, 0, { suite: "other" })));
  await page.reload();
  const ranking = page.getByRole("region", { name: "Benchmark results", exact: true });
  await ranking.getByText(/Translation RMSE ↓ · native controller units/).waitFor();
  assert.deepEqual(await ranking.locator("li a").allTextContents(), ["Zero", "Recent"]);
  assert.deepEqual(await ranking.locator("li .tabular").allTextContents(), ["0 · Eval b5", "0.13 · Eval b6"]);
  await ranking.getByText(/Verified checkpoint links/).waitFor();
  // The GPU sparkline reading follows the pointer and the keyboard, shows a missing sample as —, and
  // closes with Escape. Checkpoint cards show the newest RMSE, or — when it is missing.
  const utilization = page.getByRole("img", { name: "GPU utilization, last hour" });
  const sample = page.getByRole("tooltip").filter({ hasText: "GPU utilization" });
  await utilization.hover({ position: { x: 4, y: 12 } });
  assert.match(await sample.innerText(), /GPU utilization 0%/);
  await utilization.press("End");
  assert.match(await sample.innerText(), /GPU utilization 12%/);
  await utilization.press("ArrowLeft");
  assert.match(await sample.innerText(), /GPU utilization —/);
  await utilization.press("Escape");
  await sample.waitFor({ state: "detached" });
  assert.equal(await ranking.locator(".home-bar").count(), 0);
  const cards = page.getByRole("region", { name: "Checkpoints", exact: true });
  await cards.getByText(/RMSE ↓ 0.35 native controller units/).waitFor();
  await cards.getByText(/RMSE ↓ —/).waitFor();

  // An unconfigured agentic example leaves the scene editor accessible without enabling the example.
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
  // The empty Simulation page fits a phone.
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator("html").evaluate(el => el.scrollWidth - el.clientWidth), 0);
  await monitor.getByRole("button", { name: "View example tasks" }).click();
  // Every built-in example uses the vision model to find the cube; the scene editor's own runs need none.
  await page.getByText("This method needs a vision model", { exact: true }).waitFor();
  assert.ok(await page.getByRole("button", { name: "Start simulation" }).isDisabled());
  const guidance = page.locator(".banner-note").filter({ hasText: "policy.local.json" });
  assert.match(await guidance.getByRole("link", { name: "Datasets" }).getAttribute("href"), /#data$/);
  assert.match(await guidance.innerText(), /eligible recorded runs/);
  assert.match(await guidance.innerText(), /scene policy training/);
  assert.match(await guidance.innerText(), /Open-jaw control/);
  assert.match(await page.getByRole("link", { name: "scene editor", exact: true }).getAttribute("href"),
    /\?studio=scene#simulation$/);
  assert.deepEqual(errors, []);
  console.log("Scene recording guidance passed.");
} finally {
  await browser.close();
}
