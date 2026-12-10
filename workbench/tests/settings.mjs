import { signInFixture } from "./gateway-login.mjs";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { checkWorkspaceNavigation } from "./workspace-navigation.mjs";

const hosts = JSON.parse(process.argv[2]);
assert.ok(Object.values(hosts).every(s => new URL(s).hostname === "127.0.0.1"));
const browser = await chromium.launch({channel:"chrome", args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});
try {
  const context = await browser.newContext({viewport:{width:1440,height:960}});
  await signInFixture(context, hosts.research);
  const page = await context.newPage(), peer = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message)); peer.on("pageerror", e => errors.push(e.message));
  const get = async () => (await context.request.get(hosts.research+"/api/research/config")).json();
  const show = p => p.getByRole("button",{name:"Settings",exact:true}).click();
  const dialog = p => p.getByRole("dialog",{name:"Settings",exact:true});
  const button = (p,name) => dialog(p).getByRole("button",{name,exact:true});
  const openShared = async p => {await show(p);await button(p,"Research defaults").click();};
  const saved = async p => {
    const response=p.waitForResponse(r=>r.request().method()==="PUT"&&r.url().endsWith("/api/research/config"));
    await button(p,"Save changes").click();return (await response).status();
  };
  const initial = await get();
  const workspace=hosts.research+"/workbench/?studio=scene#simulation";
  await page.goto(workspace);
  await page.getByLabel("Scene name",{exact:true}).fill("Retain this draft");
  await show(page);
  await button(page,"Devices & access").click();
  await dialog(page).getByLabel("Studio idle timeout (s)").fill("2");
  await dialog(page).getByRole("button",{name:"Save node policy"}).click();
  await dialog(page).getByText("Node policy saved.",{exact:true}).waitFor();
  await button(page,"Research defaults").click();
  await dialog(page).getByLabel("Workspace Epochs").fill("3");
  await dialog(page).getByRole("button",{name:"Save workspace defaults"}).click();
  await dialog(page).getByText("Workspace defaults saved.",{exact:true}).waitFor();
  const defaultsUrl = hosts.research+"/api/research/workspace-defaults";
  assert.equal((await (await page.request.get(defaultsUrl)).json()).training.default_epochs,3);
  // Clearing the field resumes inheritance for the site settings checks below.
  await dialog(page).getByLabel("Workspace Epochs").fill("");
  await dialog(page).getByRole("button",{name:"Save workspace defaults"}).click();
  await dialog(page).getByText("Workspace defaults saved.",{exact:true}).waitFor();
  assert.deepEqual((await (await page.request.get(defaultsUrl)).json()).overrides,{});
  await button(page,"Devices & access").click();
  for (const [name, state] of [["MuJoCo Studio","Disabled"],["USD / OpenCV","Enabled"],
                               ["Assistant runtime","Disabled"],["Astra world tools","Disabled"],["RSI","Disabled"]]) {
    const row = dialog(page).locator(".settings-row").filter({has:page.getByText(name,{exact:true})});
    await row.getByText(state,{exact:true}).waitFor();
  }
  await button(page,"Preferences").click();
  await dialog(page).getByRole("button",{name:"Paper",exact:true}).click();
  assert.equal(await page.locator("html").getAttribute("data-theme"),"ink");
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog").getByRole("button",{name:"Keep editing"}).click();
  await page.mouse.click(2,2);
  await page.getByRole("alertdialog").getByRole("button",{name:"Keep editing"}).click();
  await page.evaluate(()=>history.back());
  await page.getByRole("alertdialog").getByRole("button",{name:"Keep editing"}).click();
  await button(page,"Save changes").click();
  await page.waitForFunction(()=>document.documentElement.dataset.theme==="paper");
  await button(page,"Close").last().click();
  await dialog(page).waitFor({state:"hidden"});
  assert.equal(page.url(),workspace);
  assert.equal(await page.getByLabel("Scene name",{exact:true}).inputValue(),"Retain this draft");
  await page.reload();
  await page.waitForFunction(() => !!document.documentElement.dataset.theme);
  assert.equal(await page.locator("html").getAttribute("data-theme"),"paper");
  await peer.goto(hosts.research+"/workbench/#simulation");
  await openShared(peer); await openShared(page);
  const epoch=p=>dialog(p).getByLabel("Default epochs",{exact:true});
  const start=initial.training.default_epochs;
  await epoch(page).fill(String(start+1));
  await epoch(peer).fill(String(start+2));
  assert.equal((await get()).revision,initial.revision);
  assert.equal(await saved(page),200);
  assert.equal((await get()).training.default_epochs,start+1);
  assert.equal(await saved(peer),409);
  assert.equal(await epoch(peer).inputValue(),String(start+2));
  await button(peer,"Reload shared defaults").click();
  await peer.waitForFunction((n)=>document.querySelector("dialog[open] input[type=number]")?.value===String(n),start+1);
  await epoch(peer).fill(String(start+2));assert.equal(await saved(peer),200);
  await peer.reload(); await dialog(peer).waitFor();
  await button(peer,"Research defaults").click(); assert.equal(await epoch(peer).inputValue(),String(start+2));
  await epoch(peer).fill(String(start+3));await button(peer,"Close").last().click();
  await peer.getByRole("alertdialog").getByRole("button",{name:"Discard changes"}).click();
  await dialog(peer).waitFor({state:"hidden"});
  assert.equal((await get()).training.default_epochs,start+2);
  // Browser Back & Forward keep the current workspace; legacy links still open the modal.
  await page.evaluate(()=>history.back());await dialog(page).waitFor({state:"hidden"});
  await page.evaluate(()=>history.forward());await dialog(page).waitFor();
  await page.goto(hosts.research+"/workbench/#settings");await dialog(page).waitFor();
  // A second tab on the same origin cannot silently discard an unsaved viewer preference.
  const localPeer=await context.newPage();
  await localPeer.goto(hosts.research+"/workbench/#settings");
  await button(page,"Preferences").click();await button(localPeer,"Preferences").click();
  await button(page,"Ink").click();
  await button(localPeer,"Comfortable").click();await button(localPeer,"Save changes").click();
  await dialog(page).getByText("Saved preferences changed in another tab.",{exact:false}).waitFor();
  assert.equal(await button(page,"Save changes").isEnabled(),false);
  await button(page,"Use current preferences").click();
  assert.equal(await button(page,"Comfortable").getAttribute("aria-pressed"),"true");
  assert.equal(await button(page,"Paper").getAttribute("aria-pressed"),"true");
  // A browser storage failure after the shared commit reports which scope was saved.
  await button(page,"Ink").click();await button(page,"Research defaults").click();
  await epoch(page).fill(String(start+4));
  await page.evaluate(()=>{const put=Storage.prototype.setItem;Storage.prototype.setItem=function(key,value){
    if(key==="dozo.preferences")throw Error("Browser storage is unavailable");return put.call(this,key,value);
  };});
  assert.equal(await saved(page),200);
  await dialog(page).getByText("Research defaults saved. Browser storage is unavailable").waitFor();
  assert.equal((await get()).training.default_epochs,start+4);
  await button(page,"Close").last().click();
  await page.getByRole("alertdialog").getByRole("button",{name:"Discard changes"}).click();
  await dialog(page).waitFor({state:"hidden"});
  // Release polling and media requests from the completed settings scenario before
  // opening the independent workspace and preview pages on the same loopback origin.
  await Promise.all([page.close(), peer.close(), localPeer.close()]);
  await checkWorkspaceNavigation(context,hosts);
  assert.deepEqual(errors,[]);
  console.log("Settings: one gateway, staged browser preferences, Escape/backdrop/history guards, commit/conflict/reload, legacy deep link and scene draft retention passed.");
} finally {await browser.close();}
