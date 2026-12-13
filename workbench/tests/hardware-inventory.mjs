// Operator flow: registering a device on Hardware → Devices, binding it first to a built-in arm
// stream and then to an external observation publisher, reading that publisher's samples on
// Integrations, and removing the device through the shared confirmation prompt.
//
// Setup: settings_fixture.py runs this suite (all suites, or --hardware-only) with its hosts JSON as
// argv[2]. The suite signs in as the fixture administrator, saves a gripper model through
// /api/admin/hardware so the registration dialog has one to offer, and includes the new device in
// /api/workcell/admission from the page before publishing a sample. No routes are stubbed. At the end
// it deletes its own model and restores the arm_B switch it found. DEVICE_SHOTS names a folder for
// optional screenshots of the hardware pages at three widths.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const hosts = JSON.parse(process.argv[2]);
assert.equal(new URL(hosts.research).hostname, "127.0.0.1");
const browser = await chromium.launch({channel:"chrome",args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
try {
  const context = await browser.newContext({viewport:{width:1440,height:900}});
  await signInFixture(context, hosts.research);
  const policyUrl = hosts.research + "/api/workcell/admission";
  const inventoryUrl = hosts.research + "/api/admin/hardware";
  const prior = await (await context.request.get(policyUrl)).json();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  /** The open dialog titled `name`. */
  const dlg = name => page.getByRole("dialog",{name, exact:true});
  /** The button labeled `text` inside the dialog titled `name`. */
  const button = (name, text) => dlg(name).getByRole("button",{name:text,exact:true});
  // Models come from the library. The registration dialog only needs one to exist.
  const model = await context.request.post(inventoryUrl, {headers:{Origin:hosts.research,"X-Workcell-Action":"access"},
    data:{action:"save_model",id:"lab-gripper",revision:null,name:"Precision gripper",manufacturer:"DOZO",category:"Gripper"}});
  assert.equal(model.status(), 200, await model.text());
  const myDevices = hosts.research + "/workbench/?view=devices#hardware";
  const table = () => page.getByRole("table");
  /** The test device's row in the Devices table. */
  const row = () => table().getByRole("row").filter({hasText:"Bench gripper"});
  await page.goto(myDevices);
  // One dialog from the Hardware page registers a device. Its button says what it does.
  await page.getByRole("button",{name:"Register device",exact:true}).click();
  await dlg("Register device").getByLabel("Inventory ID").fill("gripper-bench");
  await dlg("Register device").getByLabel("Device name").fill("Bench gripper");
  await dlg("Register device").getByLabel("Experiment role").fill("Precision grasp");
  assert.equal(await button("Register device","Save changes").count(), 0);
  await button("Register device","Register").click();
  // A device without an observation source is listed as registration only. Binding it to a built-in
  // stream gives it that stream's state.
  await row().getByText("Registration only",{exact:true}).waitFor();
  await page.reload();
  await row().getByRole("button",{name:"Edit",exact:true}).click();
  await dlg("Edit Bench gripper").getByRole("combobox",{name:"Observation source"}).click();
  await page.getByRole("option",{name:"Arm channel B feedback",exact:true}).click();
  // A unit on a built-in stream shares its switch, and the dialog says so before saving.
  await dlg("Edit Bench gripper").getByText(/shares the Arm channel B feedback stream/).waitFor();
  await button("Edit Bench gripper","Save").click();
  await row().getByText(/^(Not monitored|No signal|Stale|Unknown|Power unverified|Controller only|Online)$/).waitFor();
  // Status keeps the shared stream's name and says which registered unit uses it.
  await page.goto(hosts.research + "/workbench/?view=status#hardware");
  const armRow = page.locator(".lab-row").filter({hasText:"Arm channel B"});
  await armRow.getByText(/Registered as Bench gripper/).waitFor();
  // Rebinding to an external publisher starts it excluded; once included, its sample is accepted.
  await page.goto(myDevices);
  await row().getByRole("button",{name:"Edit",exact:true}).click();
  await dlg("Edit Bench gripper").getByRole("combobox",{name:"Observation source"}).click();
  await page.getByRole("option",{name:"External observation publisher",exact:true}).click();
  await dlg("Edit Bench gripper").getByLabel("Publisher source ID").fill("load-cell");
  await button("Edit Bench gripper","Save").click();
  await row().getByText("External publisher load-cell",{exact:true}).waitFor();
  const posted = await page.evaluate(async ()=>{
    const policy = await (await fetch("/api/workcell/admission")).json();
    const key = "instance:gripper-bench";
    if (policy.devices[key] !== false) throw Error("A new external binding must start excluded.");
    const saved = await fetch("/api/workcell/admission", {method:"POST",
      headers:{"Content-Type":"application/json","X-Workcell-Action":"device-admission"},
      body:JSON.stringify({revision:policy.revision,devices:{...policy.devices,[key]:true}})});
    if (!saved.ok) throw Error("Unable to include the external device.");
    const response=await fetch("/api/hardware/observations/gripper-bench", {method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify({source:"external:load-cell",
        sampled_at:Date.now()/1000,ttl_s:15,frame:"bench",measurements:{force:{unit:"N",value:[0,0,4.12]}}})});
    return response.status;
  });
  assert.equal(posted,200);
  // External publishers keep their readings on Integrations, which points back to Hardware status.
  await page.goto(hosts.research + "/workbench/#integrations");
  await page.getByRole("button",{name:"Hardware telemetry",exact:true}).click();
  const ext=page.getByRole("region",{name:"External observations"});
  await ext.getByRole("link",{name:"Hardware → Status"}).waitFor();
  await ext.locator("summary").filter({hasText:"Receiving samples"}).click();
  await ext.getByText("[0, 0, 4.12] N",{exact:true}).waitFor();
  if (process.env.DEVICE_SHOTS) {
    const dir = process.env.DEVICE_SHOTS;
    /**
     * Save a screenshot of one workbench address at 1440, 1280 and 390 px wide.
     * @param {string} name File name prefix; the width is appended.
     * @param {string} url Address relative to /workbench/.
     * @param {(width: number) => Promise<void>} [then] Step run before each capture, such as opening a dialog.
     */
    const shot = async (name, url, then) => {
      for (const [w, h] of [[1440, 900], [1280, 800], [390, 844]]) {
        await page.setViewportSize({width:w, height:h});
        await page.goto(hosts.research + "/workbench/" + url);
        await page.waitForTimeout(2500);
        if (then) await then(w);
        await page.screenshot({path: dir + "/" + name + "-" + w + ".png", fullPage: name !== "spatial"});
      }
    };
    await shot("hardware-status", "?view=status#hardware");
    await shot("my-devices", "?view=devices#hardware");
    await shot("register-dialog", "?view=devices#hardware", async () => {
      await page.getByRole("button",{name:"Register device",exact:true}).click(); await page.waitForTimeout(800); });
    await shot("remove-prompt", "?view=devices#hardware", async () => {
      await row().getByRole("button",{name:"Remove Bench gripper",exact:true}).click(); await page.waitForTimeout(400); });
    await shot("monitoring", "#monitoring");
    await shot("spatial", "#spatial");
    await shot("depth", "#depth");
    await shot("compute", "#compute");
    await shot("devices-popover", "#home", async w => {
      if (w < 720) return;
      await page.getByTitle("Hardware status",{exact:true}).click(); await page.waitForTimeout(500); });
    await shot("settings-devices", "#home", async w => {
      if (w < 720) return;
      await page.getByRole("button",{name:/^User menu/}).click();
      await page.getByRole("button",{name:"Settings",exact:true}).click();
      await page.getByRole("dialog",{name:"Settings"}).getByRole("button",{name:"Devices & access"}).click(); await page.waitForTimeout(800); });
    await page.setViewportSize({width:1440, height:900});
  }
  // Removal uses the shared confirmation prompt.
  await page.goto(myDevices);
  await row().getByRole("button",{name:"Remove Bench gripper",exact:true}).click();
  const prompt = page.getByRole("alertdialog",{name:"Remove Bench gripper?",exact:true});
  await prompt.getByText(/stays and returns|observation link are deleted/).waitFor();
  await prompt.getByRole("button",{name:"Cancel",exact:true}).click();
  await row().waitFor();
  await row().getByRole("button",{name:"Remove Bench gripper",exact:true}).click();
  await prompt.getByRole("button",{name:"Remove device",exact:true}).click();
  await row().waitFor({state:"detached"});
  // Rebinding automatically retires the old Arm B stream. Restore only the
  // test's own records and previous switch in the shared loopback fixture.
  const catalog = await (await context.request.get(inventoryUrl)).json();
  assert.equal(catalog.devices.some(row => row.id === "gripper-bench"), false);
  for (const [kind, record] of [
    ["model", catalog.models.find(row => row.id === "lab-gripper")],
  ]) {
    assert.ok(record);
    const removed = await context.request.post(inventoryUrl, {
      headers:{Origin:hosts.research,"X-Workcell-Action":"access"},
      data:{action:"remove_" + kind,id:record.id,revision:record.revision,confirmation:record.id},
    });
    assert.equal(removed.status(), 200, await removed.text());
  }
  const current = await (await context.request.get(policyUrl)).json();
  const restored = await context.request.post(policyUrl, {
    headers:{Origin:hosts.research,"X-Workcell-Action":"device-admission"},
    data:{revision:current.revision,changes:{arm_B:prior.devices.arm_B}},
  });
  assert.equal(restored.status(), 200, await restored.text());
  assert.deepEqual((await restored.json()).devices,prior.devices);
  assert.deepEqual(errors, []);
  console.log("Hardware inventory browser workflow passed.");
} finally {
  await browser.close();
}
