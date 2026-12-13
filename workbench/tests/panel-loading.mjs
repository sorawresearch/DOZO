// Hold one panel's read and check that the page around it is already on screen, then release it.
// Usage: node panel-loading.mjs <origin | hosts JSON> <arena | settings | rsi | sim>
//
// Operator flow: opening any signed-in page while its data is slow or failing. Each case pins what is
// on screen while one read is held (header, tabs, table headers, each panel's own loading state),
// that the page is never replaced by a single loading card, and what follows when the read answers
// or fails and is retried.
//
// Setup: no fixture of its own. Each case opens a new tab, holds every GET of one path with a
// Playwright route until the shell checks finish, and stubs site.js to a 30 s request timeout.
// Runners: settings_fixture.py (settings, in the full run or --panels-only), arena_fixture.py (arena,
// --test or --panels-only), rsi_fixture.py (rsi) and simulation_fixture.py (sim, after it saves dataset
// versions). The settings and arena runs sign in as the fixture administrator; the RSI and simulation
// fixtures serve without accounts.
// PANEL_ONLY, PANEL_SHOTS and PANEL_KEEP_GOING narrow the run, save screenshots and collect failures.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";
import { openAccountItem } from "./account-menu.mjs";

const target = process.argv[2];
const origin = target.startsWith("{") ? JSON.parse(target).research : target;
const fixture = process.argv[3];
const browser = await chromium.launch({channel:"chrome", args:["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]});
const checked = [], failures = [];

/**
 * Open `url` in a new tab while every GET of `path` waits. `shell` runs while the read is held,
 * `loaded` after its release. With `fail`, the first answer is `status` (503 by default) and `loaded` starts from the failed panel.
 * @param {import("playwright-core").BrowserContext} context Signed-in context, or a plain one for fixtures without accounts.
 * @param {string} name Case name used in failures, PANEL_ONLY matching and screenshot names.
 * @param {string} url Address relative to /workbench/, such as "?view=queue#compute".
 * @param {string | ((address: URL) => boolean)} path Path to hold; a query holds only that part, a function matches any URL.
 * @param {(main: import("playwright-core").Locator, page: import("playwright-core").Page) => Promise<void>} shell
 *   Checks made while the read is held. The held path must have been requested by the end, and no .pending-page may show.
 * @param {(main: import("playwright-core").Locator, page: import("playwright-core").Page, reads: URL[]) => Promise<void>} loaded
 *   Checks made after release, with every GET the tab sent.
 * @param {{fail?: boolean, status?: number, before?: (page: import("playwright-core").Page) => Promise<unknown>}} [options]
 *   `before` adds routes before the page opens. Page errors fail the case.
 */
async function hold(context, name, url, path, shell, loaded, {fail = false, status = 503, before} = {}) {
  // PANEL_ONLY=<parts of names, comma-separated> runs the matching cases alone.
  if (process.env.PANEL_ONLY && !process.env.PANEL_ONLY.split(",").some(part => name.includes(part))) return;
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  const reads = [];
  page.on("request", request => {
    if (request.method() === "GET") reads.push(new URL(request.url()));
  });
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({response, body:await response.text() + "\nwindow.dozoSite.ui.request_timeout_ms=30000;"});
  });
  if (before) await before(page);
  let release, requests = 0, failed = false;
  const gate = new Promise(resolve => { release = resolve; });
  // A path with a query holds only that part of a read, such as /api/compute/state?part=jobs.
  const held = typeof path === "function" ? path : path.includes("?") ? address => (address.pathname + address.search).startsWith(path) : address => address.pathname === path;
  await page.route(held, async route => {
    if (route.request().method() !== "GET") return route.continue();
    requests++;
    await gate;
    if (fail && !failed) { failed = true; return route.fulfill({status, json:{error:"Fixture outage"}}).catch(() => {}); }
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(origin + "/workbench/" + url, {waitUntil:"commit"});
    const main = page.locator("main");
    await shell(main, page);
    // PANEL_SHOTS=<directory> keeps a picture of each held page.
    if (process.env.PANEL_SHOTS) await page.screenshot({path:process.env.PANEL_SHOTS + "/" + name.replaceAll(" ", "-") + ".png"});
    // A debounced read starts a moment after its panel is on screen.
    for (let i = 0; i < 20 && !requests; i++) await page.waitForTimeout(100);
    assert.ok(requests > 0, name + ": " + path + " was not requested while the shell was checked");
    assert.equal(await main.locator(".pending-page").count(), 0, name + ": the page is replaced by one loading card");
    release();
    await loaded(main, page, reads);
    assert.deepEqual(errors, [], name);
    checked.push(name);
  } catch (error) {
    error.message = name + ": " + error.message;
    // PANEL_KEEP_GOING=1 reports every failing case before the run fails.
    if (!process.env.PANEL_KEEP_GOING) throw error;
    failures.push(error.message.split("\n")[0]);
  } finally {
    release();
    await page.close();
  }
}
/** The loading indicator with this accessible name inside `scope`. */
const loading = (scope, label) => scope.getByRole("progressbar", {name:label});
/** Wait until no loading indicator is left in `main`. */
const settledAll = async main => { await main.getByRole("progressbar").first().waitFor({state:"detached"}); };

/** Cases for the settings fixture: Compute, Hardware, Depth camera, Scene editor, Studies, Home, Integrations, the guide, Settings, Simulation, Spatial, Account & access and Notifications. */
async function settingsPages(context) {
  // Compute: one state read feeds the tabs and every card of the Machines and Queue views.
  await hold(context, "compute machines", "#compute", "/api/compute/state", async main => {
    await main.getByRole("heading", {name:"Compute", exact:true}).waitFor();
    for (const tab of ["Machines", "Queue", "Usage", "Placement rules"]) await main.getByRole("tab", {name:new RegExp("^" + tab)}).waitFor();
    await main.getByText("GPUs busy", {exact:true}).waitFor();
    await loading(main.getByRole("region", {name:"Registered machines"}), "Reading machines…").waitFor();
  }, async main => {
    await main.getByRole("link", {name:/Simulation Computer/}).waitFor();
    assert.equal(await main.getByRole("progressbar").count(), 0);
  });
  await hold(context, "compute queue", "?view=queue#compute", "/api/compute/state", async main => {
    await loading(main.getByRole("region", {name:"Last 12 hours"}), "Reading machines…").waitFor();
    await main.getByRole("columnheader", {name:"Runs on"}).waitFor();
    await loading(main.getByRole("table", {name:"Jobs"}), "Reading jobs…").waitFor();
    await main.getByText("One queue per kind of work").waitFor();
  }, async main => {
    await main.getByRole("progressbar").first().waitFor({state:"detached"});
  });
  // The machines and the jobs are separate reads: with the queues held, every machine panel is drawn
  // and only the job panels wait.
  await hold(context, "compute jobs part", "?view=queue#compute", "/api/compute/state?part=jobs", async main => {
    await main.getByRole("region", {name:"Last 12 hours"}).getByText("Simulation Computer").first().waitFor();
    await loading(main.getByRole("table", {name:"Jobs"}), "Reading jobs…").waitFor();
    await main.getByRole("tab", {name:/^Machines \d/}).waitFor();
  }, async main => {
    await loading(main, "Reading jobs…").waitFor({state:"detached"});
  });
  await hold(context, "compute jobs before machines", "?view=queue#compute", "/api/compute/state?part=machines", async main => {
    await main.getByRole("row", {name:/Fixture training.*simulation/}).waitFor();
    await main.getByRole("link", {name:"Open training run"}).waitFor();
    await loading(main, "Reading machines…").waitFor();
  }, async main => {
    await main.getByRole("region", {name:"Last 12 hours"}).getByText("Fixture outage").waitFor();
    assert.ok(await main.getByRole("row", {name:/Fixture training/}).isVisible());
  }, {fail:true, before:page => page.route("**/api/compute/state?part=jobs", route => route.fulfill({json:{
    now:123, jobs:[{id:"fixture", title:"Fixture training", kind:"Training", machine:"simulation", requests:{gpus:1},
      state:"queued", href:"?job=fixture#training"}],
  }}))});
  await hold(context, "compute machines part", "#compute", "/api/compute/state?part=jobs", async main => {
    await main.getByRole("link", {name:/Simulation Computer/}).waitFor();
    await main.getByText("GPUs busy", {exact:true}).waitFor();
  }, async () => {});
  // Usage reads its own endpoint: it answers while the state read is still held, and waits alone when held itself.
  await hold(context, "compute usage beside a held state", "?view=usage#compute", "/api/compute/state", async main => {
    await main.getByRole("tab", {name:/^Usage/, selected:true}).waitFor();
    await main.getByText(/^Usage is kept for \d+ days/).waitFor();
  }, async () => {});
  await hold(context, "compute usage", "?view=usage#compute", "/api/compute/usage", async main => {
    await main.getByRole("link", {name:"Export CSV"}).waitFor();
    await main.getByRole("tab", {name:/^Machines \d/}).waitFor();
    await loading(main.getByRole("region", {name:"GPU-hours allocated per day by workspace"}), "Reading GPU-hours…").waitFor();
    await main.getByText("By workspace and machine", {exact:true}).waitFor();
    for (const name of ["Workspace", "GPU-hours"]) await main.getByRole("columnheader", {name, exact:true}).waitFor();
  }, async main => {
    await main.getByText(/^Usage is kept for \d+ days/).waitFor();
  });
  await hold(context, "compute rules", "?view=rules#compute", "/api/compute/state", async main => {
    await loading(main.getByRole("region", {name:"Night window"}), "Reading placement rules…").waitFor();
    await main.getByRole("columnheader", {name:"Keep free per GPU"}).waitFor();
  }, async main => {
    await main.getByText("Scheduled by DOZO").waitFor();
  });
  // A failed first read stays in the panels and each offers a retry.
  await hold(context, "compute failure", "#compute", "/api/compute/state", async main => {
    await loading(main.getByRole("region", {name:"Registered machines"}), "Reading machines…").waitFor();
  }, async main => {
    const panel = main.getByRole("region", {name:"Registered machines"});
    await panel.getByText("Fixture outage").waitFor();
    await main.getByRole("heading", {name:"Compute", exact:true}).waitFor();
    await main.getByRole("tab", {name:/^Queue/}).waitFor();
    await panel.getByRole("button", {name:"Retry"}).click();
    await main.getByRole("link", {name:/Simulation Computer/}).waitFor();
  }, {fail:true});

  // Hardware opens on Status. Its machine list says it reads the machine reports while they are on the way.
  await hold(context, "hardware status", "#hardware", "/api/compute/state?part=machines", async main => {
    await main.getByRole("heading", {name:"Hardware", exact:true}).waitFor();
    await main.getByRole("tab", {name:"Status", selected:true}).waitFor();
    await main.getByRole("heading", {name:"Machines", exact:true}).waitFor();
    await loading(main, "Reading machine reports…").waitFor();
  }, async main => {
    await main.locator(".lab-row").filter({hasText:"Simulation Computer"}).first().waitFor();
  });
  // The library read feeds three tabs.
  await hold(context, "hardware library", "?view=library#hardware", "/api/hardware/library", async main => {
    await main.getByRole("heading", {name:"Hardware", exact:true}).waitFor();
    for (const tab of ["Status", "Library", "Devices", "Sources"]) await main.getByRole("tab", {name:new RegExp("^" + tab)}).waitFor();
    await main.getByText("Devices online", {exact:true}).waitFor();
    await main.getByRole("heading", {name:"Model format"}).waitFor();
    await main.getByRole("searchbox", {name:"Search hardware"}).waitFor();
    await loading(main, "Reading the library…").waitFor();
  }, async main => {
    await main.getByRole("progressbar").first().waitFor({state:"detached"});
    await main.getByRole("tab", {name:/^Library \d/}).waitFor();
  });
  await hold(context, "hardware devices", "?view=devices#hardware", "/api/hardware/library", async main => {
    const devices = main.getByRole("table");
    await main.getByRole("heading", {name:"Registered devices"}).waitFor();
    await devices.getByRole("columnheader", {name:"Observed by"}).waitFor();
    await loading(devices, "Reading registered devices…").waitFor();
    await main.getByRole("link", {name:"Open status"}).waitFor();
  }, async main => {
    await main.getByRole("progressbar").first().waitFor({state:"detached"});
  });
  await hold(context, "hardware sources", "?view=sources#hardware", "/api/hardware/library", async main => {
    await main.getByText("Lab uploads", {exact:true}).waitFor();
    await loading(main, "Reading linked sources…").waitFor();
    await main.getByText("Choose a linked library to browse its folders.").waitFor();
  }, async main => {
    await main.getByRole("progressbar").first().waitFor({state:"detached"});
  });

  // Devices and Sources read their own part of the library and never the whole of it, which reads every package.
  for (const [tab, label, row] of [["devices", "Reading registered devices…", "Observed by"], ["sources", "Reading linked sources…", "Lab uploads"]]) {
    await hold(context, "hardware " + tab + " part", "?view=" + tab + "#hardware", "/api/hardware/library?part=" + tab, async main => {
      await loading(main, label).waitFor();
      await main.getByText(row, {exact:true}).first().waitFor();
    }, async (main, page, reads) => {
      await loading(main, label).waitFor({state:"detached"});
      await main.getByRole("tab", {name:new RegExp("^Library \\d")}).waitFor();
      assert.equal(reads.some(url => url.pathname === "/api/hardware/library" && !url.searchParams.get("part")), false,
        "the " + tab + " tab read the whole library");
    });
    // Adding a model starts from the library and its sources, not from Devices.
    if (tab === "devices") continue;
    const dialog = main => main.getByRole("dialog", {name:"Add to the library"});
    await hold(context, "hardware " + tab + " add retry", "?view=" + tab + "#hardware",
      address => address.pathname === "/api/hardware/library" && !address.search, async main => {
        await main.getByRole("button", {name:"Add to library", exact:true}).click();
        await loading(dialog(main), "Reading the library…").waitFor();
      }, async main => {
        await dialog(main).getByRole("button", {name:"Retry", exact:true}).click();
        await dialog(main).getByRole("tab", {name:"Upload files"}).waitFor();
        await dialog(main).getByRole("button", {name:"Cancel"}).click();
        await dialog(main).waitFor({state:"detached"});
        await main.getByText(tab === "devices" ? "Registered devices" : row, {exact:true}).first().waitFor();
      }, {fail:true});
  }

  // Depth camera: the device settings decide whether the camera is read, not whether the page has a frame.
  await hold(context, "depth camera", "#depth", "/api/workcell/admission", async main => {
    await main.getByRole("heading", {name:"Depth camera", exact:true}).waitFor();
    for (const card of ["Color", "Aligned depth"]) await main.getByRole("region", {name:card}).getByText("Connecting to camera…").waitFor();
    await main.getByRole("columnheader", {name:"Optical frame"}).waitFor();
    await main.getByLabel("Loading calibration").waitFor();
  }, async main => {
    await main.getByRole("heading", {name:/Not monitored/}).or(main.getByRole("rowheader", {name:"color"}))
      .or(main.getByText(/Calibration unavailable/)).first().waitFor();
  });

  // Scene editor: the asset catalog feeds three panels, and the header's tools need none of it.
  await hold(context, "scene editor", "?studio=scene#simulation", "/api/scenes/catalog", async main => {
    await main.getByRole("heading", {name:"Scene editor", exact:true}).waitFor();
    for (const panel of ["Asset library", "Scene canvas", "Objects"])
      await loading(main.getByRole("region", {name:panel}), "Loading the scene library…").waitFor();
    await main.getByRole("searchbox", {name:"Search assets"}).waitFor();
    await main.getByLabel("Scene name", {exact:true}).waitFor();
    assert.ok(await main.getByRole("button", {name:"Grid", exact:true}).isDisabled());
  }, async main => {
    await loading(main, "Loading the scene library…").first().waitFor({state:"detached"});
  });
  await hold(context, "scene recordings", "?scope=scene#runs", "/api/scenes/runs", async main => {
    await loading(main, "Loading scene recordings…").waitFor();
    for (const name of ["Saved scene", "State / outcome", "Record"]) await main.getByRole("columnheader", {name, exact:true}).waitFor();
  }, async main => { await loading(main, "Loading scene recordings…").waitFor({state:"detached"}); });

  // World transfer opens as its own page before the scene library answers, and its steps are named before the experiment does.
  await hold(context, "world transfer", "?studio=scene#simulation", "/api/scenes/catalog", async (main, page) => {
    await main.getByRole("button", {name:"World transfer"}).click();
    const dialog = page.getByRole("region", {name:"World transfer"});
    await dialog.getByRole("combobox", {name:"Transfer experiment"}).waitFor();
    await loading(dialog, "Loading transfer settings…").waitFor();
  }, async (main, page) => {
    await loading(page.getByRole("region", {name:"World transfer"}), "Loading transfer settings…").waitFor({state:"detached"});
  });
  await hold(context, "world transfer catalog retry", "?studio=scene&transfer=open#simulation", "/api/scenes/catalog", async (main, page) => {
    await loading(page.getByRole("region", {name:"World transfer"}), "Loading transfer settings…").waitFor();
  }, async (main, page) => {
    const dialog = page.getByRole("region", {name:"World transfer"});
    await dialog.getByText("Fixture outage").waitFor();
    await dialog.getByRole("button", {name:"Retry"}).click();
    await dialog.getByText("Fixture outage").waitFor({state:"detached"});
    await loading(dialog, "Loading transfer settings…").waitFor({state:"detached"});
  }, {fail:true, status:400});
  await hold(context, "world transfer steps", "?studio=scene&transfer=open&worldExperiment=wt-0000#simulation", "/api/scenes/worlds/wt-0000", async (main, page) => {
    const dialog = page.getByRole("region", {name:"World transfer"});
    const steps = dialog.getByRole("navigation", {name:"Transfer steps"});
    for (const step of ["Capture", "Worlds", "Training", "Evaluation & handover"]) await steps.getByRole("button", {name:step, exact:true}).waitFor();
    await loading(dialog, "Opening transfer experiment…").waitFor();
  }, async (main, page) => {
    await loading(page.getByRole("region", {name:"World transfer"}), "Opening transfer experiment…").waitFor({state:"detached"});
  });
  // Studies: the catalog names the study; the runs table and the registry keep their headers while it is held.
  await hold(context, "studies", "#studies", "/api/studies/catalog", async main => {
    await main.getByRole("heading", {name:"Studies", exact:true}).waitFor();
    await loading(main, "Opening the study catalog…").waitFor();
    await main.getByRole("heading", {name:"Runs in this workspace"}).waitFor();
    const runs = main.getByRole("table", {name:"Study runs"});
    await runs.getByRole("columnheader", {name:"Outcome"}).waitFor();
    await loading(runs, "Reading the runs…").waitFor();
  }, async main => {
    await loading(main, "Opening the study catalog…").waitFor({state:"detached"});
  });
  await hold(context, "studies registry", "?view=registry#studies", "/api/studies/catalog", async main => {
    await main.getByRole("heading", {name:"Registered studies"}).waitFor();
    const registry = main.getByRole("table", {name:"Study registry"});
    await registry.getByRole("columnheader", {name:"Last saved"}).waitFor();
    await loading(registry, "Reading the registry…").waitFor();
  }, async main => {
    await loading(main, "Reading the registry…").waitFor({state:"detached"});
  });

  // Home: the widgets and their reads do not wait for the saved layout; only Customize does.
  await hold(context, "home", "#home", "/api/home/layout", async main => {
    await main.getByRole("heading", {name:"Home", exact:true}).waitFor();
    await main.locator(".home-section h2").first().waitFor();
    await main.locator(".home-widget h3").first().waitFor();
    await main.locator(".home-widget .home-body :not(.home-loading)").first().waitFor();
    assert.equal(await main.getByRole("button", {name:"Customize", exact:true}).count(), 0);
  }, async main => {
    await main.getByRole("button", {name:"Customize", exact:true}).waitFor();
  });

  // Home: the Machines widget reads the machines alone, so it answers while the queues are held,
  // and no widget reads the whole compute state.
  await hold(context, "home machines beside held jobs", "#home", "/api/compute/state?part=jobs", async main => {
    await main.getByRole("region", {name:"Running work", exact:true}).getByRole("columnheader", {name:"Job"}).waitFor();
    await main.getByRole("region", {name:"Machines", exact:true}).getByText("Simulation Computer").first().waitFor();
  }, async (main, page, reads) => {
    await main.getByRole("region", {name:"Running work", exact:true}).locator(".home-loading").waitFor({state:"detached"});
    assert.equal(reads.some(url => url.pathname === "/api/compute/state" && !url.searchParams.get("part")), false, "Home read the whole compute state");
  });

  // Integrations: each list shows its own loading state while its read is held.
  await hold(context, "integrations adapters", "#integrations", "/api/integrations/adapters", async main => {
    await loading(main, "Loading adapters…").waitFor();
  }, settledAll);
  await hold(context, "integrations imports", "?tab=hub#integrations", "/api/hub/imports", async main => {
    await main.getByRole("heading", {name:"Hugging Face imports"}).waitFor();
    await loading(main, "Loading imports…").waitFor();
  }, settledAll);
  // Handbook: the topic index says it is loading instead of staying blank.
  await hold(context, "handbook index", "#handbook", "/workbench/handbook/en/index.json", async main => {
    await main.getByRole("heading", {name:"User guide"}).waitFor();
    await loading(main.getByRole("navigation", {name:"Topics"}), "Loading guide…").waitFor();
  }, async main => { await main.getByRole("navigation", {name:"Topics"}).getByRole("heading").first().waitFor(); });
  // Settings: the node policy is on screen before the shared defaults answer, and the workspace defaults say they load.
  await hold(context, "settings node policy", "#home", "/api/research/settings", async (main, page) => {
    await openAccountItem(page, "Settings");
    const dialog = page.getByRole("dialog", {name:"Settings", exact:true});
    await dialog.getByRole("button", {name:"Gateway & nodes"}).click();
    await dialog.getByRole("region", {name:"Node reclamation"}).getByRole("heading", {name:"Research node idle policy"}).waitFor();
  }, async () => {});
  await hold(context, "settings workspace defaults", "#home", "/api/research/workspace-defaults", async (main, page) => {
    await openAccountItem(page, "Settings");
    const dialog = page.getByRole("dialog", {name:"Settings", exact:true});
    await dialog.getByRole("button", {name:"Research defaults"}).click();
    await loading(dialog.getByRole("region", {name:"Workspace training defaults"}), "Loading workspace defaults…").waitFor();
    assert.ok(await dialog.getByLabel("Workspace Epochs").isDisabled());
  }, async (main, page) => {
    await loading(page.getByRole("dialog", {name:"Settings", exact:true}), "Loading workspace defaults…").waitFor({state:"detached"});
  });
  // Simulation: before the run list answers, the output and telemetry panels say they load instead of asking for a run.
  await hold(context, "simulation runs", "#simulation", "/api/runs/library", async main => {
    await main.getByText("Loading runs…", {exact:true}).first().waitFor();
    await main.getByLabel("Selected run", {exact:true}).waitFor();
    await main.getByText("Run telemetry", {exact:true}).waitFor();
    assert.equal(await main.getByText("Select a run to view its output").count(), 0);
  }, async () => {});
  // Spatial: before the first monitor reading the arms and the camera are connecting, not silent or unavailable.
  // An earlier suite may take devices out of monitoring, so this page reads every device as monitored.
  const everyDeviceMonitored = page => page.route(address => address.pathname === "/api/workcell/admission", async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch(), policy = await response.json();
    for (const key of Object.keys(policy.devices ?? {})) policy.devices[key] = true;
    for (const instance of policy.instances ?? []) instance.enabled = true;
    await route.fulfill({response, json:policy});
  });
  await hold(context, "spatial connecting", "#spatial", "/api/monitor", async main => {
    await main.getByText("Connecting to camera…").first().waitFor();
    await main.getByText("Connecting…", {exact:true}).first().waitFor();
    assert.equal(await main.getByText("No feedback", {exact:true}).count(), 0);
    assert.equal(await main.getByText("Camera unavailable", {exact:true}).count(), 0);
  }, async () => {}, {before:everyDeviceMonitored});

  // Account & access: the directory fills the selected tab. Its table header is on screen first.
  await hold(context, "access accounts", "#access", "/api/admin/directory", async main => {
    await main.getByRole("heading", {name:"Account & access", exact:true}).waitFor();
    for (const tab of ["Accounts", "Teams", "Workspaces", "Resources", "Audit log"])
      await main.getByRole("navigation", {name:"Access sections"}).getByRole("button", {name:tab, exact:true}).waitFor();
    await main.getByRole("textbox", {name:"Search accounts"}).fill("test");
    assert.ok(await main.getByRole("button", {name:"Create account"}).isDisabled());
    const table = main.getByRole("table", {name:"Accounts"});
    await table.getByRole("columnheader", {name:"Status"}).waitFor();
    await loading(table, "Loading directory…").waitFor();
    // Resources has its own read and does not wait for the directory.
    await main.getByRole("button", {name:"Resources", exact:true}).click();
    await main.getByRole("table", {name:"Resources"}).getByRole("columnheader", {name:"Owner"}).waitFor();
    await loading(main, "Loading resources…").waitFor({state:"detached"});
    // The audit log has its own read too; only its account filter waits for the directory.
    await main.getByRole("button", {name:"Audit log", exact:true}).click();
    await main.getByRole("table", {name:"Audit log"}).getByRole("columnheader", {name:"Account"}).waitFor();
    await loading(main, "Loading audit log…").waitFor({state:"detached"});
  }, async main => {
    await main.getByRole("progressbar").first().waitFor({state:"detached"});
    await main.getByRole("table", {name:"Audit log"}).getByRole("columnheader", {name:"Account"}).waitFor();
  });
  await hold(context, "access resources", "#access", "/api/access/resources", async main => {
    await main.getByRole("button", {name:"Resources", exact:true}).click();
    const table = main.getByRole("table", {name:"Resources"});
    await table.getByRole("columnheader", {name:"Owner"}).waitFor();
    await loading(table, "Loading resources…").waitFor();
  }, async main => { await main.getByRole("progressbar").first().waitFor({state:"detached"}); });
  // Notifications: the list and the preferences are separate reads. Each pair of panels answers on its own.
  await hold(context, "notifications", "#notifications", "/api/notifications", async main => {
    await main.getByRole("heading", {name:"Notifications", exact:true}).waitFor();
    await main.getByRole("heading", {name:"Runs, machines and reviews"}).waitFor();
    await loading(main.getByRole("region", {name:"Notifications"}), "Loading notifications…").waitFor();
    await main.getByRole("switch", {name:"Quiet hours"}).waitFor();
  }, async main => {
    await loading(main, "Loading notifications…").waitFor({state:"detached"});
  });
  await hold(context, "notification preferences", "#notifications", "/api/notifications/preferences", async main => {
    for (const panel of ["Preferences", "Quiet hours"]) {
      const region = main.getByRole("region", {name:panel, exact:true});
      await region.getByRole("heading", {name:panel, exact:true}).waitFor();
      await loading(region, "Loading preferences…").waitFor();
    }
    await loading(main, "Loading notifications…").waitFor({state:"detached"});
  }, async main => {
    await main.getByRole("switch", {name:"Quiet hours"}).waitFor();
    assert.equal(await main.getByRole("progressbar").count(), 0);
  });
}

/** Cases for the arena fixture: Assistant settings, Model arena, Compare checkpoints, Benchmarks, Datasets and Training. */
async function arenaPages(context) {
  // Model arena: one read feeds every view. The header and its four tabs need none of it.
  const arenaShell = (title, label) => async main => {
    await main.getByRole("heading", {name:"Model arena", exact:true}).waitFor();
    const tabs = main.getByRole("navigation", {name:"Model arena"});
    for (const tab of ["Overview", "Leaderboards", "Compare", "Sources"]) await tabs.getByRole("link", {name:tab}).waitFor();
    await main.getByRole("link", {name:"Run in the lab"}).waitFor();
    await main.getByRole("heading", {name:title, exact:true}).waitFor();
    await loading(main, label).waitFor();
  };
  const settled = async main => { await main.getByRole("progressbar").first().waitFor({state:"detached"}); };
  // Assistant settings: the provider list heading is on screen and the instructions stay disabled until settings load.
  await hold(context, "assistant settings", "?view=settings#assistant", "/api/ra/settings", async main => {
    await loading(main, "Loading settings…").waitFor();
    await main.getByRole("heading", {name:"API providers"}).waitFor();
    assert.ok(await main.getByRole("textbox", {name:"Workspace instructions"}).isDisabled());
  }, settled);
  await hold(context, "arena overview", "#arena", "/api/arena", async main => {
    await arenaShell("Benchmark matrix", "Loading benchmark matrix…")(main);
    await main.getByRole("region", {name:"Summary"}).getByText("Columns shown").waitFor();
    await main.getByRole("table", {name:"Benchmark matrix"}).getByRole("columnheader", {name:/Model/}).first().waitFor();
    await main.getByRole("searchbox", {name:"Search models or publishers"}).fill("OpenVLA");
  }, async main => {
    await settled(main);
    assert.equal(await main.getByRole("searchbox", {name:"Search models or publishers"}).inputValue(), "OpenVLA");
  });
  await hold(context, "arena leaderboards", "?view=board#arena", "/api/arena", async (main, page) => {
    await arenaShell("Leaderboards", "Loading benchmark records…")(main);
    await main.getByRole("searchbox", {name:"Search models", exact:true}).fill("OpenLA");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
  }, async (main, page) => {
    await settled(main);
    const search = main.getByRole("searchbox", {name:"Search models", exact:true});
    assert.ok(await search.evaluate(el => el === document.activeElement), "The first leaderboard response keeps search focused");
    await page.keyboard.type("V");
    assert.equal(await search.inputValue(), "OpenVLA", "The caret stays at the insertion point as results load");
    assert.equal(new URL(page.url()).searchParams.get("q"), "OpenVLA");
  });
  await hold(context, "arena compare", "?view=compare#arena", "/api/arena", arenaShell("Compare models", "Loading benchmark records…"), settled);
  await hold(context, "arena sources", "?view=sources#arena", "/api/arena", arenaShell("Sources", "Loading benchmark records…"), settled);
  // The Sources view reads its own part of the arena and never the whole of it, which reads every imported board.
  await hold(context, "arena sources part", "?view=sources#arena", "/api/arena?part=sources", arenaShell("Sources", "Loading benchmark records…"),
    async (main, page, reads) => {
      await settled(main);
      assert.equal(reads.some(url => url.pathname === "/api/arena" && url.searchParams.get("part") !== "sources"), false,
        "the Sources view read the whole arena");
    });

  // Compare: the registry names the checkpoints. The four panels and their titles need none of it.
  await hold(context, "compare", "#compare", "/api/training/vla", async main => {
    await main.getByRole("heading", {name:"Compare checkpoints", exact:true}).waitFor();
    await main.getByRole("button", {name:"Copy link"}).waitFor();
    await main.getByRole("checkbox", {name:"Only differences"}).waitFor();
    for (const panel of ["Summary", "Results by task", "Configuration diff", "Same task, same start"]) {
      const region = main.getByRole("region", {name:panel, exact:true});
      await region.getByRole("heading", {name:panel, exact:true}).waitFor();
      await loading(region, "Loading comparison checkpoints…").waitFor();
    }
  }, settled);

  // Benchmarks: a failed first registry read keeps the cards and the matrix, and the matrix offers a retry.
  await hold(context, "benchmarks failure", "#benchmarks", "/api/training/vla", async main => {
    await main.getByRole("heading", {name:"Benchmarks", exact:true}).waitFor();
    await main.getByRole("columnheader", {name:"Checkpoint · policy"}).waitFor();
  }, async main => {
    const matrix = main.getByRole("heading", {name:"Task matrix"});
    await main.getByRole("button", {name:"Retry"}).click();
    await matrix.waitFor();
    await settled(main);
  }, {fail:true, status:400});

  // The data and training pages need the workspace defaults for forms and writes only: they mount, and their own
  // reads answer, while the defaults are still held.
  const defaults = "/api/research/workspace-defaults";
  // site.js names the research cadences the defaults answer with, so the first answer restarts no read.
  try {
    const page = await context.newPage();
    await page.goto(origin + "/workbench/#data");
    const published = await page.evaluate(() => window.dozoSite.research_ui);
    const {ui} = await (await context.request.get(origin + defaults)).json();
    await page.close();
    assert.deepEqual(published, ui, "site.js research cadences");
    checked.push("research cadences in site.js");
  } catch (error) {
    if (!process.env.PANEL_KEEP_GOING) throw error;
    failures.push(error.message.split("\n")[0]);
  }
  await hold(context, "datasets beside held defaults", "#data", defaults, async main => {
    await main.getByRole("heading", {name:"Datasets", exact:true}).waitFor();
    await main.getByRole("button", {name:"Check eligible runs"}).waitFor();
    await loading(main, "Loading datasets…").waitFor({state:"detached"});
  }, async () => {});
  await hold(context, "datasets", "#data", "/api/data/versions", async main => {
    await main.getByRole("heading", {name:"Datasets", exact:true}).waitFor();
    await main.getByRole("searchbox").first().waitFor();
    await loading(main, "Loading datasets…").waitFor();
  }, settled);
  await hold(context, "training overview beside held defaults", "#training", defaults, async main => {
    await main.getByRole("heading", {name:"Training", exact:true}).waitFor();
    await loading(main, "Loading training records…").waitFor({state:"detached"});
  }, async () => {});
  // Training overview: both run indexes decide the primary run. The tabs, the counters and the title of its curves wait for neither.
  await hold(context, "training overview", "#training", "/api/training/jobs", async main => {
    await main.getByRole("heading", {name:"Training", exact:true}).waitFor();
    await main.getByText("Training runs", {exact:true}).waitFor();
    const curves = main.getByRole("region", {name:"Training curves"});
    await curves.getByRole("heading", {name:"Training curves", exact:true}).waitFor();
    await loading(curves, "Loading training records…").waitFor();
  }, async main => { await loading(main, "Loading training records…").waitFor({state:"detached"}); });
  // Training overview and metrics: the run cards, the curves and the metric tree are on screen while the indexes load.
  await hold(context, "training runs", "#training", "/api/training/vla", async main => {
    await loading(main.getByRole("region", {name:"Primary run"}), "Loading training runs…").waitFor();
    await main.getByRole("region", {name:"Training curves"}).getByRole("heading", {name:"Training curves"}).waitFor();
  }, async main => { await loading(main, "Loading training runs…").waitFor({state:"detached"}); });
  // An old Metrics link opens the Training page, whose curves section holds the metrics explorer.
  await hold(context, "training metrics", "?view=metrics#training", "/api/training/vla", async main => {
    await main.getByRole("heading", {name:"Training", exact:true}).waitFor();
    await loading(main.getByRole("region", {name:"Training curves"}), "Loading training records…").waitFor();
  }, async main => {
    await loading(main, "Loading training runs…").waitFor({state:"detached"});
    await main.getByRole("navigation", {name:"Metric groups"}).waitFor();
    await main.getByRole("searchbox", {name:"Filter metrics"}).fill("loss");
  });
  // The launch form: its header, steps and summary are on screen while recipes and datasets load.
  await hold(context, "training launch", "?view=runs&launch=new#training", "/api/training/jobs", async main => {
    await main.getByRole("heading", {name:"New training run", exact:true}).waitFor();
    for (const step of ["Dataset version", "Recipe"])
      await loading(main.getByRole("region", {name:step, exact:true}), "Loading recipes and datasets…").waitFor();
    await main.getByRole("complementary", {name:"Summary"}).getByRole("heading", {name:"Summary"}).waitFor();
  }, async main => { await loading(main, "Loading recipes and datasets…").first().waitFor({state:"detached"}); });
  // Foundation models: the stage switch is on screen while the model catalog loads.
  await hold(context, "foundation models", "?view=foundation#training", "/api/training/vla", async main => {
    await main.getByRole("group", {name:"Training stage"}).waitFor();
    await loading(main, "Loading model catalog…").waitFor();
    await main.getByRole("heading", {name:"Run readiness"}).waitFor();
    for (const id of ["#foundation-model", "#foundation-dataset"]) assert.ok(await main.locator(id).isDisabled());
  }, async main => { await loading(main, "Loading model catalog…").waitFor({state:"detached"}); });
  await hold(context, "manage runs beside held defaults", "?view=runs#training", defaults, async main => {
    await main.getByRole("heading", {name:"Manage runs", exact:true}).waitFor();
    await main.getByText("Run library", {exact:true}).waitFor();
  }, async () => {});
  // Old Annotation and Augmentation links open Datasets. This fixture has no dataset version, so no version tab opens;
  // the simulation fixture's dataset pages check the tab of the newest version.
  for (const [name, hash, title] of [["annotation", "#annotation", "Annotation"], ["augmentation", "#augmentation", "Augmentation"]])
    await hold(context, name + " beside held defaults", hash, defaults, async main => {
      await main.getByRole("heading", {name:"Datasets", exact:true}).waitFor();
      await loading(main, "Loading datasets…").waitFor({state:"detached"});
      assert.equal(await main.getByRole("tab", {name:title, exact:true}).count(), 0);
    }, async () => {});
}

/** Cases for the simulation fixture: one dataset version and its Annotation and Augmentation tabs. */
async function datasetPages(context) {
  // The simulation fixture has just saved dataset versions through the workbench.
  const {versions} = await (await context.request.get(origin + "/api/data/versions")).json();
  const id = versions[0].id, link = "?version=" + encodeURIComponent(id);
  // One dataset version: the list names it and its counts. Its manifest fills the selected tab only.
  await hold(context, "dataset version", link + "#data", "/api/data/versions/" + id + "/manifest", async main => {
    await main.getByRole("heading", {name:versions[0].name, exact:true}).waitFor();
    await main.getByRole("button", {name:"Back to Datasets"}).waitFor();
    await main.getByRole("region", {name:"Version summary"}).getByText(versions[0].sample_count.toLocaleString(), {exact:true}).waitFor();
    for (const tab of ["Episodes", "Pairs", "Signals", "Sources", "Version changes", "Annotation", "Augmentation"]) await main.getByRole("tab", {name:tab}).waitFor();
    await loading(main.getByRole("region", {name:"Episodes", exact:true}), "Loading dataset version…").waitFor();
  }, async main => {
    await loading(main, "Loading dataset version…").waitFor({state:"detached"});
    await main.getByRole("article", {name:"Dataset details"}).getByRole("button", {name:"Version details"}).click();
    await main.getByRole("dialog", {name:"Version details"}).waitFor();
  });
  // Annotation and Augmentation are tabs of a version: a linked version is read beside the list of
  // versions, and an old link without a version waits on Datasets while the list decides which opens.
  const list = "/api/data/versions";
  await hold(context, "annotation of a linked version", link + "#annotation", list, async main => {
    await main.getByRole("region", {name:"Annotation", exact:true}).waitFor();
    await main.getByRole("complementary", {name:"Episode queue"}).waitFor();
    await loading(main, "Loading episodes…").waitFor({state:"detached"});
  }, async () => {});
  await hold(context, "annotation", "#annotation", list, async main => {
    await main.getByRole("heading", {name:"Datasets", exact:true}).waitFor();
  }, async main => {
    await main.getByRole("tab", {name:"Annotation", exact:true, selected:true}).waitFor();
    await loading(main, "Loading episodes…").waitFor({state:"detached"});
  });
  const noise = main => main.getByRole("switch", {name:"Gaussian noise"});
  const save = main => main.getByRole("button", {name:"Save recipe"});
  // The tab has its version from the version view, so only the defaults hold back a save.
  await hold(context, "augmentation beside the version list", link + "#augmentation", list, async main => {
    await main.getByRole("region", {name:"Preview"}).waitFor();
    await noise(main).click();
    await save(main).and(main.locator(":enabled")).waitFor();
  }, async () => {});
  await hold(context, "augmentation waiting for defaults", link + "#augmentation", "/api/research/workspace-defaults", async main => {
    await main.getByRole("region", {name:"Preview"}).waitFor();
    await noise(main).click();
    assert.equal(await save(main).isDisabled(), true);
  }, async main => { await save(main).and(main.locator(":enabled")).waitFor(); });
  await hold(context, "augmentation recipe", link + "#augmentation", list + "/" + id + "/augmentation", async main => {
    await main.getByRole("region", {name:"Preview"}).waitFor();
    assert.equal(await noise(main).isDisabled(), true);
    assert.equal(await save(main).isDisabled(), true);
  }, async main => {
    await noise(main).click();
    await save(main).and(main.locator(":enabled")).waitFor();
  });
  await hold(context, "augmentation", "#augmentation", list, async main => {
    await main.getByRole("heading", {name:"Datasets", exact:true}).waitFor();
  }, async main => {
    await main.getByRole("tab", {name:"Augmentation", exact:true, selected:true}).waitFor();
    await main.getByRole("complementary", {name:"Transforms"}).getByText("Trajectory", {exact:true}).waitFor();
    await main.getByText("Loading frames").waitFor({state:"detached"});
  });
}

/** Cases for the RSI fixture: one RSI line, missing and with its generations held. */
async function rsiPages(context) {
  // One RSI line: a single read feeds every panel. The line here does not exist, so the read ends as unavailable.
  await hold(context, "rsi line", "?line=line-0000#rsi", "/api/rsi/lines/line-0000", async main => {
    await main.getByRole("navigation", {name:"Breadcrumb"}).getByRole("link", {name:"RSI"}).waitFor();
    for (const panel of ["Current revision", "Generations", "Lineage", "History"]) {
      const region = main.getByRole("region", {name:panel, exact:true});
      await region.getByRole("heading", {name:panel, exact:true}).waitFor();
      await loading(region, "Opening the line…").waitFor();
    }
  }, async main => {
    await main.getByText("This line is unavailable in the selected workspace.").waitFor();
  });
  // The line's head and its generations are separate reads: with the generations held, the head, the settings
  // and the history are drawn and only the panels drawn from generations wait.
  const id = "rsi-line-" + "a".repeat(32), url = "/api/rsi/lines/" + id;
  const line = {id, workspace:"lab", title:"Held generations", plugin:"coin", plugin_digest:"0".repeat(64), profile_revision:"0".repeat(64),
    settings:{params:{}, credit:"uniform", proposer:"greedy", gate:"paired", gate_params:{}, approval:"auto", generations:3, seed:0,
      stream_key:0, ledger_cases:1, promotion_cases:1, library_cases:1},
    state:"paused", reason:null, generation:1, current:null, current_sha256:null, active_run:null, pending:null, next_verdict:null,
    code_revision:null, attempts:{}, created_by:"operator", created_at:"2026-01-01T00:00:00Z", request_id:null, n:2,
    history:[{at:"2026-01-01T00:00:00Z", by:"operator", action:"create", state:"queued", message:"Line started"}]};
  await hold(context, "rsi generations part", "?line=" + id + "#rsi", url + "?part=generations", async main => {
    await main.getByRole("heading", {name:"Held generations"}).waitFor();
    await main.getByRole("region", {name:"Settings", exact:true}).getByText("uniform").waitFor();
    for (const panel of ["Gain per generation", "Generations", "Credit", "Calibration"])
      await loading(main.getByRole("region", {name:panel, exact:true}), "Reading generations…").first().waitFor();
    assert.equal(await main.getByText("Opening the line…").count(), 0);
  }, async () => {}, {before: page => page.route(address => (address.pathname + address.search) === url + "?part=line",
    route => route.fulfill({json:{line, revisions:[], active_run:null, pending:null}}))});
}

try {
  const context = await browser.newContext({viewport:{width:1440, height:950}, reducedMotion:"reduce"});
  // The RSI and simulation fixtures serve without accounts.
  if (fixture !== "rsi" && fixture !== "sim") await signInFixture(context, origin);
  await ({arena:arenaPages, settings:settingsPages, rsi:rsiPages, sim:datasetPages})[fixture](context);
  console.log(JSON.stringify({panel_loading:checked}));
  if (failures.length) { console.log(JSON.stringify({panel_loading_failed:failures})); process.exitCode = 1; }
} finally { await browser.close(); }
