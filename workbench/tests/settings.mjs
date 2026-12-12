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
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(() => {
    if (!localStorage.getItem("dozo.preferences"))
      localStorage.setItem("dozo.preferences", JSON.stringify({theme:"paper", density:"comfortable", clock:"utc"}));
  });
  await page.goto(workspace);
  await page.getByLabel("Scene name",{exact:true}).fill("Retain this draft");
  await show(page);
  await button(page,"Devices & access").click();
  await dialog(page).getByLabel("Studio idle timeout (s)").fill("2");
  await dialog(page).getByRole("button",{name:"Save node policy"}).click();
  await dialog(page).getByText("Node policy saved.",{exact:true}).waitFor();
  await button(page,"Research defaults").click();
  const defaultsUrl = hosts.research+"/api/research/workspace-defaults";
  const workspaceEpochs = dialog(page).getByLabel("Workspace Epochs");
  await workspaceEpochs.fill("3");
  await dialog(page).getByText("Unsaved changes",{exact:true}).waitFor();
  await button(page,"Components").click();
  assert.equal(await button(page,"Save changes").isEnabled(),true);
  await page.evaluate(()=>history.back());
  await page.getByRole("alertdialog").getByRole("button",{name:"Keep editing"}).click();
  await button(page,"Research defaults").click();
  assert.equal(await workspaceEpochs.inputValue(),"3");
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog").getByRole("button",{name:"Keep editing"}).click();
  // A pending workspace PUT blocks closing and editing across the whole settings dialog.
  const held = Promise.withResolvers();
  const hold = async route => {
    if (route.request().method() === "PUT") await held.promise;
    await route.continue();
  };
  await page.route(defaultsUrl,hold);
  try {
    await Promise.all([
      page.waitForRequest(r => r.url() === defaultsUrl && r.method() === "PUT", { timeout: 10000 }),
      button(page,"Save changes").click(),
    ]);
    assert.ok(await button(page,"Close").last().isDisabled());
    assert.ok(await workspaceEpochs.isDisabled());
    await page.keyboard.press("Escape");
    assert.ok(await dialog(page).isVisible());
  } finally {
    held.resolve();
  }
  await dialog(page).getByText("Workspace defaults saved.",{exact:true}).waitFor();
  await page.unroute(defaultsUrl,hold);
  await dialog(page).getByText("All changes saved",{exact:true}).waitFor();
  const first = await (await page.request.get(defaultsUrl)).json();
  assert.equal(first.training.default_epochs,3);
  // An intervening workspace write must leave the stale draft visible for review.
  await workspaceEpochs.fill("5");
  const concurrent = await context.request.put(defaultsUrl, {
    headers:{Origin:hosts.research, "X-Workcell-Action":"train", "X-Dozo-Config":first.revision},
    data:{expected:first.workspace_revision,overrides:{default_epochs:4}},
  });
  assert.equal(concurrent.status(),200);
  const stale = page.waitForResponse(r=>r.url()===defaultsUrl && r.request().method()==="PUT");
  await button(page,"Save workspace defaults").click();
  assert.equal((await stale).status(),409);
  await dialog(page).getByText(/Defaults changed while you were editing/).waitFor();
  assert.equal(await workspaceEpochs.inputValue(),"5");
  assert.ok(await button(page,"Save changes").isDisabled());
  await button(page,"Discard workspace edits").click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="Workspace Epochs"]')?.value==="4");
  // Clearing the field resumes inheritance for the site settings checks below.
  await dialog(page).getByLabel("Workspace Epochs").fill("");
  await dialog(page).getByRole("button",{name:"Save workspace defaults"}).click();
  await dialog(page).getByText("Workspace defaults saved.",{exact:true}).waitFor();
  assert.deepEqual((await (await page.request.get(defaultsUrl)).json()).overrides,{});
  await button(page,"Components").click();
  for (const [name, state] of [["MuJoCo Studio","Not installed"],["USD / OpenCV","Installed"],
                               ["Assistant runtime","Not installed"],["World transfer station tools (Astra)","Not installed"],["RSI","Not installed"]]) {
    const row = dialog(page).locator(".settings-row").filter({has:page.getByText(name,{exact:true})});
    await row.getByText(state,{exact:true}).waitFor();
  }
  // A disabled component names the deploy command that adds it to what is installed.
  await dialog(page).getByLabel("Command that enables RSI").getByText("--research-components usd,rsi").waitFor();
  // Components is read-only, so it offers no Save while nothing else is edited.
  assert.equal(await dialog(page).getByRole("button",{name:"Save changes"}).count(),0);
  await button(page,"Preferences").click();
  assert.equal(await dialog(page).getByRole("button", { name: /^(Paper|Ink|Match system|Comfortable|Compact)$/ }).count(), 0);
  const appearance = () => page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return [style.colorScheme, style.getPropertyValue("--row-h").trim()];
  });
  const fixed = await appearance();
  assert.equal(fixed[0], "dark");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => matchMedia("(prefers-color-scheme: dark)").matches);
  assert.deepEqual(await appearance(), fixed);
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => matchMedia("(prefers-color-scheme: light)").matches);
  assert.deepEqual(await appearance(), fixed);
  await button(page,"Local").click();
  await page.keyboard.press("Escape");
  await page.getByRole("alertdialog").getByRole("button",{name:"Keep editing"}).click();
  await page.mouse.click(2,2);
  await page.getByRole("alertdialog").getByRole("button",{name:"Keep editing"}).click();
  await page.evaluate(()=>history.back());
  await page.getByRole("alertdialog").getByRole("button",{name:"Keep editing"}).click();
  await button(page,"Save changes").click();
  await page.waitForFunction(()=>JSON.parse(localStorage.getItem("dozo.preferences")).clock==="local");
  assert.equal(await page.evaluate(() => "theme" in JSON.parse(localStorage.getItem("dozo.preferences"))), false);
  await button(page,"Close").last().click();
  await dialog(page).waitFor({state:"hidden"});
  assert.equal(page.url(),workspace);
  assert.equal(await page.getByLabel("Scene name",{exact:true}).inputValue(),"Retain this draft");
  await page.reload();
  await page.getByLabel("Scene name",{exact:true}).waitFor();
  assert.deepEqual(await appearance(),fixed);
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
  await button(page,"UTC").click();
  await dialog(localPeer).getByRole("switch",{name:"Checkpoint saved"}).click();await button(localPeer,"Save changes").click();
  await dialog(page).getByText("Saved preferences changed in another tab.",{exact:false}).waitFor();
  assert.equal(await button(page,"Save changes").isEnabled(),false);
  await button(page,"Use current preferences").click();
  assert.equal(await dialog(page).getByRole("switch",{name:"Checkpoint saved"}).getAttribute("aria-checked"),"true");
  assert.equal(await button(page,"Local").getAttribute("aria-pressed"),"true");
  // A browser storage failure after the shared commit reports which scope was saved.
  await button(page,"UTC").click();await button(page,"Research defaults").click();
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
