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
  const openInventory = async () => {
    await page.getByTitle("Device connections",{exact:true}).first().click();
    await page.getByRole("button",{name:"Hardware inventory",exact:true}).click();
  };
  const dlg = name => page.getByRole("dialog",{name, exact:true});
  const button = (name, text) => dlg(name).getByRole("button",{name:text,exact:true});
  await page.goto(hosts.research + "/workbench/#depth");
  await openInventory();
  await button("Hardware inventory","Register model").click();
  await dlg("Register model").getByLabel("Inventory ID").fill("lab-gripper");
  await dlg("Register model").getByLabel("Model name").fill("Precision gripper");
  await dlg("Register model").getByLabel("Manufacturer (optional)",{exact:true}).fill("DOZO");
  await dlg("Register model").getByRole("combobox",{name:"Category"}).click();
  await page.getByRole("option",{name:"Gripper",exact:true}).click();
  await button("Register model","Save changes").click();
  await button("Hardware inventory","Register device").click();
  await dlg("Register device").getByLabel("Inventory ID").fill("gripper-bench");
  await dlg("Register device").getByLabel("Device name").fill("Bench gripper");
  await dlg("Register device").getByLabel("Experiment role").fill("Precision grasp");
  await button("Register device","Save changes").click();
  await dlg("Hardware inventory").getByText("Registered",{exact:true}).waitFor();
  await page.reload();
  await openInventory();
  await dlg("Hardware inventory").getByText("Bench gripper",{exact:true}).waitFor();
  await button("Hardware inventory","Edit").click();
  await dlg("Edit device").getByRole("combobox",{name:"Observation source"}).click();
  await page.getByRole("option",{name:"Arm B feedback",exact:true}).click();
  await button("Edit device","Save changes").click();
  await dlg("Hardware inventory").getByText(/^(Not monitored|No signal|Stale)$/).waitFor();
  await button("Hardware inventory","Edit").click();
  await dlg("Edit device").getByRole("combobox",{name:"Observation source"}).click();
  await page.getByRole("option",{name:"External observation publisher",exact:true}).click();
  await dlg("Edit device").getByLabel("Publisher source ID").fill("load-cell");
  await button("Edit device","Save changes").click();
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
  await button("Hardware inventory","Observations").click();
  const ext=dlg("Hardware inventory").getByRole("region",{name:"External observations"});
  await ext.locator("summary").filter({hasText:"Receiving samples"}).click();
  await ext.getByText("[0, 0, 4.12] N",{exact:true}).waitFor();
  await page.reload(); await openInventory(); await button("Hardware inventory","Observations").click();
  await ext.locator("summary").click(); await ext.getByText("[0, 0, 4.12] N",{exact:true}).waitFor();
  await button("Hardware inventory","Models").click();
  await dlg("Hardware inventory").getByText("DOZO · Precision gripper",{exact:true}).waitFor();
  await button("Hardware inventory","USB discovery").click();
  await dlg("Hardware inventory").getByText(/USB scan|USB discovery is unavailable/).waitFor();
  // Rebinding automatically retires the old Arm B stream. Restore only the
  // test's own records and previous switch in the shared loopback fixture.
  const catalog = await (await context.request.get(inventoryUrl)).json();
  for (const [kind, record] of [
    ["device", catalog.devices.find(row => row.id === "gripper-bench")],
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
