// Compute: the gateway's own machine, adding a machine with the real agent, its GPU report, usage, placement rules, detail, pause and removal.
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
  await page.goto(origin + "/workbench/#compute");
  await page.getByRole("heading", {name:"Compute", exact:true}).waitFor();
  await page.getByRole("link", {name:/Simulation Computer/}).waitFor();
  assert.ok(await page.getByRole("navigation", {name:"Workspace", exact:true}).getByRole("link", {name:"Compute"}).isVisible());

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
    body:JSON.stringify({hardware:{hostname:"pod-7", gpus:[{index:0, name:"RTX 4090"}, {index:1, name:"RTX 4090"}], driver:"550.90", cuda:"12.4"},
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
  const keep = page.getByLabel("Keep free per GPU on RunPod pod, GB");
  await keep.fill("4");
  await page.locator(".cp-fit").getByText(/RunPod pod can take a GPU run of up to 5\.3 GB now/).waitFor();
  await night.getByRole("combobox", {name:"Starts"}).click();
  await page.getByRole("option", {name:"19:00"}).click();
  // Leaving with unsaved rules asks first; declining keeps the draft.
  page.once("dialog", d => d.dismiss());
  await page.getByRole("tab", {name:/Machines/}).click();
  assert.equal(await keep.inputValue(), "4");
  await saveRules.click();
  await page.getByText("Rules saved. RunPod pod keeps 4 GB free per GPU.").waitFor();
  const saved = await (await context.request.get(origin + "/api/compute/state")).json();
  assert.equal(saved.config.night_window.start_hour, 19);
  assert.equal(saved.machines.find(m => m.id === machine).rules.keep_free_gb, 4);
  await page.getByLabel("Notifications").getByRole("button", {name:"Dismiss", exact:true}).click();
  const stale = await context.request.post(origin + "/api/compute/settings", {headers:{Origin:origin, "X-Workcell-Action":"compute"}, data:{revision:before.revision, scheduled:[]}});
  assert.equal(stale.status(), 409);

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
  assert.equal(await reader.getByLabel("Keep free per GPU on RunPod pod, GB").count(), 0);
  await reader.getByRole("tab", {name:/Usage/}).click();
  const own = reader.getByRole("region", {name:"By workspace and machine"});
  await own.getByRole("cell", {name:"workcell", exact:true}).waitFor();
  await own.getByText("your workspace only", {exact:false}).waitFor();
  assert.equal(await own.getByRole("cell", {name:"vision", exact:true}).count(), 0);
  assert.equal(await own.getByRole("cell", {name:"No workspace", exact:true}).count(), 0);
  const denied = await viewer.request.post(origin + "/api/compute/settings", {headers:{Origin:origin, "X-Workcell-Action":"compute", "X-Dozo-Workspace":"workcell"}, data:{revision:saved.config.revision, scheduled:[]}});
  assert.equal(denied.status(), 403);
  await viewer.close();

  await page.goto(origin + `/workbench/?machine=${machine}#compute`);
  await page.getByRole("heading", {name:"RunPod pod", exact:true}).waitFor();
  await page.getByText("41822").waitFor();
  // The synthetic heartbeat names no agent version, so the health card asks for the current agent.
  await page.getByText(/only reports\. Download the agent again/).waitFor();
  await page.getByRole("button", {name:"Stop taking new jobs"}).click();
  await page.getByText("Not taking new jobs").first().waitFor();
  await page.getByRole("button", {name:"Remove", exact:true}).click();
  await page.getByRole("button", {name:"Confirm removal"}).click();
  await page.getByRole("link", {name:/Simulation Computer/}).waitFor();
  const after = await fetch(origin + "/api/compute/agent/heartbeat", {method:"POST", headers:{"Content-Type":"application/json", Authorization:"Bearer " + key}, body:JSON.stringify({sample:{}})});
  assert.equal(after.status, 401);
  assert.deepEqual(errors, []);
  console.log("Compute passed: own machine, agent join, GPU report, queue, hold, usage, placement rules, viewer scope, detail, health, pause and removal.");
} finally {
  await browser.close();
}
