// Exercise same-resource failures through the page, with no requests to real workcell devices.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const {research} = JSON.parse(process.argv[2]);
const browser = await chromium.launch({channel:"chrome"});
try {
  const context = await browser.newContext({viewport:{width:1440,height:900}});
  await signInFixture(context, research);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let discoveryReads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/hardware/discovery") discoveryReads++; });
  const control = async (pattern, initial) => {
    let reply = initial;
    await page.route(pattern, route => route.fulfill({
      status:reply.status ?? 200, json:reply.json ?? {error:"Unavailable in this test."},
    }));
    return value => { reply = value; };
  };
  const outage = {status:503}, revoked = {status:403};
  const inventory = {models:[], devices:[], categories:[], interfaces:[]};
  const device = name => ({id:"fixture", revision:"1", name, model_id:"lab", role:"lab", interface:"usb", identifier:"r", observation:null});
  const setInventory = await control("**/api/admin/hardware", {json:{...inventory, devices:[device("First optical arm")]}});
  const setScan = await control("**/api/hardware/discovery", {json:{observed_at:1700000000, usb:[{source:"fixture",product:"Precision probe",port:"1",vendor_id:"a",product_id:"b"}]}});
  await page.goto(research + "/workbench/#depth");
  await page.getByTitle("Device connections",{exact:true}).first().click();
  await page.getByRole("button",{name:"Hardware inventory",exact:true}).click();
  const inventoryDialog = page.getByRole("dialog",{name:"Hardware inventory",exact:true});
  const refresh = inventoryDialog.getByRole("button",{name:"Refresh",exact:true});
  await inventoryDialog.getByText("First optical arm",{exact:true}).waitFor();
  assert.equal(discoveryReads,0,"Opening the device list must not start USB discovery.");
  const discovery = inventoryDialog.getByRole("button",{name:"USB discovery",exact:true});
  await discovery.click();
  await inventoryDialog.getByText("Precision probe",{exact:true}).waitFor();
  assert.equal(discoveryReads,1);
  await inventoryDialog.getByRole("button",{name:"Devices",exact:true}).click();
  setInventory(outage); setScan(outage);
  await refresh.click();
  await inventoryDialog.getByText("Showing the last verified inventory.",{exact:false}).waitFor();
  assert.equal(await inventoryDialog.getByText("First optical arm",{exact:true}).count(),1);
  assert.ok(await inventoryDialog.getByRole("button",{name:"Edit",exact:true}).isDisabled());
  assert.equal(discoveryReads,1,"Refreshing the device list must leave USB discovery idle.");
  await discovery.click();
  await inventoryDialog.getByText("Showing the previous USB scan.",{exact:false}).waitFor();
  assert.equal(await inventoryDialog.getByText("Precision probe",{exact:true}).count(),1);
  setInventory({json:{...inventory,devices:[device("Updated optical arm")]}}); setScan(revoked);
  await refresh.click();
  await inventoryDialog.getByText("Precision probe",{exact:true}).waitFor({state:"hidden"});
  await inventoryDialog.getByRole("button",{name:"Devices",exact:true}).click();
  await inventoryDialog.getByText("Updated optical arm",{exact:true}).waitFor();
  assert.ok(await inventoryDialog.getByRole("button",{name:"Edit",exact:true}).isEnabled());
  setInventory(revoked);
  await refresh.click();
  await inventoryDialog.getByText("Updated optical arm",{exact:true}).waitFor({state:"hidden"});
  assert.equal(await inventoryDialog.getByRole("button",{name:"Edit",exact:true}).count(),0);

  const listener = {listen_host:"*", active_listen_host:"127.0.0.1", port:8765, revision:"1", default_listen_host:"*", restart_required:false, apply_supported:true};
  const setListener = await control("**/api/admin/listener", {json:listener});
  await page.goto(research + "/workbench/?case=listener#access");
  await page.getByRole("button",{name:"Settings", exact:true}).click();
  const settings = page.getByRole("dialog",{name:"Settings", exact:true});
  await settings.getByRole("button",{name:"Devices & access", exact:true}).click();
  const listen = settings.getByLabel("Listen address",{exact:true});
  await listen.waitFor();
  setListener(outage);
  await settings.getByRole("button",{name:"Reload listener",exact:true}).click();
  await settings.getByText("Showing the last verified listener.",{exact:false}).waitFor();
  assert.equal(await listen.inputValue(),"*");
  assert.ok(await listen.isDisabled());
  setListener({json:{...listener,revision:"2",listen_host:"127.0.0.2"}});
  await settings.getByRole("button",{name:"Retry",exact:true}).click();
  await page.waitForFunction(() => document.querySelector('input[aria-describedby="gateway-listen-help"]')?.value === "127.0.0.2");
  assert.ok(await listen.isEnabled());
  setListener(revoked);
  await settings.getByRole("button",{name:"Reload listener",exact:true}).click();
  await listen.waitFor({state:"hidden"});

  const guide = {slug:"workspace",title:"Verified workspace guide",routes:[],toc:[],html:"<p>Stored chapter body</p>"};
  const index = {groups:[]};
  const setIndex = await control("**/handbook/en/index.json",outage);
  const setGuide = await control("**/handbook/en/workspace.json",{json:guide});
  await page.goto(research+"/workbench/?topic=workspace&lang=en#handbook");
  await page.getByText("Stored chapter body",{exact:true}).waitFor();
  setIndex({json:index}); setGuide(outage);
  await page.getByRole("button",{name:"Retry",exact:true}).click();
  await page.getByText("Update delayed · showing the last verified guide.",{exact:false}).waitFor();
  assert.equal(await page.getByText("Stored chapter body",{exact:true}).count(),1);
  setGuide(revoked);
  await page.getByRole("button",{name:"Retry",exact:true}).click();
  await page.getByText("Stored chapter body",{exact:true}).waitFor({state:"hidden"});

  const summary = {id:"fixture", title:"Controlled conversation", origin:"page", state:"running", model:null, messages:1, pinned:false, created_at:1700000000, updated_at:1700000001};
  const event = {seq:1,at:1700000001,type:"user",text:"Remember this observation"};
  let reads = 0, deny = false;
  await control("**/api/ra/sessions",{json:{sessions:[summary]}});
  await page.route("**/api/ra/sessions/fixture?**", route => {
    if (reads++ === 0) return route.fulfill({json:{session:summary,events:[event],cursor:1,revision:1,state:"running",partial:null}});
    const query = new URL(route.request().url()).searchParams;
    if (Number(query.get("wait")) > 0) assert.equal(query.get("since"), "1");
    return route.fulfill({status:deny ? 403 : 503,json:{error:"Observation paused."}});
  });
  await page.goto(research+"/workbench/?c=fixture#assistant");
  const transcript = page.locator(".ra-transcript");
  await transcript.getByText(event.text,{exact:true}).waitFor();
  await page.getByText("Showing the last verified conversation.",{exact:false}).waitFor();
  assert.ok(await page.getByRole("button",{name:"Stop",exact:true}).isDisabled());
  deny = true;
  await page.getByRole("button",{name:"Retry",exact:true}).last().click();
  await transcript.getByText(event.text,{exact:true}).waitFor({state:"hidden"});
  assert.equal(await page.getByRole("button",{name:"Stop",exact:true}).count(),0);
  assert.deepEqual(errors,[]);
  console.log("Verified retained hardware inventory, USB scans, gateway settings, operator guides and assistant transcripts, recovery, denied access and stale write controls.");
} finally { await browser.close(); }
