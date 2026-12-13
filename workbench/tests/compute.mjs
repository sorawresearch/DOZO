// Compute: the gateway's own machine, adding a machine with the real agent, its GPU report, usage, placement rules, live detail, rename, pause,
// removal, and adding a configured workcell through the same dialog. Also the queue summary through a slow, failed and partial
// jobs read, holding new jobs, a workspace viewer's read-only view, and the shared time format following Settings → Time zone.
//
// Setup: settings_fixture.py runs this suite (all suites, or --compute-only) with its hosts JSON as argv[2] and seeds two weeks
// of GPU usage for the workcell and vision workspaces first. The suite signs in as the fixture administrator, stubs site.js
// (workcell devices and the workcell label) and the jobs and machines parts of /api/compute/state where it needs a fixed state,
// runs the real dozo/compute/agent.py with one-time join codes, posts synthetic heartbeats with the agent's key, and creates a
// disposable viewer account in the workcell workspace.
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";
import { openAccountItem } from "./account-menu.mjs";

const hosts = JSON.parse(process.argv[2]);
const origin = hosts.research;
const browser = await chromium.launch({channel:"chrome", args:["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]});
try {
  const context = await browser.newContext({viewport:{width:1440, height:900}});
  await signInFixture(context, origin);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  // Start standalone, then reload with a named workcell before testing the suggested edge name.
  let workcellConfigured = false;
  await page.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({response, body:await response.text() +
      `\nwindow.dozoSite.workcell_devices={workcell:${workcellConfigured},camera:false,arm_A:false,arm_B:false};
      window.dozoSite.labels.workcell="Bench controller";`});
  });
  // Machines can be ready while the independent jobs request is still pending.
  const jobsUrl = url => url.pathname === "/api/compute/state" && url.searchParams.get("part") === "jobs";
  let jobsGate = Promise.withResolvers(), jobsMode = "failure";
  await page.route(jobsUrl, async route => {
    await jobsGate.promise;
    if (jobsMode === "failure") return route.fulfill({status:503, json:{error:"Queue fixture outage"}});
    const jobs = jobsMode === "empty" ? [] : [{id:"fixture", kind:"Training", title:"Fixture training", state:"queued", requests:{gpus:1}}];
    await route.fulfill({json:{jobs, study_jobs_unavailable:jobsMode === "partial", processes:{}, can_manage:true, now:Date.now() / 1000}});
  });
  const machinesUrl = url => url.pathname === "/api/compute/state" && url.searchParams.get("part") === "machines";
  // A failed poll after leaving Compute must keep its newest reading, not the previous Hardware report.
  const handoff = await context.newPage();
  let report = "online";
  const slow = Promise.withResolvers();
  await handoff.route(machinesUrl, async route => {
    if (report === "delayed") {
      await slow.promise;
      return route.fulfill({ status: 503, json: { error: "Machine reports delayed" } });
    }
    const state = await (await route.fetch()).json();
    Object.assign(state.machines[0], { status: report, name: report === "online" ? "Old machine name" : "New machine name" });
    return route.fulfill({ json: state });
  });
  await handoff.goto(origin + "/workbench/?view=status#hardware");
  const machineRows = handoff.locator(".hw-status .lab-row");
  await machineRows.filter({ hasText: "Old machine name" }).waitFor();
  report = "paused";
  await handoff.getByRole("link", { name: "Open Compute" }).click();
  await handoff.locator(".cp-grid").getByText("New machine name", { exact: true }).waitFor();
  report = "delayed";
  await handoff.goBack();
  const latest = machineRows.filter({ hasText: "New machine name" });
  await latest.getByText("Not taking new jobs", { exact: true }).waitFor();
  slow.resolve();
  await latest.getByText("Stale", { exact: true }).waitFor();
  assert.equal(await machineRows.filter({ hasText: "Old machine name" }).count(), 0);
  await handoff.close();
  // Present the built-in machine as never having reported, as on a fresh gateway.
  const beforeReport = async route => {
    const response = await route.fetch(), state = await response.json();
    Object.assign(state.machines[0], {status:"offline", last_seen:null, sample:null});
    await route.fulfill({response, json:state});
  };
  await page.route(machinesUrl, beforeReport);
  // Compute opens on the Simulation Computer card with one Add a machine button and no other buttons in the grid.
  await page.goto(origin + "/workbench/#compute");
  await page.getByRole("heading", {name:"Compute", exact:true}).waitFor();
  await page.getByRole("link", {name:/Simulation Computer/}).waitFor();
  const grid = page.locator(".cp-grid");
  const add = page.getByRole("button", {name:"Add a machine", exact:true});
  assert.equal(await add.count(), 1);
  assert.equal(await grid.getByRole("button").count(), 0);
  /**
   * Assert that the machine cards fill each grid row edge to edge and none overflows horizontally.
   * @param {number[]} expectedRows Cards per row, top to bottom.
   */
  const checkCards = async expectedRows => {
    const layout = await grid.evaluate(el => {
      const box = el.getBoundingClientRect(), rows = new Map();
      let fits = true;
      for (const card of el.querySelectorAll(".cp-machine")) {
        const {top, left, right} = card.getBoundingClientRect();
        const row = rows.get(top) ?? [];
        row.push({left, right});
        rows.set(top, row);
        fits &&= card.scrollWidth <= card.clientWidth + 1;
      }
      return {rows:Array.from(rows.values(), row => row.length), fits,
        full:Array.from(rows.values()).every(row => Math.abs(row[0].left - box.left) <= 1 && Math.abs(row.at(-1).right - box.right) <= 1)};
    });
    assert.deepEqual(layout, {rows:expectedRows, fits:true, full:true});
  };
  await checkCards([1]);
  assert.equal(await page.locator(".cp-now").count(), 0, "A single machine already shows each GPU.");
  assert.ok(await page.getByRole("navigation", {name:"Workspace", exact:true}).getByRole("link", {name:"Compute"}).isVisible());

  // Before the first report the card waits instead of reporting a fault, and both job stats read
  // "Reading jobs…" rather than an empty queue while the jobs read is pending.
  const stats = page.locator(".cp-stats");
  await grid.getByText("Awaiting first report").waitFor();
  assert.doesNotMatch(await grid.innerText(), /Not answering|New jobs skip/);
  assert.doesNotMatch(await stats.innerText(), /0 \/ 0|not answering/);
  await page.unroute(machinesUrl, beforeReport);
  assert.equal(await stats.getByText("Reading jobs…", {exact:true}).count(), 2);
  assert.doesNotMatch(await stats.innerText(), /nothing running|the queue is empty/);
  // A failed jobs read shows the server's error in a banner with Retry, and both stats say the jobs are unavailable.
  jobsGate.resolve();
  const queueError = page.locator(".banner").filter({hasText:"Queue fixture outage"});
  await queueError.waitFor();
  assert.equal(await stats.getByText("Jobs unavailable", {exact:true}).count(), 2);
  /**
   * Click Retry on a banner and answer the jobs read that follows in the given mode.
   * @param {"failure" | "empty" | "partial" | "queued"} mode Answer for this and later jobs reads.
   * @param {import("playwright-core").Locator} [banner] The banner whose Retry is clicked.
   */
  const retryJobs = async (mode, banner = queueError) => {
    // Hold background polls too, so recovery cannot remove the button before the click.
    jobsGate = Promise.withResolvers();
    await banner.getByRole("button", {name:"Retry"}).click();
    jobsMode = mode;
    jobsGate.resolve();
  };
  // Recovery shows the next job. A read without study jobs says what it excludes. A later failure keeps
  // the last queue reading under the error, and an empty queue clears the banner.
  await retryJobs("queued");
  await stats.getByText("next: Fixture training").waitFor();
  jobsMode = "partial";
  const partial = page.locator(".banner").filter({hasText:"Study jobs are unavailable"});
  await partial.waitFor();
  assert.equal(await stats.getByText("Excludes study jobs").count(), 2);
  await page.getByRole("tab", {name:/Queue .*1 waiting/}).waitFor();
  await retryJobs("queued", partial);
  await partial.waitFor({state:"detached"});
  await stats.getByText("next: Fixture training").waitFor();
  jobsMode = "failure";
  await queueError.getByText(/Showing the last queue reading/).waitFor();
  assert.ok(await stats.getByText("next: Fixture training").isVisible());
  await retryJobs("empty");
  await stats.getByText("the queue is empty").waitFor();
  assert.ok(await stats.getByText("nothing running").isVisible());
  assert.equal(await queueError.count(), 0);
  await page.unroute(jobsUrl);

  // Add a machine: the dialog creates a one-time join command; the real agent joins with it.
  await add.click();
  const dialog = page.getByRole("dialog", {name:"Add a machine"});
  // The dialog asks for the work a machine takes, not a machine type. Without a configured workcell,
  // Edge inference leaves the name empty.
  assert.equal(await dialog.getByRole("combobox").count(), 0);
  assert.equal(await dialog.getByRole("button", {name:/Cloud GPU|Jetson|GPU server/}).count(), 0);
  await dialog.getByRole("button", {name:"Edge inference"}).click();
  assert.equal(await dialog.getByLabel("Name").inputValue(), "");
  await page.keyboard.press("Escape");
  await add.click();
  // Choosing a machine label keeps the default work, Training and Batch.
  await dialog.getByLabel("Name").fill("RunPod pod");
  const selectedWork = () => dialog.getByRole("group", {name:"Work", exact:true}).getByRole("button", {pressed:true}).allTextContents();
  assert.deepEqual(await selectedWork(), ["Training", "Batch"]);
  await dialog.getByText("Machine label and limits").click();
  await dialog.getByRole("combobox", {name:"Machine label"}).click();
  await dialog.getByRole("option", {name:"Cloud GPU pod"}).click();
  assert.deepEqual(await selectedWork(), ["Training", "Batch"]);
  await dialog.getByRole("button", {name:"Create join command"}).click();
  const command = await dialog.locator(".cp-code").textContent();
  const code = command.match(/--join (dz_join_\S+)/)[1];
  assert.ok(command.startsWith(`curl -fsSL ${origin}/api/compute/agent.py`));
  // Another registration must not be mistaken for the machine this administrator named.
  const otherName = "W".repeat(48);
  await page.route(machinesUrl, async route => {
    const response = await route.fetch(), state = await response.json();
    state.machines.push({...state.machines[0], id:"other", name:otherName, kind:"cloud", builtin:false, status:"paused",
      hardware:{hostname:"h".repeat(96), os:"R".repeat(96)}, last_seen:state.now,
      sample:{time:state.now, cpu_percent:0, disks:[], processes:[], gpus:[
        {index:0, util:0, memory_used:2**30, memory_total:8*2**30},
        {index:1, util:0, memory_used:2**30, memory_total:8*2**30, shared_memory:true},
        {index:2, util:null, memory_used:null, memory_total:null},
      ]}});
    await route.fulfill({json:state});
  });
  const other = grid.locator(".cp-machine").filter({hasText:otherName});
  await other.waitFor();
  assert.ok(await dialog.getByText("Waiting for the machine").isVisible());
  // The real agent joins once with the code and stores its machine ID and key in a temporary file.
  const keyFile = join(mkdtempSync(join(tmpdir(), "dozo-agent-")), "key.json");
  const agent = new URL("../../dozo/compute/agent.py", import.meta.url).pathname;
  execFileSync("python3", [agent, "--server", origin, "--join", code, "--key-file", keyFile, "--once"], {stdio:"pipe"});
  const {key, machine} = JSON.parse(readFileSync(keyFile, "utf8"));
  // A GPU report as a 2-GPU pod sends it, through the same heartbeat route the agent uses.
  const gpu = i => ({index:i, util:99, memory_used:14.7 * 2**30, memory_total:24 * 2**30, temperature:66, power:402, power_limit:450});
  const beat = await fetch(origin + "/api/compute/agent/heartbeat", {method:"POST", headers:{"Content-Type":"application/json", Authorization:"Bearer " + key},
    body:JSON.stringify({hardware:{hostname:"pod-7", gpus:[{index:0, name:"RTX 4090"}, {index:1, name:"RTX 4090"}], driver:"550.90", cuda:"12.4",
      interfaces:[{name:"eth0", mac:"02:42:AC:11:00:02", ips:["10.0.0.7", "100.64.0.7"]}]},
      sample:{cpu_percent:71, memory_used:88 * 2**30, memory_total:251 * 2**30, disks:[{path:"/", used:450 * 2**30, total:1000 * 2**30}], gpus:[gpu(0), gpu(1)],
        processes:[{pid:41822, gpu_index:0, memory_used:14.7 * 2**30, name:"python", label:"batch.worker"}]}})});
  assert.equal(beat.status, 200);
  // The open dialog notices the first report and links to the new machine.
  await dialog.getByText("RunPod pod is reporting").waitFor({timeout:10000});
  assert.ok(await dialog.getByRole("link", {name:machine, exact:true}).isVisible());
  await dialog.getByRole("button", {name:"Done"}).click();

  const card = page.getByRole("link", {name:/RunPod pod/});
  await card.waitFor();
  // The card can render before its first sample; wait for the reported values.
  await card.getByText(/2 × RTX 4090/).waitFor();
  await card.getByText("batch.worker").first().waitFor();
  // Utilization marks the pod Active. The other machine's GPUs read memory in use, idle and unknown,
  // and the busy-GPU stat matches the Every GPU, now list. The card keeps three facts and puts the
  // last report time in its head.
  assert.ok(await card.getByText("Active", {exact:true}).isVisible(), "Utilization alone is activity even without an attributed process.");
  assert.deepEqual(await other.locator(".cp-gpu-use .chip").allTextContents(), ["Memory in use", "Idle", "Usage unknown"]);
  const gpuList = page.locator(".cp-now");
  await gpuList.locator("summary").click();
  const busyCount = await gpuList.locator(".cp-gpu-use .busy").count();
  assert.ok(busyCount >= 2);
  assert.equal(await stats.locator(".cp-stat").first().locator(".mono").innerText(), `${busyCount} / ${await gpuList.locator(".cp-gpu").count()}`);
  await card.getByText(/Cloud GPU pod/).waitFor();
  assert.equal(await card.locator(".cp-fact").count(), 3);
  assert.equal(await card.locator(".cp-facts").getByText(/Last report/).count(), 0);
  assert.match(await card.locator(".cp-machine-head time").innerText(), /^Last report (just now|\d+ (s|min|h|d) ago)$/);
  await checkCards([2, 1]);
  assert.ok(await page.getByRole("region", {name:"Every GPU, now"}).getByText("batch.worker").first().isVisible());
  // On a phone each card takes a row, and a GPU row still fits memory, utilization, temperature and power.
  await page.setViewportSize({width: 320, height: 740});
  await checkCards([1, 1, 1]);
  const mobileGpu = card.locator(".cp-gpu").first();
  assert.ok(await mobileGpu.getByText("66°C").isVisible());
  assert.ok(await mobileGpu.getByText("402 W").isVisible());
  assert.ok(await mobileGpu.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
    el.querySelector(".cp-gpu-use").clientWidth >= 100), "GPU memory, utilization, temperature and power fit on phones");
  await page.setViewportSize({width: 1440, height: 900});
  await page.unroute(machinesUrl);
  await other.waitFor({state:"detached"});
  await checkCards([2]);

  // Holding new jobs is global and reversible; running work continues.
  await page.getByRole("button", {name:"Hold new jobs"}).click();
  await page.getByRole("alert").or(page.locator(".banner")).getByText(/New jobs are held on every registered machine/).first().waitFor();
  await page.getByLabel("Notifications").getByRole("button", {name:"Dismiss", exact:true}).click();
  await page.getByRole("button", {name:"Release new jobs"}).click();
  await page.getByRole("button", {name:"Hold new jobs"}).waitFor();
  await page.getByRole("status").filter({hasText:"Registered machines take new"}).getByRole("button", {name:"Dismiss"}).click();

  // The Queue tab charts the last 12 hours with a hover reading, and the last rules row stays clear of
  // the assistant button when scrolled to the end.
  await page.getByRole("tab", {name:/Queue/}).click();
  await page.getByText("Last 12 hours").waitFor();
  const tip = page.locator(".chart-inspector-reading");
  await page.locator(".cp-lane-track").first().hover();
  await tip.filter({hasText:"Mean GPU utilization"}).waitFor();
  await page.mouse.move(0, 0);
  await tip.waitFor({state:"detached"});
  // The Running filter keeps a starting job, as the tab's count does, and the selected job stays selected when a
  // poll reorders the list.
  const fixtureJobs = {
    starting:{id:"starting-fixture", kind:"Training", title:"Starting fixture", state:"starting", requests:{gpus:1}},
    waiting:{id:"waiting-fixture", kind:"Simulation", title:"Waiting fixture", state:"queued", position:1, requests:{gpus:1}},
  };
  let jobOrder = ["starting", "waiting"];
  const reordered = route => route.fulfill({json:{jobs:jobOrder.map(key => fixtureJobs[key]), processes:{}, can_manage:true,
    now:Date.now() / 1000}});
  await page.route(jobsUrl, reordered);
  await page.getByRole("tab", {name:"Queue 1 running · 1 waiting"}).waitFor();
  const jobRows = page.getByRole("table", {name:"Jobs"}).getByRole("row");
  const selectedJob = page.getByRole("complementary", {name:"Selected job"}).locator(".cp-panel-title");
  await jobRows.filter({hasText:"Waiting fixture"}).click();
  assert.equal(await selectedJob.innerText(), "Waiting fixture");
  jobOrder = ["waiting", "starting"];
  await jobRows.nth(1).filter({hasText:"Waiting fixture"}).waitFor();
  assert.equal(await selectedJob.innerText(), "Waiting fixture");
  const show = page.getByRole("group", {name:"Show"});
  await show.getByRole("button", {name:"Running"}).click();
  await jobRows.filter({hasText:"Starting fixture"}).waitFor();
  assert.equal(await jobRows.filter({hasText:"Waiting fixture"}).count(), 0);
  assert.equal(await selectedJob.innerText(), "Starting fixture");
  await show.getByRole("button", {name:"All"}).click();
  await page.unroute(jobsUrl, reordered);
  await page.setViewportSize({width:1200, height:720});
  const launcher = page.locator(".ra-fab");
  await launcher.waitFor();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const queueRules = await page.locator(".cp-rules").boundingBox();
  const toolbar = await launcher.boundingBox();
  assert.ok(queueRules.y >= toolbar.y + toolbar.height && queueRules.y + queueRules.height <= 720,
    "The last queue row is fully visible below the assistant.");
  await page.setViewportSize({width:1440, height:900});

  // Usage: GPU-hours from the ledger by day, workspace and machine, and the same rows as CSV.
  await page.getByRole("tab", {name:/Usage/}).click();
  const perDay = page.getByRole("region", {name:"GPU-hours allocated per day by workspace"});
  await perDay.getByRole("img", {name:"GPU-hours allocated per day by workspace, 14 days"}).waitFor();
  // The per-day reading follows the pointer, pins on click, steps with the arrow keys and closes with Escape.
  const usage = perDay.getByRole("img", {name:/GPU-hours allocated per day/});
  await usage.hover();
  await tip.filter({hasText:/\d{4}-\d{2}-\d{2} · [\d.]+ GPU-hours/}).waitFor();
  await usage.click();
  await page.mouse.move(0, 0);
  assert.match(await tip.innerText(), /^Pinned/);
  const selectedDay = await tip.innerText();
  await page.keyboard.press("ArrowRight");
  assert.notEqual(await tip.innerText(), selectedDay);
  await page.keyboard.press("Escape");
  await tip.waitFor({state:"detached"});
  // An administrator sees every workspace, unassigned use and the total; the CSV has the same rows.
  const byMachine = page.getByRole("region", {name:"By workspace and machine"});
  for (const name of ["workcell", "vision", "No workspace", "All workspaces"]) await byMachine.getByRole("cell", {name, exact:true}).waitFor();
  await byMachine.getByRole("columnheader", {name:"Simulation Computer"}).waitFor();
  await page.getByText("Held but idle").waitFor();
  const exported = await context.request.get(origin + await page.getByRole("link", {name:"Export CSV"}).getAttribute("href"));
  assert.equal(exported.status(), 200);
  const csv = await exported.text();
  assert.ok(csv.startsWith("date,workspace,machine,machine_name,gpu_hours"));
  assert.match(csv, /,workcell,simulation,Simulation Computer,\d/);
  await page.getByRole("button", {name:"30 days"}).click();
  await page.getByRole("tab", {name:"Usage 30 d"}).waitFor();
  await perDay.getByRole("img", {name:"GPU-hours allocated per day by workspace, 30 days"}).waitFor();

  // Placement rules: the night window, scheduled kinds and per-machine reserve, saved against their revisions.
  await page.getByRole("tab", {name:"Placement rules"}).click();
  // The night window reads in gateway time, and Save rules waits for an edit. A reserve edit shows the
  // largest GPU run the machine could take now.
  const night = page.getByRole("region", {name:"Night window"});
  await night.getByRole("img", {name:"Mon night window"}).hover();
  await tip.filter({hasText:/Mon \d\d:00 gateway time · (Inside|Outside) night window/}).waitFor();
  await night.getByText(/now (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d\d:\d\d · (inside|outside)/).waitFor();
  const saveRules = page.getByRole("button", {name:"Save rules"});
  assert.equal(await saveRules.isDisabled(), true);
  const before = (await (await context.request.get(origin + "/api/compute/state")).json()).config;
  const keep = page.getByLabel("Keep free per GPU on RunPod pod, GiB");
  await keep.fill("4");
  await page.locator(".cp-fit").getByText(/RunPod pod can take a GPU run of up to 5\.3 GiB now/).waitFor();
  await night.getByRole("combobox", {name:"Starts"}).click();
  await page.getByRole("option", {name:"19:00"}).click();
  // Leaving with unsaved rules asks first; declining keeps the draft.
  await page.getByRole("tab", {name:/Machines/}).click();
  await decideDraft(page, "Discard the unsaved placement rules?");
  assert.equal(await keep.inputValue(), "4");
  // Saving writes both changes; a write against the settings revision read before them is refused with 409.
  await saveRules.click();
  await page.getByText("Rules saved. RunPod pod keeps 4 GiB free per GPU.").waitFor();
  const saved = await (await context.request.get(origin + "/api/compute/state")).json();
  assert.equal(saved.config.night_window.start_hour, 19);
  assert.equal(saved.machines.find(m => m.id === machine).rules.keep_free_gb, 4);
  await page.getByLabel("Notifications").getByRole("button", {name:"Dismiss", exact:true}).click();
  const stale = await context.request.post(origin + "/api/compute/settings", {headers:{Origin:origin, "X-Workcell-Action":"compute"}, data:{revision:before.revision, scheduled:[]}});
  assert.equal(stale.status(), 409);

  // Polling should adopt changes to untouched resources and preserve the revisions of edited ones.
  /** Read the full /api/compute/state as the administrator. */
  const readState = async () => (await context.request.get(origin + "/api/compute/state")).json();
  /**
   * Write compute rules as the administrator from outside the page, as another tab would.
   * @param {"settings" | "machines"} path Endpoint under /api/compute/.
   * @param {object} data Request body, including the revision it replaces.
   */
  const writeRules = async (path, data) => {
    const response = await context.request.post(origin + "/api/compute/" + path, {
      headers:{Origin:origin, "X-Workcell-Action":"compute"}, data,
    });
    assert.equal(response.status(),200, (await response.json()).error);
  };
  /**
   * Change the pod's per-GPU reserve from outside the page at its current revision.
   * @param {number} value GiB to keep free per GPU.
   */
  const changeReserve = async value => {
    const pod = (await readState()).machines.find(m => m.id === machine);
    await writeRules("machines", {action:"update", id:machine, revision:pod.revision, rules:{...pod.rules, keep_free_gb:value}});
  };
  const discard = page.getByRole("button", {name:"Discard", exact:true});
  const starts = night.getByRole("combobox", {name:"Starts"});
  /** Wait until the page's reserve field shows `value` (GiB). */
  const expectedReserve = value => page.waitForFunction(v => document.querySelector(".cp-keep")?.value === v, String(value));
  await expectedReserve(4);
  // Record every compute write the page sends from here on.
  const writes = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().startsWith(origin + "/api/compute/")) writes.push(new URL(r.url()).pathname);
  });
  await keep.fill("5");
  // The global save committed but its response was lost. Reconcile it without dropping the machine edit.
  await starts.click();
  await page.getByRole("option", {name:"18:00"}).click();
  const nextPoll = page.waitForResponse(r => r.url().includes("/api/compute/state?part=machines") && r.ok());
  await writeRules("settings",{revision:saved.config.revision, night_window:{...saved.config.night_window,start_hour:18}});
  await nextPoll;
  await starts.getByText("18:00").waitFor();
  assert.equal(await keep.inputValue(),"5");
  await saveRules.click();
  await page.getByText("Rules saved. RunPod pod keeps 5 GiB free per GPU.").waitFor();
  await page.getByLabel("Notifications").getByRole("button", {name:"Dismiss", exact:true}).click();
  await expectedReserve(5);
  assert.deepEqual(writes,["/api/compute/machines"]);
  const untouched = (await readState()).config;
  assert.equal(untouched.night_window.start_hour,18);

  // A newer change to the machine being edited disables Save until Discard adopts it. The same holds for
  // the global rules. Neither conflict sends a write.
  await keep.fill("7");
  await changeReserve(8);
  await page.getByText(/The rules for RunPod pod changed/).waitFor();
  assert.equal(await keep.inputValue(),"7");
  assert.ok(await saveRules.isDisabled());
  await discard.click();
  await expectedReserve(8);
  await starts.click();
  await page.getByRole("option", {name:"21:00"}).click();
  await writeRules("settings",{revision:untouched.revision,night_window:saved.config.night_window});
  await page.getByText(/The global placement rules changed/).waitFor();
  await starts.getByText("21:00").waitFor();
  assert.ok(await saveRules.isDisabled());
  await discard.click();
  await starts.getByText("19:00").waitFor();
  assert.deepEqual(writes,["/api/compute/machines"]);

  // A workspace viewer reads its own usage and the rules, and cannot change them.
  const viewerName = "compute-viewer-" + randomBytes(4).toString("hex"), password = randomBytes(24).toString("hex");
  /** Post one change to /api/admin/directory as the administrator and return the directory it answers with. */
  const directory = async data => {
    const response = await context.request.post(origin + "/api/admin/directory", {headers:{Origin:origin, "X-Workcell-Action":"access"}, data});
    assert.equal(response.status(), 200, (await response.json()).error);
    return response.json();
  };
  if (!(await directory({action:"create_account", user:viewerName, password, admin:false})).workspaces.some(w => w.id === "workcell"))
    await directory({action:"create_workspace", id:"workcell", name:"Workcell"});
  await directory({action:"grant_workspace", id:"workcell", subject_type:"user", subject:viewerName, role:"viewer"});
  const viewer = await browser.newContext({viewport:{width:1440, height:900}});
  assert.equal((await viewer.request.post(origin + "/api/auth/login", {headers:{Origin:origin}, data:{user:viewerName, password}})).status(), 200);
  const reader = await viewer.newPage();
  reader.on("pageerror", e => errors.push(e.message));
  // The viewer sees the rules without editors, the machines without Add a machine, and Usage for its
  // own workspace only. The server refuses the viewer's rule write with 403.
  await reader.goto(origin + "/workbench/?view=rules#compute");
  await reader.getByText("Platform administrators change these rules.").waitFor();
  await reader.getByRole("region", {name:"Night window"}).getByText("19:00").waitFor();
  assert.equal(await reader.getByRole("button", {name:"Save rules"}).count(), 0);
  assert.equal(await reader.getByLabel("Keep free per GPU on RunPod pod, GiB").count(), 0);
  await reader.getByRole("tab", {name:/Machines/}).click();
  await reader.getByRole("link", {name:/RunPod pod/}).waitFor();
  assert.equal(await reader.getByRole("button", {name:"Add a machine"}).count(), 0);
  await reader.getByRole("tab", {name:/Usage/}).click();
  const own = reader.getByRole("region", {name:"By workspace and machine"});
  await own.getByRole("cell", {name:"workcell", exact:true}).waitFor();
  await own.getByText("your workspace only", {exact:false}).waitFor();
  assert.equal(await own.getByRole("cell", {name:"vision", exact:true}).count(), 0);
  assert.equal(await own.getByRole("cell", {name:"No workspace", exact:true}).count(), 0);
  const denied = await viewer.request.post(origin + "/api/compute/settings", {headers:{Origin:origin, "X-Workcell-Action":"compute", "X-Dozo-Workspace":"workcell"}, data:{revision:saved.config.revision, scheduled:[]}});
  assert.equal(denied.status(), 403);
  // Check recipe readiness opens the catalog dialog at its own Training address, and Escape returns to
  // the run list, where the viewer cannot start a training run.
  await reader.getByRole("link", {name:"Check recipe readiness"}).click();
  const recipes = reader.getByRole("dialog", {name:"Recipe catalog"});
  await recipes.getByText("Measured-state dynamics", {exact:true}).waitFor();
  assert.match(reader.url(), /\?view=runs&catalog=recipes#training$/);
  await reader.keyboard.press("Escape");
  await recipes.waitFor({state:"hidden"});
  assert.match(reader.url(), /\?view=runs#training$/);
  await reader.getByRole("group", {name:"Compute status"}).getByText("Read-only access").waitFor();
  assert.equal(await reader.getByRole("link", {name:"scene training"}).count(), 0);
  assert.ok(await reader.getByRole("button", {name:"New training run"}).isDisabled());
  await viewer.close();

  // Reload with a configured workcell on the pod's detail address: facts, last report, the time zone
  // preference, and actions that fit on a phone.
  workcellConfigured = true;
  await page.goto(origin + `/workbench/?machine=${machine}#compute`);
  await page.getByRole("heading", {name:"RunPod pod", exact:true}).waitFor();
  assert.equal(await page.locator(".cp-detail .cp-fact").count(), 3);
  assert.equal(await page.locator(".cp-detail").getByText(/Last report/).count(), 1);
  await checkTimeZone(page);
  await page.setViewportSize({width:320, height:740});
  assert.ok(await page.locator(".cp-machine-actions").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.setViewportSize({width:1440, height:900});
  await page.getByText("41822").waitFor();
  // The synthetic heartbeat names no agent version, so the health card asks for the current agent.
  await page.getByText(/only reports\. Download the agent again/).waitFor();
  // Each chart heads with the latest reading of each series and labels its scale.
  const chart = title => page.locator(".cp-chart", { hasText: title });
  await chart("GPU utilization").getByText("99 %").first().waitFor();
  await chart("GPU memory").getByText("14.7 of 24.0 GiB").first().waitFor();
  await chart("Temperature").getByText("66 °C").first().waitFor();
  await chart("CPU").getByText("71 %").waitFor();
  await chart("CPU").getByText("100", { exact: true }).waitFor();
  assert.equal(await page.getByText(/\d GB\b/).count(), 0);
  // Addresses are attributes of the machine; its ID stays the registry's.
  await page.getByText("eth0 · 10.0.0.7 · 100.64.0.7 · 02:42:ac:11:00:02").waitFor();
  // The live charts draw every report and read again each report interval; a fraction of a percent keeps its decimal.
  const cpuPoints = async () => ((await chart("CPU").locator("svg path").getAttribute("d", {timeout:1000}).catch(() => null)) ?? "").split("L").length;
  const drawn = await cpuPoints();
  const idle = await fetch(origin + "/api/compute/agent/heartbeat", {method:"POST", headers:{"Content-Type":"application/json", Authorization:"Bearer " + key},
    body:JSON.stringify({sample:{cpu_percent:0.4, memory_used:88 * 2**30, memory_total:251 * 2**30, gpus:[gpu(0), gpu(1)], processes:[]}})});
  assert.equal(idle.status, 200);
  await chart("CPU").getByText("0.4 %").waitFor();
  for (let i = 0; i < 40 && await cpuPoints() <= drawn; i++) await page.waitForTimeout(250);
  assert.ok(await cpuPoints() > drawn, "the CPU chart did not draw the new report");
  const cpu = chart("CPU").getByRole("img", {name:"CPU"});
  await cpu.hover();
  await tip.filter({hasText:"CPU"}).waitFor();
  await cpu.press("End");
  await tip.filter({hasText:"CPU 0.4 %"}).waitFor();
  await cpu.press("ArrowLeft");
  await tip.filter({hasText:"CPU 71 %"}).waitFor();
  await cpu.press("Escape");
  await tip.waitFor({state:"detached"});
  await page.locator(".cp-fact", {hasText:"CPU"}).getByText("0.4%").waitFor();
  await page.getByRole("button", {name:"Last day"}).click();
  await chart("CPU").locator("svg, .cp-chart-empty").first().waitFor();
  await page.getByRole("button", {name:"Live"}).click();
  // The detail card has a separate editor and must also retain its starting revision.
  const rulesCard = page.locator("section.cp-side", {hasText:"What this machine is for"});
  await rulesCard.getByRole("button", {name:"Batch",exact:true}).click();
  await changeReserve(9);
  await rulesCard.getByText(/This machine changed/).waitFor();
  assert.ok(await rulesCard.getByRole("button",{name:"Save rules"}).isDisabled());
  await discard.click();
  await rulesCard.getByText("9 GiB",{exact:true}).waitFor();
  // An administrator renames the machine; a save from an older revision is refused.
  const revision = (await (await context.request.get(origin + "/api/compute/state")).json()).machines.find(m => m.id === machine).revision;
  await page.getByRole("button", {name:"Rename"}).click();
  const renaming = page.getByRole("dialog", {name:"Rename RunPod pod"});
  await renaming.getByLabel("Name").fill("RunPod 4090 pod");
  await renaming.getByRole("button", {name:"Rename"}).click();
  await page.getByRole("heading", {name:"RunPod 4090 pod", exact:true}).waitFor();
  await page.getByText(machine, {exact:true}).waitFor();
  const late = await context.request.post(origin + "/api/compute/machines", {headers:{Origin:origin, "X-Workcell-Action":"compute"}, data:{action:"update", id:machine, revision, name:"Old tab"}});
  assert.equal(late.status(), 409);
  // Stop taking new jobs pauses the machine. Removal returns to the list and revokes the agent's key.
  await page.getByRole("button", {name:"Stop taking new jobs"}).click();
  await page.locator("main").getByText("Not taking new jobs").first().waitFor();
  await page.getByRole("button", {name:"Remove", exact:true}).click();
  await page.getByRole("button", {name:"Confirm removal"}).click();
  await page.getByRole("link", {name:/Simulation Computer/}).waitFor();
  const after = await fetch(origin + "/api/compute/agent/heartbeat", {method:"POST", headers:{"Content-Type":"application/json", Authorization:"Bearer " + key}, body:JSON.stringify({sample:{}})});
  assert.equal(after.status, 401);

  // A configured workcell uses the same button and dialog. Edge inference can prefill an untouched name.
  assert.equal(await page.getByRole("button", {name:/Add Bench controller/}).count(), 0);
  assert.equal(await add.count(), 1);
  await add.click();
  assert.equal(await dialog.getByLabel("Name").inputValue(), "");
  await dialog.getByRole("button", {name:"Edge inference"}).click();
  assert.equal(await dialog.getByLabel("Name").inputValue(), "Bench controller");
  assert.deepEqual(await selectedWork(), ["Edge inference"]);
  await dialog.getByLabel("Name").press("Enter");
  const jetsonCode = (await dialog.locator(".cp-code").textContent()).match(/--join (dz_join_\S+)/)[1];
  const jetsonKey = join(mkdtempSync(join(tmpdir(), "dozo-agent-")), "key.json");
  execFileSync("python3", [agent, "--server", origin, "--join", jetsonCode, "--key-file", jetsonKey, "--once", "--no-jobs"], {stdio:"pipe"});
  await dialog.getByText("Bench controller is reporting").waitFor({timeout:10000});
  await dialog.getByRole("button", {name:"Done"}).click();
  await page.getByRole("link", {name:/Bench controller.*Edge device/}).waitFor();
  assert.deepEqual((await readState()).machines.find(m => m.name === "Bench controller").rules.accepts, ["edge"]);
  // Once an edge machine is registered, Edge inference no longer suggests the workcell's name.
  await add.click();
  await dialog.getByRole("button", {name:"Edge inference"}).click();
  assert.equal(await dialog.getByLabel("Name").inputValue(), "");
  await page.keyboard.press("Escape");
  assert.deepEqual(errors, []);
  console.log("Compute passed: one time format following Settings → Time zone, own machine, agent join, GPU report, queue, hold, usage, placement rules, viewer scope, live detail, addresses, rename, health, pause, removal and the configured workcell.");
} finally {
  await browser.close();
}

/**
 * Two pages write times as 2026-12-13 10:24 UTC. Settings → Time zone → Local drops the suffix in place, in both tabs.
 * Checks the machine detail's Added time and the first time in the Accounts table (opened in a second tab): each carries
 * its instant in `datetime` and the full time with seconds in its title. Switches to Local and back to UTC through the
 * avatar menu's Settings, and asserts that the page under Settings did not reload.
 * @param {import("playwright-core").Page} page A page on a machine detail of Compute, signed in as an administrator.
 */
async function checkTimeZone(page) {
  const utc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/, local = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
  const added = page.locator(".cp-dl > div").filter({has: page.locator("dt", {hasText: /^Added$/})}).locator("time");
  const access = await page.context().newPage();
  await access.goto(origin + "/workbench/#access");
  const signedIn = access.locator("table[aria-label=Accounts] time").first();
  for (const time of [added, signedIn]) {
    assert.match(await time.innerText(), utc);
    assert.ok(!Number.isNaN(Date.parse(await time.getAttribute("datetime"))), "every shown time carries its instant");
    assert.match(await time.getAttribute("title"), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
  }
  const loaded = await page.evaluate(() => performance.timeOrigin);
  const settings = page.getByRole("dialog", {name: "Settings", exact: true});
  /** Save a Time zone choice ("Local" or "UTC") in Settings → Preferences and close the dialog. */
  const choose = async zone => {
    await openAccountItem(page, "Settings");
    await settings.getByRole("button", {name: "Preferences"}).click();
    await settings.getByText("Applies to every time in the workbench").waitFor();
    await settings.getByRole("group", {name: "Time zone"}).getByRole("button", {name: zone, exact: true}).click();
    await settings.getByRole("button", {name: "Save changes"}).click();
    await page.waitForFunction(clock => JSON.parse(localStorage.getItem("dozo.preferences")).clock === clock, zone.toLowerCase());
    await settings.getByRole("button", {name: "Close", exact: true}).last().click();
    await settings.waitFor({state: "hidden"});
  };
  /** Wait until the tab's first checked time matches the pattern. */
  const reads = (tab, pattern) => tab.waitForFunction(([selector, source]) =>
    new RegExp(source).test(document.querySelector(selector)?.textContent ?? ""), [tab === page ? ".cp-side .cp-dl time" : "table[aria-label=Accounts] time", pattern.source]);
  await choose("Local");
  // The page under Settings and the other tab follow the saved choice without a reload.
  await reads(page, local);
  await reads(access, local);
  assert.match(await added.innerText(), local);
  assert.match(await signedIn.innerText(), local);
  assert.equal(await page.evaluate(() => performance.timeOrigin), loaded, "the page did not reload");
  await choose("UTC");
  await reads(page, utc);
  await reads(access, utc);
  await access.close();
}
