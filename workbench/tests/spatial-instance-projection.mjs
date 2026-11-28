// Replay observations into the real renderer. No physical device or production endpoint is contacted.
import assert from "node:assert/strict";
import { signInFixture } from "./gateway-login.mjs";

export async function checkInstanceProjection(browser, origin) {
  assert.equal(new URL(origin).hostname,"127.0.0.1");
  const context = await browser.newContext({viewport:{width:1440,height:900}});
  try {
    await signInFixture(context,origin);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror",error => errors.push(error.message));
    const arm = "a".repeat(64), sensor = "b".repeat(64);
    const placement = x => ({frame:"workcell",position_m:[x,0,0],quaternion_xyzw:[0,0,0,1]});
    const devices = [
      ["arm-left","Left research arm",arm,placement(-0.16)],
      ["arm-right","Right research arm",arm,placement(0.16)],
      ["imu","Table IMU",sensor,null],
    ].map(([id,name,pkg,base]) => ({id,name,model_id:pkg === arm ? "paired-arm" : "imu",
      observation:"external:"+id, key:"instance:"+id, package:pkg, placement:base}));
    const admission = {scope:"workcell", revision:4, instances:devices,
      devices:{workcell:true,camera:false,arm_A:false,arm_B:false,...Object.fromEntries(devices.map(d => [d.key,true]))}};
    let unit = "rad", state = "fresh", sensorPose, excludedAhead = false;
    await page.route("**/workbench/site.js",async route => {
      const source = await route.fetch();
      await route.fulfill({response:source,body:await source.text()+"\nObject.assign(window.dozoSite.ui,{telemetry_poll_ms:120,catalog_poll_ms:150});"});
    });
    await page.route(origin+"/api/workcell/admission", route => route.fulfill({json:admission}));
    await page.route(origin+"/api/hardware/instances", route => {
      const now = Date.now()/1000;
      return route.fulfill({json:{revision:admission.revision+(excludedAhead ? 1 : 0), instances:devices.map(d => ({...d, enabled:admission.devices[d.key] && !(excludedAhead && d.id === "imu"),
        state:admission.devices[d.key] ? state : "excluded",sampled_at:now,last_seen:now,
        sample:{frame:"workcell",sampled_at:now,ttl_s:10,measurements:d.id === "imu" ? sensorPose ?? {voltage:{value:12,unit:"V"}} :
          {hinge:{value:0.2,unit:d.id === "arm-left" ? unit : "rad"}}}}))}});
    });
    const calls = {manifest:0,arms:0,sensor:0};
    await page.route(origin+"/api/hardware/library/packages/**", route => {
      const [,pkg,file] = new URL(route.request().url()).pathname.split("/packages/")[1].match(/^([^/]+)(?:\/files\/(.+))?$/);
      assert.ok([arm,sensor].includes(pkg));
      if (!file) {
        if (pkg === arm) calls.manifest++;
        return route.fulfill({json:{id:pkg,entry:"model.urdf",format:"URDF",preview:{format:"URDF",entry:"model.urdf"},
          files:[{path:"model.urdf",size:600,sha256:"c".repeat(64)}],robot:{name:"model",links:2,joints:[],meshes:{},textures:{}}}});
      }
      calls[pkg === arm ? "arms" : "sensor"]++;
      const link = name => '<link name="'+name+'"><visual><geometry><box size="0.05 0.04 0.05"/></geometry></visual></link>';
      const body = '<robot name="model">'+link("base")+(pkg === arm ? link("moving")+
        '<joint type="continuous" name="hinge"><axis xyz="0 1 0"/><parent link="base"/><child link="moving"/><origin xyz="0.04 0 0.03"/></joint>'+
        link("finger")+'<joint type="continuous" name="following"><parent link="moving"/><child link="finger"/><mimic joint="hinge" multiplier="-1"/></joint>' : "")+"</robot>";
      return route.fulfill({contentType:"application/xml",body});
    });
    await page.goto(origin+"/workbench/?panel=scene");
    const marker = id => page.locator('.scene-marker[data-device="'+id+'"]');
    const drawn = (id,visible) => page.locator('.scene-marker[data-device="'+id+'"][data-rendered="'+visible+'"]').waitFor();
    await Promise.all([drawn("arm-left",true),drawn("arm-right",true)]);
    assert.deepEqual([calls.manifest,calls.arms],[1,1],"Both instances share one immutable model fetch.");
    await marker("imu").getByText(/Position unknown/).waitFor();
    assert.equal(calls.sensor,0,"Unlocated devices consume no geometry bandwidth.");
    const canvas = page.getByLabel("Interactive workcell scene");
    await page.getByRole("button",{name:"Step forward"}).click();
    const eye = await canvas.getAttribute("data-eye");
    // A malformed quaternion cannot turn an arbitrary measurement into a world pose.
    sensorPose = {position_m:{unit:"m",value:[0,0.04,0.2]},quaternion_xyzw:{unit:"1",value:[0,0,0,0]}};
    await page.waitForResponse(origin+"/api/hardware/instances");
    assert.equal(await marker("imu").getAttribute("data-located"),"false");
    sensorPose.quaternion_xyzw.value = [0,0,0,1];
    await drawn("imu",true);
    const previousX = await marker("imu").evaluate(node => node.style.getPropertyValue("--map-x"));
    sensorPose.position_m.value = [0.1,0.04,0.2];
    await page.waitForFunction(x => {
      const value = document.querySelector('.scene-marker[data-device="imu"]').style.getPropertyValue("--map-x");
      return value && value !== x;
    },previousX);
    assert.equal(await canvas.getAttribute("data-eye"),eye);
    assert.equal(calls.sensor,1,"Pose changes do not reload geometry.");
    // The authority's live snapshot can return a newer exclusion while admission is still stale.
    excludedAhead = true;
    await marker("imu").waitFor({state:"detached"});
    admission.revision++;
    excludedAhead = false;
    await drawn("imu",true);
    state = "stale";
    await marker("imu").getByText("Table IMU · Stale",{exact:true}).waitFor();
    await drawn("imu",true);
    unit = "deg";
    await drawn("arm-left",false); await drawn("arm-right",true);
    await marker("arm-left").getByText(/Joint feedback incomplete/).waitFor();
    unit = "rad";
    await drawn("arm-left",true);
    admission.revision++; admission.devices["instance:arm-right"] = false;
    await marker("arm-right").waitFor({state:"detached"});
    await drawn("arm-left",true);
    assert.equal(calls.arms,1);
    await page.getByRole("button",{name:"Layers",exact:true}).click();
    await page.getByRole("button",{name:"Device participation",exact:true}).click();
    const settings = page.getByRole("dialog",{name:"Settings",exact:true});
    assert.equal(await settings.getByRole("switch",{name:"Include Right research arm",exact:true}).isChecked(),false);
    assert.equal(await settings.getByRole("switch",{name:"Include Left research arm",exact:true}).isChecked(),true);
    assert.deepEqual(errors,[]);
    console.log("Spatial instance projection passed for shared model reads, independent joint units, calibrated placement, live/stale updates, retained camera and exclusion.");
  } finally { await context.close(); }
}
