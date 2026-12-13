// Verify actual top-level navigations and response bytes against isolated application servers.
//
// Operator flow: moving around the signed-in shell. Covers in-document navigation and catalog
// revalidation, the avatar menu, folding sidebar sections and the icon rail, the Settings dialog's
// focus, page search (task words, deep links, keyboard shortcuts, dismissal), each sidebar
// destination owning one page, the phone menu and Sections bar, and what search offers a viewer.
//
// Setup: settings_fixture.py runs this suite with the account suites (all suites, or
// --accounts-only) with its hosts JSON as argv[2]. The suite signs in as the fixture administrator;
// the viewer check at the end stubs /api/auth/session and /api/auth/activity with the same session
// stripped of edit and admin access.
import assert from "node:assert/strict";
import {signInFixture} from "./gateway-login.mjs";
import {accountItem} from "./account-menu.mjs";
import {chromium} from "playwright-core";

const hosts = JSON.parse(process.argv[2]);
const browser = await chromium.launch({channel:"chrome", args:["--enable-unsafe-swiftshader"]});
try {
  const base = hosts.research;
  // The full sidebar footer applies above 960 px of height; shorter screens use the compact sidebar.
  const context = await browser.newContext({viewport:{width:1440,height:1000}});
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
  // Moving between pages stays in one document and on one origin. A warm return to Datasets revalidates
  // the catalog (304), and Back returns to Datasets.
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
  await nav.getByRole("link",{name:"Manage runs",exact:true}).click();
  await page.waitForURL("**/?view=runs#training");
  await page.goBack();
  assert.equal(new URL(page.url()).hash,"#data");
  assert.equal(await page.evaluate(() => performance.timeOrigin),marker);
  assert.equal(documents,1);
  assert.deepEqual([...requestOrigins], [base]);
  assert(versions.includes(304));

  const avatar = page.getByRole("button", {name:/^User menu/});
  const collapse = nav.getByRole("button", {name:"Collapse sidebar", exact:true, expanded:true});
  const expand = nav.getByRole("button", {name:"Expand sidebar", exact:true, expanded:false});
  const dialog = page.getByRole("dialog", {name:"Settings", exact:true});
  const runs = nav.getByRole("link", {name:"Run history", exact:true});
  const navBox = await nav.boundingBox();
  // The sidebar footer keeps only the Hardware status. The avatar's menu holds the account destinations, Sign out last and apart.
  for (const name of ["Settings", "Getting started", "User guide", "Account & access"]) assert.equal(await nav.getByRole("button", {name, exact:true}).or(nav.getByRole("link", {name, exact:true})).count(), 0);
  assert.equal(await nav.getByRole("button", {name:/Sign out/}).count(), 0);
  await avatar.click();
  const userMenu = page.locator("#user-menu");
  assert.deepEqual(await userMenu.locator("a, button, hr").evaluateAll(items => items.map(item => item.localName === "hr" ? "—" : item.textContent.trim())),
    ["Account & access", "Settings", "User guide", "Getting started", "—", "Sign out"]);
  // Escape closes the avatar menu and returns focus to the avatar; a click outside also closes it.
  assert.equal(await avatar.getAttribute("aria-expanded"), "true");
  await userMenu.getByRole("link", {name:"Getting started"}).focus();
  await page.keyboard.press("Escape");
  await userMenu.waitFor({state:"hidden"});
  assert.equal(await avatar.evaluate(el => el === document.activeElement), true, "Escape returns focus to the avatar");
  await avatar.click();
  await page.locator("main.app-main").click({position:{x:4, y:4}});
  await userMenu.waitFor({state:"hidden"});

  // Sections fold from the keyboard, the sidebar collapses to an icon rail, and Settings opens as a modal
  // with focus in its body and returns focus to the avatar, all without a reload.
  const simulationGroup = nav.getByRole("button", {name:"Simulation section"});
  const trainingGroup = nav.getByRole("button", {name:"Training section"});
  await simulationGroup.press("Enter");
  assert.equal(await simulationGroup.getAttribute("aria-expanded"), "false");
  assert.equal(await runs.count(), 0);
  await trainingGroup.click();
  await collapse.click();
  await expand.waitFor();
  await page.waitForFunction(w => document.querySelector(".app-sidebar").getBoundingClientRect().width < w / 2, navBox.width);
  await runs.click();
  await page.waitForURL("**/#runs");
  // The icon rail shows the Hardware status whole.
  const rail = await nav.boundingBox(), foot = await nav.locator(".nav-foot").boundingBox();
  assert.ok(foot.x >= rail.x && foot.x + foot.width <= rail.x + rail.width && foot.y + foot.height <= rail.y + rail.height, "The collapsed footer fits the rail");
  await (await accountItem(page, "Settings")).click();
  await dialog.waitFor();
  assert.ok(await dialog.evaluate(d => d.contains(document.activeElement) && !document.activeElement.closest(".dialog-head")), "Settings starts focus in its body, not on Close");
  assert.equal(await dialog.getAttribute("aria-modal"), "true");
  assert.equal(await dialog.evaluate(el => document.getElementById(el.getAttribute("aria-labelledby"))?.textContent), "Settings");
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  assert.equal(await avatar.evaluate(el => el === document.activeElement), true, "Closing Settings returns focus to the avatar");
  assert.equal(await page.evaluate(() => performance.timeOrigin), marker);
  // The rail survives a reload. Expanding it reveals the current page's section and keeps the others folded.
  await page.reload();
  await expand.waitFor();
  await expand.focus();
  await expand.press("Enter");
  await collapse.waitFor();
  await page.waitForFunction(w => Math.abs(document.querySelector(".app-sidebar").getBoundingClientRect().width - w) < 2, navBox.width);
  await runs.locator(".nav-text").waitFor();
  assert.equal(await simulationGroup.getAttribute("aria-expanded"), "true", "A rail selection reveals its section");
  assert.equal(await trainingGroup.getAttribute("aria-expanded"), "false", "Other sections retain their folded state");
  await trainingGroup.press("Space");
  await nav.getByRole("link", {name:"Manage runs",exact:true}).waitFor();

  const search = page.getByRole("button", { name:"Search pages and records" });
  const finder = page.getByRole("dialog", { name:"Search pages and records" });
  const query = finder.getByRole("combobox", { name:"Find a page or record" });
  // Search keeps fast typing, finds page sections and task words, and lists the intended page first.
  await search.click();
  await query.pressSequentially("training metrics");
  assert.equal(await query.inputValue(), "training metrics", "Fast typing keeps every character");
  // Training metrics are a section of the Training overview.
  await finder.getByRole("option", { name:/^Overview/ }).waitFor();
  await query.fill("scores");
  await finder.getByRole("option", { name:/Benchmarks/ }).waitFor();
  for (const [action, result] of [
    ["Build a scene", "Scene editor"], ["Run a scene", "Scene editor"], ["Prepare data", "Datasets"],
    ["Train a policy", "Manage runs"], ["Evaluate", "Benchmarks"],
    ["OpenVLA", "Manage runs"], ["Fine-tune", "Foundation models"], ["finetune", "Foundation models"],
    ["Fine-tune OpenVLA", "New training run"], ["Scene training", "Scene training"],
    ["demonstration", "Set up a demonstration"], ["NVIDIA SimReady assets", "Online library"],
    ["Field coverage", "Archive analysis"],
  ]) {
    await query.fill(action);
    await finder.getByRole("option", {name: new RegExp("^" + result)}).waitFor();
    assert.ok((await finder.getByRole("option").first().textContent()).startsWith(result));
  }
  // Search is not a resizable window, says when nothing matches, and closing it never navigates.
  assert.equal(await finder.getByRole("button", {name:"Resize window"}).count(), 0, "The command palette is not a window");
  await query.fill("unknown destination");
  await finder.getByText("No matching pages or records").waitFor();
  await query.fill("training");
  await finder.getByRole("button", { name:"Close search" }).click();
  await finder.waitFor({ state:"hidden" });
  assert.equal(new URL(page.url()).hash, "#runs", "Dismissing search never follows the first result");
  // Enter opens the first result. Archive analysis has its own address, which Back and Forward follow.
  const searchOrigin = await page.evaluate(() => performance.timeOrigin);
  await search.click();
  await query.fill("archive analysis");
  await query.press("Enter");
  await page.waitForURL("**/?analysis=open#runs");
  const analysis = page.getByRole("tablist", {name:"Archive analysis view"});
  await analysis.waitFor();
  await page.goBack();
  await page.getByRole("button", {name:"Open analysis"}).waitFor();
  await page.goForward();
  await analysis.waitFor();
  await page.getByRole("button", {name:"Close analysis"}).click();
  await page.waitForURL("**/#runs");
  await analysis.waitFor({state:"hidden"});

  // Task words open their deep links, and Back returns to Run history.
  for (const [term, url] of [
    ["scene training", "?view=runs&launch=scene#training"],
    ["Fine-tune OpenVLA", "?view=runs&launch=new#training"],
    ["record a demonstration", "?studio=scene&sceneMode=demonstrate#simulation"],
  ]) {
    await search.click();
    await query.fill(term);
    await query.press("Enter");
    await page.waitForURL(base + "/workbench/" + url);
    await page.goBack();
    await page.getByRole("heading", {name:"Run history", exact:true}).waitFor();
  }

  await search.click();
  // Compare models leads to the Model arena, Scene editor is listed once, and Scene recordings opens its filtered list.
  await query.fill("compare models");
  await finder.getByRole("option", {name:/Compare models.*Model arena/}).waitFor();
  await query.fill("scene");
  const editorResult = finder.getByRole("option", {name:/^Scene editor/});
  await editorResult.waitFor();
  assert.equal(await editorResult.count(), 1, "Search lists Scene editor once");
  await finder.getByRole("option", {name:/Scene recordings/}).waitFor();
  await query.fill("scene recordings");
  await query.press("Enter");
  await page.waitForURL("**/?scope=scene#runs");
  await page.getByRole("heading", {name:"Scene recordings", exact:true}).waitFor();
  await page.goBack();
  await page.getByRole("heading", {name:"Run history", exact:true}).waitFor();

  const editorURL = base + "/workbench/?studio=scene#simulation";
  const main = page.getByRole("main");
  const editorTitle = main.getByRole("heading", {name:"Scene editor", level:1, exact:true});
  // Searching for "studio" also finds the Scene editor.
  await search.click();
  await query.fill("studio");
  await editorResult.waitFor();
  await query.press("Enter");
  await page.waitForURL(editorURL);
  await editorTitle.waitFor();
  await page.goBack();
  await page.getByRole("heading", {name:"Run history", exact:true}).waitFor();

  // Each sidebar destination owns one page. Only controls for the page's own content belong inside it.
  for (const [group, labels] of [
    ["Simulation", ["Simulation", "Scene editor", "Run history"]],
    // Annotation and Augmentation are tabs of a dataset version, not sidebar pages.
    ["Data", ["Datasets"]],
    ["Evaluation", ["Benchmarks", "Checkpoints", "Compare checkpoints"]],
  ]) {
    const section = nav.getByRole("group", {name:group, exact:true});
    for (const name of labels) {
      const destination = section.getByRole("link", {name, exact:true});
      await destination.click();
      await main.getByRole("heading", {name, level:1, exact:true}).waitFor();
      assert.equal(await destination.getAttribute("aria-current"), "page", name);
      assert.equal(await nav.locator('a[aria-current="page"]').count(), 1, name);
      assert.equal(await main.getByRole("navigation", {name:group + " pages", exact:true}).count(), 0, name);
    }
  }
  assert.equal(await page.evaluate(() => performance.timeOrigin), searchOrigin);
  // Control+K and Meta+K open search. Enter moves focus to the new page's main region; Escape stays put.
  await page.keyboard.press("Control+k");
  await query.fill("training");
  await query.press("ArrowDown");
  await query.press("Enter");
  await page.waitForURL("**/?view=runs#training");
  await page.waitForFunction(() => document.activeElement === document.querySelector("main.app-main"));
  await page.keyboard.press("Meta+k");
  await query.fill("dataset");
  await query.press("Escape");
  await finder.waitFor({ state:"hidden" });
  assert.equal(new URL(page.url()).hash, "#training");
  // On a phone, search opens a page without horizontal scrolling, and the menu keeps focus until Escape
  // returns it to Menu.
  await page.setViewportSize({width:390, height:844});
  await search.click();
  await query.fill("dataset");
  await finder.getByRole("option", { name:/Datasets/ }).click();
  await page.waitForURL("**/#data");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const phoneMenu = page.getByRole("button", {name:"Menu", exact:true});
  await phoneMenu.click();
  const menu = page.getByRole("dialog", {name:"All pages", exact:true});
  await menu.getByRole("button", {name:"Close menu"}).waitFor();
  assert.ok(await menu.evaluate(el => el.contains(document.activeElement)));
  await page.keyboard.press("Tab");
  assert.ok(await menu.evaluate(el => el.contains(document.activeElement)));
  await page.keyboard.press("Escape");
  await menu.waitFor({state:"hidden"});
  assert.ok(await phoneMenu.evaluate(el => el === document.activeElement));
  // Search moves between the workspace bar and the phone bar with the width, and resizing closes the open menu.
  await phoneMenu.click();
  await page.setViewportSize({width: 1440, height: 900});
  await page.locator(".workspace-bar .page-search").waitFor();
  await page.setViewportSize({width: 390, height: 844});
  await page.locator(".phone-bar .page-search").waitFor();
  assert.equal(await phoneMenu.getAttribute("aria-expanded"), "false");
  await phoneMenu.click();
  // The phone menu marks the current page. The Sections bar marks Simulation as the location while the
  // Scene editor is open and as the page on Simulation itself, without a reload.
  const mobileEditor = menu.getByRole("link", {name:"Scene editor", exact:true});
  await mobileEditor.click();
  await menu.waitFor({state:"hidden"});
  await page.waitForURL(editorURL);
  await editorTitle.waitFor();
  const simulation = page.getByRole("navigation", {name:"Sections"}).getByRole("link", {name:"Simulation", exact:true});
  assert.equal(await simulation.getAttribute("aria-current"), "location");
  await phoneMenu.click();
  assert.equal(await mobileEditor.getAttribute("aria-current"), "page");
  await menu.getByRole("button", {name:"Close menu"}).click();
  await simulation.click();
  await page.waitForURL("**/#simulation");
  await main.getByRole("heading", {name:"Simulation", level:1, exact:true}).waitFor();
  assert.equal(await simulation.getAttribute("aria-current"), "page");
  assert.equal(await page.evaluate(() => performance.timeOrigin), searchOrigin);
  // The account destinations end the phone menu with Sign out last, and Settings opens from there.
  await phoneMenu.click();
  await menu.getByRole("link", {name:"Account & access", exact:true}).click();
  await page.waitForURL("**/#access");
  await menu.waitFor({state:"hidden"});
  await phoneMenu.click();
  const phoneSettings = menu.getByRole("button", {name:"Settings", exact:true});
  const last = menu.locator("a,button").last();
  assert.match(await last.evaluate(el => el.textContent.trim()), /^Sign out/, "Sign out is the final mobile menu action");
  await phoneSettings.click();
  await dialog.waitFor();
  await menu.waitFor({state:"hidden"});
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  // A viewer can find existing demonstrations, but cannot start a recording or a training run.
  const session = await (await context.request.get(base + "/api/auth/session")).json();
  // The first click renews the session. Both responses must describe the same viewer.
  await page.route("**/api/auth/{session,activity}", route => route.fulfill({json:{
    ...session, admin:false, access:{...session.access, platform_admin:false, workspace_edit:false},
  }}));
  await page.reload();
  await search.click();
  await finder.getByRole("option", {name:/Scene recordings/}).waitFor();
  assert.equal(await finder.getByRole("option", {name:/Set up a demonstration|Scene training|New training run/}).count(), 0);
  await query.fill("demonstration");
  await finder.getByRole("option", {name:/Scene recordings/}).waitFor();
  await context.close();
  console.log("Incremental navigation, sidebar alignment and resizing, persisted icon navigation, and mobile Settings passed.");
} finally {await browser.close();}
