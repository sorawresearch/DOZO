// Compute: the gateway's own machine, adding a machine with the real agent, its GPU report, usage, placement rules, live detail, rename, pause,
// removal, and adding a configured workcell from its hint.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const hosts = JSON.parse(process.argv[2]);
const origin = hosts.research;
const browser = await chromium.launch({channel:"chrome", args:["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]});
try {
  const context = await browser.newContext({viewport:{width:1440, height:900}});
  await signInFixture(context, origin);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  // Start standalone, then reload with a named workcell before testing the edge preset.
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
  await page.goto(origin + "/workbench/#compute");
  await page.getByRole("heading", {name:"Compute", exact:true}).waitFor();
  await page.getByRole("link", {name:/Simulation Computer/}).waitFor();
  const grid = page.locator(".cp-grid");
  await grid.getByRole("button", {name:/Add a machine/}).waitFor();
  assert.equal(await grid.getByRole("button").count(), 1);
  assert.equal(await grid.locator(".cp-hint").count(), 0);
  assert.ok(await page.getByRole("navigation", {name:"Workspace", exact:true}).getByRole("link", {name:"Compute"}).isVisible());

  const stats = page.locator(".cp-stats");
  assert.equal(await stats.getByText("Reading jobs…", {exact:true}).count(), 2);
  assert.doesNotMatch(await stats.innerText(), /nothing running|the queue is empty/);
  jobsGate.resolve();
  const queueError = page.locator(".banner").filter({hasText:"Queue fixture outage"});
  await queueError.waitFor();
  assert.equal(await stats.getByText("Jobs unavailable", {exact:true}).count(), 2);
  const retryJobs = async (mode, banner = queueError) => {
    // Hold background polls too, so recovery cannot remove the button before the click.
    jobsGate = Promise.withResolvers();
    await banner.getByRole("button", {name:"Retry"}).click();
    jobsMode = mode;
    jobsGate.resolve();
  };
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
  await page.getByRole("button", {name:"Add a machine"}).first().click();
  const dialog = page.getByRole("dialog", {name:"Add a machine"});
  await dialog.getByLabel("Name").fill("RunPod pod");
  await dialog.getByRole("button", {name:"Cloud GPU pod"}).click();
  await dialog.getByRole("button", {name:"Create join command"}).click();
  const command = await dialog.locator(".cp-code").textContent();
  const code = command.match(/--join (dz_join_\S+)/)[1];
  assert.ok(command.startsWith(`curl -fsSL ${origin}/api/compute/agent.py`));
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
  await dialog.getByText("RunPod pod joined").waitFor({timeout:10000});
  await dialog.getByRole("button", {name:"Done"}).click();

  const card = page.getByRole("link", {name:/RunPod pod/});
  await card.waitFor();
  // The card can render before its first sample; wait for the reported values.
  await card.getByText(/2 × RTX 4090/).waitFor();
  await card.getByText("batch.worker").first().waitFor();
  assert.ok(await page.getByRole("region", {name:"Every GPU, now"}).getByText("batch.worker").first().isVisible());

  // Holding new jobs is global and reversible; running work continues.
  await page.getByRole("button", {name:"Hold new jobs"}).click();
  await page.getByRole("alert").or(page.locator(".banner")).getByText(/New jobs are held on every registered machine/).first().waitFor();
  await page.getByLabel("Notifications").getByRole("button", {name:"Dismiss", exact:true}).click();
  await page.getByRole("button", {name:"Release new jobs"}).click();
  await page.getByRole("button", {name:"Hold new jobs"}).waitFor();

  await page.getByRole("tab", {name:/Queue/}).click();
  await page.getByText("Last 12 hours").waitFor();
  await page.setViewportSize({width:1200, height:720});
  const launcher = page.locator(".ra-fab");
  await launcher.waitFor();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const queueRules = await page.locator(".cp-rules").boundingBox();
  assert.ok(queueRules.y + queueRules.height <= (await launcher.boundingBox()).y, "The last queue row can scroll above the assistant.");
  await page.setViewportSize({width:1440, height:900});

  // Usage: GPU-hours from the ledger by day, workspace and machine, and the same rows as CSV.
  await page.getByRole("tab", {name:/Usage/}).click();
  const perDay = page.getByRole("region", {name:"GPU-hours per day by workspace"});
  await perDay.getByRole("img", {name:"GPU-hours per day by workspace, 14 days"}).waitFor();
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
  await perDay.getByRole("img", {name:"GPU-hours per day by workspace, 30 days"}).waitFor();

  // Placement rules: the night window, scheduled kinds and per-machine reserve, saved against their revisions.
  await page.getByRole("tab", {name:"Placement rules"}).click();
  const night = page.getByRole("region", {name:"Night window"});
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
  page.once("dialog", d => d.dismiss());
  await page.getByRole("tab", {name:/Machines/}).click();
  assert.equal(await keep.inputValue(), "4");
  await saveRules.click();
  await page.getByText("Rules saved. RunPod pod keeps 4 GiB free per GPU.").waitFor();
  const saved = await (await context.request.get(origin + "/api/compute/state")).json();
  assert.equal(saved.config.night_window.start_hour, 19);
  assert.equal(saved.machines.find(m => m.id === machine).rules.keep_free_gb, 4);
  await page.getByLabel("Notifications").getByRole("button", {name:"Dismiss", exact:true}).click();
  const stale = await context.request.post(origin + "/api/compute/settings", {headers:{Origin:origin, "X-Workcell-Action":"compute"}, data:{revision:before.revision, scheduled:[]}});
  assert.equal(stale.status(), 409);

  // Polling should adopt changes to untouched resources and preserve the revisions of edited ones.
  const readState = async () => (await context.request.get(origin + "/api/compute/state")).json();
  const writeRules = async (path, data) => {
    const response = await context.request.post(origin + "/api/compute/" + path, {
      headers:{Origin:origin, "X-Workcell-Action":"compute"}, data,
    });
    assert.equal(response.status(),200, (await response.json()).error);
  };
  const changeReserve = async value => {
    const pod = (await readState()).machines.find(m => m.id === machine);
    await writeRules("machines", {action:"update", id:machine, revision:pod.revision, rules:{...pod.rules, keep_free_gb:value}});
  };
  const discard = page.getByRole("button", {name:"Discard", exact:true});
  const starts = night.getByRole("combobox", {name:"Starts"});
  const expectedReserve = value => page.waitForFunction(v => document.querySelector(".cp-keep")?.value === v, String(value));
  await expectedReserve(4);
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
  await reader.goto(origin + "/workbench/?view=rules#compute");
  await reader.getByText("Platform administrators change these rules.").waitFor();
  await reader.getByRole("region", {name:"Night window"}).getByText("19:00").waitFor();
  assert.equal(await reader.getByRole("button", {name:"Save rules"}).count(), 0);
  assert.equal(await reader.getByLabel("Keep free per GPU on RunPod pod, GiB").count(), 0);
  await reader.getByRole("tab", {name:/Usage/}).click();
  const own = reader.getByRole("region", {name:"By workspace and machine"});
  await own.getByRole("cell", {name:"workcell", exact:true}).waitFor();
  await own.getByText("your workspace only", {exact:false}).waitFor();
  assert.equal(await own.getByRole("cell", {name:"vision", exact:true}).count(), 0);
  assert.equal(await own.getByRole("cell", {name:"No workspace", exact:true}).count(), 0);
  const denied = await viewer.request.post(origin + "/api/compute/settings", {headers:{Origin:origin, "X-Workcell-Action":"compute", "X-Dozo-Workspace":"workcell"}, data:{revision:saved.config.revision, scheduled:[]}});
  assert.equal(denied.status(), 403);
  await reader.getByRole("link", {name:"Check recipe readiness"}).click();
  const recipes = reader.getByRole("dialog", {name:"Recipe catalog"});
  await recipes.getByText("Measured-state dynamics", {exact:true}).waitFor();
  assert.match(reader.url(), /\?view=runs&catalog=recipes#training$/);
  await reader.keyboard.press("Escape");
  await recipes.waitFor({state:"hidden"});
  assert.match(reader.url(), /\?view=runs#training$/);
  await reader.getByRole("group", {name:"Compute status"}).getByText("Read-only access").waitFor();
  assert.equal(await reader.getByRole("link", {name:"scene training"}).count(), 0);
  assert.ok(await reader.getByRole("button", {name:"New training job"}).isDisabled());
  await viewer.close();

  workcellConfigured = true;
  await page.goto(origin + `/workbench/?machine=${machine}#compute`);
  await page.getByRole("heading", {name:"RunPod pod", exact:true}).waitFor();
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
  await page.getByRole("button", {name:"Stop taking new jobs"}).click();
  await page.getByText("Not taking new jobs").first().waitFor();
  await page.getByRole("button", {name:"Remove", exact:true}).click();
  await page.getByRole("button", {name:"Confirm removal"}).click();
  await page.getByRole("link", {name:/Simulation Computer/}).waitFor();
  const after = await fetch(origin + "/api/compute/agent/heartbeat", {method:"POST", headers:{"Content-Type":"application/json", Authorization:"Bearer " + key}, body:JSON.stringify({sample:{}})});
  assert.equal(after.status, 401);

  // A configured workcell offers a preset until an edge device joins.
  await page.getByRole("button", {name:/Add Bench controller/}).click();
  const onboard = page.getByRole("dialog", {name:"Add a machine"});
  assert.equal(await onboard.getByLabel("Name").inputValue(), "Bench controller");
  assert.equal(await onboard.getByRole("button", {name:"Jetson or edge device"}).getAttribute("aria-pressed"), "true");
  await onboard.getByRole("button", {name:"Create join command"}).click();
  const jetsonCode = (await onboard.locator(".cp-code").textContent()).match(/--join (dz_join_\S+)/)[1];
  const jetsonKey = join(mkdtempSync(join(tmpdir(), "dozo-agent-")), "key.json");
  execFileSync("python3", [agent, "--server", origin, "--join", jetsonCode, "--key-file", jetsonKey, "--once", "--no-jobs"], {stdio:"pipe"});
  await onboard.getByText("Bench controller joined").waitFor({timeout:10000});
  await onboard.getByRole("button", {name:"Done"}).click();
  await page.getByRole("link", {name:/Bench controller.*Edge device/}).waitFor();
  assert.equal(await page.getByRole("button", {name:/Add Bench controller/}).count(), 0);
  assert.deepEqual(errors, []);
  console.log("Compute passed: own machine, agent join, GPU report, queue, hold, usage, placement rules, viewer scope, live detail, addresses, rename, health, pause, removal and the configured workcell.");
} finally {
  await browser.close();
}
