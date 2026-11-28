// Exercise registration, two views, two articulated instances, an unplaced sensor and a push publisher.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {chromium} from "playwright-core";
import {signInFixture} from "./gateway-login.mjs";

const {research:origin} = JSON.parse(process.argv[2]);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({channel:"chrome", args:["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]});
try {
  const context = await browser.newContext({viewport:{width:1440,height:960}});
  await signInFixture(context, origin);
  const page = await context.newPage();
  const map = await context.newPage();
  const errors = [];
  for (const tab of [page,map]) tab.on("pageerror", e => errors.push(e.message));
  const read = async path => {
    const r = await context.request.get(origin+path); assert.equal(r.status(),200); return r.json();
  };
  async function write(path, action, data, type="application/json", expected=200) {
    const r = await context.request.post(origin+path, {headers:{Origin:origin, "X-Workcell-Action":action, "Content-Type":type}, data});
    assert.equal(r.status(),expected, await r.text());
    if (expected === 200) return r.json();
  }
  const registry = "/api/hardware/library", policy = "/api/workcell/admission";
  const acquired = "/api/hardware/instances";
  async function model(id, name, category, file) {
    const pkg = await write(registry+"/packages", "hardware-library", await readFile(file),"application/zip");
    await write(registry,"hardware-library",{action:"save_entry", id, name, manufacturer:"DOZO fixture", category, revision:null, package:pkg.id});
    return pkg.id;
  }
  const armPackage = await model("fixture-roarm", "Fixture RoArm", "Robot arm", process.env.DOZO_HARDWARE_ARCHIVE);
  const sensorPackage = await model("fixture-sensor", "Fixture sensor", "Sensor", process.env.DOZO_SENSOR_ARCHIVE);
  const base = await read(policy);
  await write(policy,"device-admission",{revision:base.revision, devices:{...base.devices, workcell:true, arm_A:false, arm_B:false}});
  const arms = [["arm_A","fixture-right",0.15],["arm_B","fixture-left",-0.15]];
  for (const [observation,id,x] of arms) {
    const previous = (await read("/api/admin/hardware")).devices.find(d => d.observation === observation);
    if (previous) await write("/api/admin/hardware","access",{action:"remove_device",id:previous.id,revision:previous.revision,confirmation:previous.id});
    await write("/api/admin/hardware","access",{action:"save_device", id, name:id, model_id:"fixture-roarm", role:"Manipulator", interface:"Serial", identifier:"", observation, revision:null,
      placement:{frame:"workcell",position_m:[x,0,0],quaternion_xyzw:[0,0,0,1]}});
  }
  await page.goto(origin+"/workbench/?view=devices#hardware");
  const buttons = (tab,id) => tab.getByRole("switch",{name:"Include "+id,exact:true});
  const marker = (id,props) => map.locator('[data-device="'+id+'"]'+Object.entries(props).map(([k,v])=>'[data-'+k+'="'+v+'"]').join(""));
  const id = "fixture-sensor-01", name = "Desk force sensor";
  await page.getByRole("button",{name:"Manage inventory"}).click();
  const dialog = title => page.getByRole("dialog",{name:title,exact:true});
  await dialog("Hardware inventory").getByRole("button",{name:"Register device",exact:true}).click();
  const form = dialog("Register device");
  async function choose(dialog, label, value) {
    await dialog.getByRole("combobox",{name:label,exact:true}).click();
    await page.getByRole("option",{name:value,exact:true}).click();
  }
  await form.getByLabel("Inventory ID").fill(id);
  await form.getByLabel("Device name").fill(name);
  await form.getByLabel("Experiment role").fill("Force measurement");
  await choose(form,"Hardware model","DOZO fixture · Fixture sensor");
  await choose(form,"Observation source","External observation publisher");
  await form.getByLabel("Publisher source ID").fill("fixture-force");
  await form.getByRole("button",{name:"Save changes",exact:true}).click();
  await dialog("Hardware inventory").getByText(name,{exact:true}).waitFor();
  await dialog("Hardware inventory").getByRole("button",{name:"Close",exact:true}).first().click();
  await buttons(page,name).waitFor();
  for (const label of ["fixture-right","fixture-left", name]) assert.equal(await buttons(page,label).isChecked(),false);
  const push = (expected,ttl=5) => write("/api/hardware/observations/"+id,"hardware-observations",{
    source:"external:fixture-force",sampled_at:Date.now()/1000, ttl_s:ttl, frame:"load-cell", measurements:{force:{value:3.4,unit:"N"}}},"application/json",expected);
  await push(409);
  await map.goto(origin+"/workbench/#spatial");
  await map.getByRole("group",{name:"Devices on the spatial map"}).waitFor();
  await marker("fixture-left",{}).waitFor({state:"detached"});
  await buttons(page,"fixture-right").click();
  const discard = page.waitForEvent("dialog").then(d => d.dismiss());
  await page.getByRole("tab",{name:/Sources/}).click();
  await discard;
  assert.equal(await buttons(page,"fixture-right").isChecked(),true);
  await buttons(page,name).click();
  const save = async (tab,button) => {
    const [r] = await Promise.all([tab.waitForResponse(r => r.url()===origin+policy && r.request().method()==="POST"),button.click()]);
    assert.equal(r.status(),200);
  };
  await save(page,page.getByRole("button",{name:"Save",exact:true}));
  const row = page.getByRole("row").filter({hasText:name});
  await marker("fixture-right",{package:armPackage,rendered:true}).waitFor();
  await marker(id,{located:false}).getByText("Position unknown",{exact:false}).waitFor();
  await push(200,8);
  await row.getByText("Online",{exact:true}).waitFor();
  await row.getByText("Stale",{exact:true}).waitFor();
  await page.getByRole("button",{name:"Manage inventory"}).click();
  await dialog("Hardware inventory").locator(".hardware-row").filter({hasText:name}).getByRole("button",{name:"Edit"}).click();
  const edit = dialog("Edit device");
  await edit.getByLabel("Known workcell placement").check();
  await edit.getByLabel("Position x y z (metres)").fill("0.1 0.2 0.3");
  await edit.getByLabel("Orientation x y z w (unit quaternion)").fill("0 0 0 1");
  await edit.getByRole("button",{name:"Save changes",exact:true}).click();
  await dialog("Hardware inventory").getByRole("button",{name:"Close",exact:true}).first().click();
  await push(200,30);
  await marker(id,{package:sensorPackage,located:true,rendered:true}).waitFor();
  const canvas = await map.getByLabel("Interactive workcell scene").elementHandle();
  await map.getByTitle("Device connections",{exact:true}).click();
  await map.getByRole("button",{name:"Device participation",exact:true}).click();
  const settings = map.getByRole("dialog",{name:"Settings",exact:true});
  await buttons(settings,"fixture-left").click();
  await buttons(settings,"fixture-right").click();
  await save(map,settings.getByRole("button",{name:"Save changes",exact:true}));
  await settings.getByText("All changes saved",{exact:true}).waitFor();
  await settings.getByRole("button",{name:"Close",exact:true}).last().click();
  await marker("fixture-left",{package:armPackage,rendered:true}).waitFor();
  await marker("fixture-right",{}).waitFor({state:"detached"});
  assert.equal(await canvas.evaluate(node => node.isConnected),true);
  await page.reload();
  assert.equal(await buttons(page,"fixture-left").isChecked(),true);
  assert.equal(await buttons(page,"fixture-right").isChecked(),false);
  // A negative presence check has its own timestamp; it must not manufacture a last-seen time.
  // Keep the browser on this old revision through the following successful admission write.
  const prior = await read(acquired);
  const previousSensor = prior.instances.find(d=>d.id===id);
  previousSensor.state = "absent";
  previousSensor.sampled_at = Date.now()/1000;
  previousSensor.last_seen = previousSensor.sampled_at - 120;
  await page.route(origin+acquired,r=>r.fulfill({json:prior}));
  await row.getByText("No signal",{exact:true}).waitFor();
  assert.equal(await row.locator("time").getAttribute("datetime"),new Date(previousSensor.last_seen*1000).toISOString());
  await buttons(page,"fixture-left").click();
  await buttons(page,name).click();
  await save(page,page.getByRole("button",{name:"Save",exact:true}));
  await row.getByText("Not monitored",{exact:true}).waitFor();
  await page.unroute(origin+acquired);
  await push(409);
  const final = await read(acquired);
  for (const key of ["fixture-right","fixture-left",id]) assert.equal(final.instances.find(d=>d.id===key).state,"excluded");
  const retained = await read("/api/hardware/observations/"+id);
  assert.equal(retained.sample.measurements.force.value,3.4);
  for (const key of ["fixture-left","fixture-right",id]) await marker(key,{}).waitFor({state:"detached"});
  assert.deepEqual(errors,[]);
  console.log("Instance acceptance passed: shared model A/B, registration, admission in both views, real gateway collection, stale/fresh/dormant, placement, distinct rendering, reload and retained sample.");
} finally { await browser.close(); }
