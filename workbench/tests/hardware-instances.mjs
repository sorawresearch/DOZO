// Exercise registration, two views, two articulated instances, an unplaced sensor and a push publisher.
//
// Operator flow: registering devices on Hardware → Devices and choosing which are monitored on
// Hardware → Status, then seeing them on Spatial. Two units of one arm model sit on the built-in arm
// channels, and a sensor reports through an external observation publisher. Covers the discard
// prompt, the Hardware status popover on Spatial, Online/Stale/No signal states, a known placement,
// distinct rendering of each unit, and what exclusion does to the publisher and the retained sample.
//
// Setup: settings_fixture.py runs this suite (all suites, or --hardware-instances-only) with its hosts
// JSON as argv[2]. From this suite on, its capture loop reports both arms online and records every
// device online in the Onboard Computer's telemetry archive each second. It passes the RoArm-M3 and
// sensor model archives in DOZO_HARDWARE_ARCHIVE and DOZO_SENSOR_ARCHIVE. The
// suite signs in as the fixture administrator, uploads both models to the hardware library, monitors
// only the Onboard Computer, and replaces any device already registered on arm_A or arm_B. One step
// stubs /api/hardware/instances with an older reading.
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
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
  /** GET an API path as the administrator, require 200 and return the JSON. */
  const read = async path => {
    const r = await context.request.get(origin+path); assert.equal(r.status(),200); return r.json();
  };
  /**
   * POST to an API path as the administrator with the workcell action header the gateway requires.
   * @param {string} path API path.
   * @param {string} action X-Workcell-Action value naming the operation family.
   * @param {object | Buffer} data JSON body or raw bytes.
   * @param {string} [type] Content type of `data`.
   * @param {number} [expected] Required status; the JSON body is returned only for 200.
   */
  async function write(path, action, data, type="application/json", expected=200) {
    const r = await context.request.post(origin+path, {headers:{Origin:origin, "X-Workcell-Action":action, "Content-Type":type}, data});
    assert.equal(r.status(),expected, await r.text());
    if (expected === 200) return r.json();
  }
  const registry = "/api/hardware/library", policy = "/api/workcell/admission";
  const acquired = "/api/hardware/instances";
  /**
   * Upload a model archive and save it as a hardware library entry.
   * @param {string} id Library entry ID.
   * @param {string} name Model name.
   * @param {string} category Library category, such as "Robot arm" or "Sensor".
   * @param {string} file Path of the zip archive.
   * @returns {Promise<string>} The uploaded package ID, which map markers carry in data-package.
   */
  async function model(id, name, category, file) {
    const pkg = await write(registry+"/packages", "hardware-library", await readFile(file),"application/zip");
    await write(registry,"hardware-library",{action:"save_entry", id, name, manufacturer:"DOZO fixture", category, revision:null, package:pkg.id});
    return pkg.id;
  }
  // Two models, only the Onboard Computer monitored, and one unit of the arm model on each arm channel.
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
  // Built-in streams keep their names on Hardware → Status. The unit registered on each is named beside it.
  const labels = {"fixture-right":"Arm channel A", "fixture-left":"Arm channel B"};
  /** The Monitor switch for a device; registered arm units are found by their channel's name. */
  const buttons = (tab,id) => tab.getByRole("switch",{name:"Monitor "+(labels[id] ?? id),exact:true});
  /** The device marker on the Spatial tab, narrowed by data-* attributes such as package, located and rendered. */
  const marker = (id,props) => map.locator('[data-device="'+id+'"]'+Object.entries(props).map(([k,v])=>'[data-'+k+'="'+v+'"]').join(""));
  // A registered unit remains visible when its built-in stream is absent from this site.
  const partial = await context.newPage();
  await partial.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) +
      "\nwindow.dozoSite.workcell_devices = {...window.dozoSite.workcell_devices, arm_A:false};" });
  });
  await partial.goto(origin + "/workbench/?view=status#hardware");
  const unavailable = partial.getByRole("switch", { name: "Monitor fixture-right", exact: true });
  await unavailable.waitFor();
  assert.ok(await unavailable.isDisabled());
  await partial.getByText("Configure this stream in the site profile first").waitFor();
  assert.ok(await buttons(partial, "fixture-left").isEnabled());
  await partial.close();
  const id = "fixture-sensor-01", name = "Desk force sensor";
  const dialog = title => page.getByRole("dialog",{name:title,exact:true});
  // Register device adds the sensor with its external publisher to the Devices list.
  await page.getByRole("button",{name:"Register device",exact:true}).click();
  const form = dialog("Register device");
  /** Pick an option from a combobox in a dialog; the option list renders outside the dialog. */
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
  await form.getByRole("button",{name:"Register",exact:true}).click();
  await form.waitFor({state:"hidden"});
  const listed = page.getByRole("row").filter({hasText:name});
  await listed.getByText("External publisher fixture-force",{exact:true}).waitFor();
  // Status names each unit beside its stream, and every new device starts unmonitored.
  const statusTab = page.getByRole("tab",{name:/^Status/});
  await statusTab.click();
  await buttons(page,name).waitFor();
  for (const [unit,stream] of Object.entries(labels))
    await page.locator(".lab-row").filter({hasText:stream}).getByText("Registered as "+unit,{exact:false}).waitFor();
  for (const label of ["fixture-right","fixture-left", name]) assert.equal(await buttons(page,label).isChecked(),false);
  /**
   * Publish one force reading (3.4 N in the load-cell frame) for the sensor, sampled now.
   * @param {number} expected Required status: 200 while monitored, 409 while excluded.
   * @param {number} [ttl] Seconds the reading stays fresh.
   */
  const push = (expected,ttl=5) => write("/api/hardware/observations/"+id,"hardware-observations",{
    source:"external:fixture-force",sampled_at:Date.now()/1000, ttl_s:ttl, frame:"load-cell", measurements:{force:{value:3.4,unit:"N"}}},"application/json",expected);
  // An unmonitored sensor's publisher is refused, and Spatial leaves unmonitored arms off the map.
  await push(409);
  await map.goto(origin+"/workbench/#spatial");
  await map.getByRole("group",{name:"Devices on the spatial map"}).waitFor();
  await marker("fixture-left",{}).waitFor({state:"detached"});
  // Leaving Status with an unsaved switch asks first, and Keep editing keeps the draft.
  await buttons(page,"fixture-right").click();
  await page.getByRole("tab",{name:/Sources/}).click();
  await decideDraft(page, "Discard your unsaved device participation changes?");
  assert.equal(await buttons(page,"fixture-right").isChecked(),true);
  await buttons(page,name).click();
  /** Click a Save button and require a 200 from the admission write it sends. */
  const save = async (tab,button) => {
    const [r] = await Promise.all([tab.waitForResponse(r => r.url()===origin+policy && r.request().method()==="POST"),button.click()]);
    assert.equal(r.status(),200);
  };
  await save(page,page.getByRole("button",{name:"Save",exact:true}));
  // Once monitored, the arm renders with its model, the unplaced sensor reads Position unknown, and a
  // reading turns the sensor Online, then Stale when its TTL runs out.
  const row = page.locator(".lab-row").filter({hasText:name});
  await marker("fixture-right",{package:armPackage,rendered:true}).waitFor();
  await marker(id,{located:false}).getByText("Position unknown",{exact:false}).waitFor();
  await push(200,8);
  await row.getByText("Online",{exact:true}).waitFor();
  await row.getByText("Stale",{exact:true}).waitFor();
  // Devices shows the same state as Status.
  await page.getByRole("tab",{name:/^Devices/}).click();
  await listed.getByText("Stale",{exact:true}).waitFor();
  await listed.getByRole("button",{name:"Edit",exact:true}).click();
  const edit = dialog("Edit "+name);
  await edit.getByLabel("Known workcell placement").check();
  await edit.getByLabel("Position x y z (meters)").fill("0.1 0.2 0.3");
  await edit.getByLabel("Orientation x y z w (unit quaternion)").fill("0 0 0 1");
  await edit.getByRole("button",{name:"Save",exact:true}).click();
  await edit.waitFor({state:"hidden"});
  // A known placement puts the sensor on the map with its own model.
  await statusTab.click();
  await push(200,30);
  await marker(id,{package:sensorPackage,located:true,rendered:true}).waitFor();
  // The Hardware status popover on Spatial leads to the same switches.
  await map.getByTitle("Hardware status",{exact:true}).click();
  await map.getByRole("region",{name:"Hardware status"}).getByRole("link",{name:"Open Hardware status",exact:true}).click();
  await buttons(map,"fixture-left").click();
  await buttons(map,"fixture-right").click();
  await save(map,map.getByRole("button",{name:"Save",exact:true}));
  await map.getByText("Unsaved participation changes.",{exact:true}).waitFor({state:"hidden"});
  // Swapping the monitored arm unit swaps the rendered arm, and Status shows the saved choice after a reload.
  await map.getByRole("navigation",{name:"Workspace"}).getByRole("link",{name:"Spatial",exact:true}).click();
  await marker("fixture-left",{package:armPackage,rendered:true}).waitFor();
  await marker("fixture-right",{}).waitFor({state:"detached"});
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
  assert.equal(await row.locator("time").first().getAttribute("datetime"),new Date(previousSensor.last_seen*1000).toISOString());
  // Excluding the devices marks them Not monitored, refuses the publisher, removes the markers and
  // keeps the last sample readable.
  await buttons(page,"fixture-left").click();
  await buttons(page,name).click();
  await save(page,page.getByRole("button",{name:"Save",exact:true}));
  await row.locator(".badge").getByText("Not monitored",{exact:true}).waitFor();
  await page.unroute(origin+acquired);
  await push(409);
  const final = await read(acquired);
  for (const key of ["fixture-right","fixture-left",id]) assert.equal(final.instances.find(d=>d.id===key).state,"excluded");
  const retained = await read("/api/hardware/observations/"+id);
  assert.equal(retained.sample.measurements.force.value,3.4);
  for (const key of ["fixture-left","fixture-right",id]) await marker(key,{}).waitFor({state:"detached"});
  assert.deepEqual(errors,[]);
  console.log("Instance acceptance passed: shared model A/B, registration, admission on Status from Hardware and from the Spatial popover, real gateway collection, stale/fresh/dormant, placement, distinct rendering, reload and retained sample.");
} finally { await browser.close(); }
