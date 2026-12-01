// Compute: the gateway's own machine, adding a machine with the real agent, its GPU report, detail, pause and removal.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  console.log("Compute passed: own machine, agent join, GPU report, queue, hold, detail, health, pause and removal.");
} finally {
  await browser.close();
}
