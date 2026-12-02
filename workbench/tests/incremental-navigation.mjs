// Verify actual top-level navigations and response bytes against isolated application servers.
import assert from "node:assert/strict";
import {signInFixture} from "./gateway-login.mjs";
import {chromium} from "playwright-core";

const hosts = JSON.parse(process.argv[2]);
const browser = await chromium.launch({channel:"chrome", args:["--enable-unsafe-swiftshader"]});
try {
  const base = hosts.research;
  const context = await browser.newContext({viewport:{width:1440,height:900}});
  await signInFixture(context, base);
  const page = await context.newPage();
  let documents = 0;
  const versions = [];
  const requestOrigins = new Set();
  page.on("request", req => {
    if (req.resourceType() === "document") documents++;
    if (/^https?:/.test(req.url())) requestOrigins.add(new URL(req.url()).origin);
  });
  page.on("response", response => {if (new URL(response.url()).pathname === "/api/data/versions") versions.push(response.status());});
  const settingsRead = page.waitForResponse(r => r.url().endsWith("/api/research/workspace-defaults") && r.ok());
  const first = page.waitForResponse(r => r.url().endsWith("/api/data/versions") && r.status()===200);
  await page.goto(base + "/workbench/#data");
  await (await first).finished();
  await page.locator("header").getByRole("button", {name:"Create dataset", exact:true, disabled:false}).waitFor();
  const {ui} = await (await settingsRead).json();
  const requestTimeout = await page.evaluate(() => window.dozoSite.ui.request_timeout_ms);
  const nav = page.locator(".app-sidebar");
  const marker = await page.evaluate(() => performance.timeOrigin);
  await nav.getByRole("link",{name:"Run history",exact:true}).click();
  await page.waitForURL("**/#runs");
  // A warm return reuses the catalog until its configured next poll.
  const revalidated = page.waitForResponse(r => r.url().endsWith("/api/data/versions") && r.status() === 304,
    {timeout: ui.versions_poll_ms + requestTimeout});
  await nav.getByRole("link",{name:"Datasets",exact:true}).click();
  await revalidated;
  await nav.getByRole("link",{name:"Metrics",exact:true}).click();
  await page.waitForURL("**/?view=metrics#training");
  await page.goBack();
  assert.equal(new URL(page.url()).hash,"#data");
  assert.equal(await page.evaluate(() => performance.timeOrigin),marker);
  assert.equal(documents,1);
  assert.deepEqual([...requestOrigins], [base]);
  assert(versions.includes(304));

  const settings = nav.getByRole("button", {name:"Settings", exact:true});
  const collapse = nav.getByRole("button", {name:"Collapse sidebar", exact:true, expanded:true});
  const expand = nav.getByRole("button", {name:"Expand sidebar", exact:true, expanded:false});
  const dialog = page.getByRole("dialog", {name:"Settings", exact:true});
  const runs = nav.getByRole("link", {name:"Run history", exact:true});
  const navBox = await nav.boundingBox();
  const settingsBox = await settings.boundingBox();
  const signOutBox = await nav.getByRole("button", {name:/Sign out/}).boundingBox();
  const bottomGap = navBox.y + navBox.height - settingsBox.y - settingsBox.height;
  assert.ok(settingsBox.y >= signOutBox.y + signOutBox.height && bottomGap >= 0 && bottomGap < 32,
    "Settings is the last action at the bottom of the sidebar");
  const textLeft = row => row.locator(".nav-text").evaluate(label => {
    const range = document.createRange();
    range.selectNodeContents(label);
    return range.getBoundingClientRect().left;
  });
  assert.ok(Math.abs(await textLeft(settings) - await textLeft(runs)) < 2, "Settings text aligns with the navigation labels");

  await collapse.click();
  await expand.waitFor();
  await page.waitForFunction(w => document.querySelector(".app-sidebar").getBoundingClientRect().width < w / 2, navBox.width);
  await runs.click();
  await page.waitForURL("**/#runs");
  await settings.click();
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  assert.equal(await page.evaluate(() => performance.timeOrigin), marker);
  await page.reload();
  await expand.waitFor();
  await expand.focus();
  await expand.press("Enter");
  await collapse.waitFor();
  await page.waitForFunction(w => Math.abs(document.querySelector(".app-sidebar").getBoundingClientRect().width - w) < 2, navBox.width);
  assert.ok(Math.abs(await textLeft(settings) - await textLeft(runs)) < 2);

  await page.setViewportSize({width:390, height:844});
  const phoneMenu = page.getByRole("button", {name:"Menu", exact:true});
  await phoneMenu.click();
  const menu = page.getByRole("dialog", {name:"All pages", exact:true});
  await menu.getByRole("link", {name:"Account & access", exact:true}).click();
  await page.waitForURL("**/#access");
  await menu.waitFor({state:"hidden"});
  await phoneMenu.click();
  const phoneSettings = menu.getByRole("button", {name:"Settings", exact:true});
  const last = menu.locator("a,button").last();
  assert.equal(await last.evaluate(el => el.textContent.trim()), "Settings", "Settings is the final mobile menu action");
  await phoneSettings.click();
  await dialog.waitFor();
  await menu.waitFor({state:"hidden"});
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  await context.close();
  console.log("Incremental navigation, sidebar alignment and resizing, persisted icon navigation, and mobile Settings passed.");
} finally {await browser.close();}
