// Hardware library: upload a model archive, read its checks, save it, view it in 3D and reach the device switches.
// Also adding a model from the linked MuJoCo Menagerie, page search into each Hardware tab, filters, retries after
// failed reads, the phone layout of the viewer, and the rendered appearance of saved packages.
//
// Setup: settings_fixture.py runs this suite (all suites, or --hardware-library-only) with its hosts JSON as argv[2]
// and DOZO_HARDWARE_ARCHIVE naming a zip of the shipped RoArm-M3 description; the fixture serves a pinned, offline
// Menagerie in place of GitHub. The suite signs in as the fixture administrator and stubs single reads of the
// Menagerie catalog (one failure, one without categories), holds one package upload, and fails one package read.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { verifyHardwarePackageAppearance } from "./hardware-package-appearance.mjs";
import { signInFixture } from "./gateway-login.mjs";

const hosts = JSON.parse(process.argv[2]);
const archive = process.env.DOZO_HARDWARE_ARCHIVE;
assert.ok(archive, "DOZO_HARDWARE_ARCHIVE names the RoArm-M3 archive.");
const browser = await chromium.launch({channel:"chrome", args:["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]});
try {
  const context = await browser.newContext({viewport:{width:1440, height:900}});
  await signInFixture(context, hosts.research);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  // A lab with a workcell opens Hardware on its status. The library keeps its own tab.
  await page.goto(hosts.research + "/workbench/#hardware");
  await page.getByRole("heading", {name:"Hardware", exact:true}).waitFor();
  await page.getByRole("tab", {name:"Status", selected:true}).waitFor();
  await page.getByRole("heading", {name:"Machines", exact:true}).waitFor();
  await page.getByRole("tab", {name:/^Library/}).click();
  await page.locator(".hw-page > .stat-grid").waitFor();
  // The Library's four metrics fill one row on a desktop and two equal rows at tablet width.
  const columns = () => page.locator(".hw-page > .stat-grid").evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length);
  assert.equal(await columns(), 4);
  await page.setViewportSize({width:820, height:1024});
  assert.equal(await columns(), 2, "Tablet width keeps four metrics in two equal rows");
  // Page search opens each Hardware tab from the operator's words for it.
  const finder = page.getByRole("dialog", {name:"Search pages"});
  for (const [query, tab, option = tab] of [["my devices", "Devices"], ["hardware sources", "Sources"], ["device status", "Status", "Hardware status"], ["library", "Library"]]) {
    await page.getByRole("button", {name:"Search pages"}).click();
    await finder.getByRole("combobox").fill(query);
    await finder.getByRole("option", {name:new RegExp(option + ".*Hardware")}).click();
    await page.getByRole("tab", {name:new RegExp("^" + tab), selected:true}).waitFor();
  }
  await page.setViewportSize({width:1440, height:900});

  // A new model starts from a public library: link the pinned Menagerie, search it and take a model, prefilled.
  await page.getByRole("button", {name:"Add to library"}).first().click();
  let dialog = page.getByRole("dialog", {name:"Add to the library"});
  await dialog.getByRole("tab", {name:"From a public library", selected:true}).waitFor();
  // A failed catalog read offers Retry. A model without a category cannot be added until one is chosen.
  await page.route("**/api/hardware/library/sources/*/catalog",
    route => route.fulfill({status:503, json:{error:"Catalog unavailable."}}), {times:1});
  await dialog.getByRole("button", {name:"Link MuJoCo Menagerie"}).click();
  await dialog.getByRole("button", {name:"Retry"}).waitFor();
  await page.route("**/api/hardware/library/sources/*/catalog", async route => {
    const response = await route.fetch();
    const payload = await response.json();
    for (const entry of payload.entries) entry.category = entry.kind = null;
    await route.fulfill({response, json:payload});
  }, {times:1});
  await dialog.getByRole("button", {name:"Retry"}).click();
  await dialog.getByRole("button", {name:/UR5e/}).click();
  await dialog.getByText("Choose a category", {exact:true}).waitFor();
  assert.ok(await dialog.getByRole("button", {name:"Add to library", exact:true}).isDisabled());
  // Search narrows the catalog, and taking a model prefills its name, maker and license.
  await dialog.getByRole("button", {name:"Choose another model"}).click();
  await dialog.getByRole("searchbox", {name:"Search models"}).fill("ur5e");
  assert.equal(await dialog.getByRole("button", {name:/Unitree Go2/}).count(), 0, "the search narrows the catalog");
  await dialog.getByRole("button", {name:/UR5e/}).click();
  assert.equal(await dialog.getByLabel("Name").inputValue(), "UR5e");
  assert.equal(await dialog.getByLabel("Maker").inputValue(), "Universal Robots");
  assert.equal(await dialog.getByLabel("License").inputValue(), "BSD-3-Clause");
  await dialog.getByText("Required").first().waitFor();
  await dialog.getByRole("button", {name:"Add to library", exact:true}).click();
  await dialog.waitFor({state:"detached"});
  await page.locator(".hw-card", {hasText:"UR5e"}).locator("img").waitFor();

  // A lab model comes from an uploaded archive. Optional details stay folded until needed.
  await page.getByRole("button", {name:"Add to library"}).first().click();
  dialog = page.getByRole("dialog", {name:"Add to the library"});
  await dialog.getByRole("tab", {name:"Upload files"}).click();
  // While the archive is checked the public library tab is disabled. The checks then describe the archive,
  // and the name fills the model ID.
  const upload = Promise.withResolvers();
  await page.route("**/api/hardware/library/packages", async route => { await upload.promise; await route.continue(); }, {times:1});
  await dialog.locator('input[type="file"]').setInputFiles(archive);
  try {
    await dialog.getByRole("button", {name:"Checking…"}).waitFor();
    assert.ok(await dialog.getByRole("tab", {name:"From a public library"}).isDisabled());
  } finally { upload.resolve(); }
  await dialog.getByText("Meshes resolve").waitFor();
  await dialog.getByRole("tab", {name:"Upload files"}).click();
  assert.match(await dialog.getByText(/URDF · roarm\.urdf · 8 files/).textContent(), /8 files/);
  assert.equal(await dialog.getByLabel("Name").inputValue(), "roarm_m3");
  await dialog.getByLabel("Name").fill("RoArm-M3");
  assert.equal(await dialog.getByLabel("Model ID").inputValue(), "roarm-m3");
  assert.equal(await dialog.getByLabel("Maker").isVisible(), false);
  await dialog.getByText("Optional details").click();
  await dialog.getByLabel("Maker").fill("Waveshare");
  await dialog.getByRole("combobox", {name:"Type", exact:true}).click();
  await page.getByRole("option", {name:"Arm", exact:true}).click();
  await dialog.getByLabel("Tags").fill("desktop, 6-dof");
  await dialog.getByRole("button", {name:"Add to library", exact:true}).click();
  await dialog.waitFor({state:"detached"});

  // The saved card shows maker and type, and the maker filter narrows the list to it.
  const card = page.getByRole("link", {name:/RoArm-M3/});
  await card.waitFor();
  assert.match(await card.textContent(), /Waveshare · Arm/);
  await page.getByRole("button", {name:/Waveshare/}).click();
  assert.equal(await page.locator(".hw-card").count(), 1);
  await page.getByRole("button", {name:/Waveshare/}).click();

  // An empty search offers Reset search and filters, which clears the box and keeps focus in it.
  const search = page.getByRole("searchbox", {name:"Search hardware"});
  await search.fill("no such model in this fixture");
  await page.getByRole("heading", {name:"No matching models"}).waitFor();
  await page.getByRole("button", {name:"Reset search and filters"}).click();
  assert.ok(await search.evaluate(el => document.activeElement === el && !el.value));
  // A failed model read offers Retry in the viewer; then the kinematics and the 3D model load.
  await page.route("**/api/hardware/library/packages/*", route =>
    route.fulfill({status:503, json:{error:"Model unavailable."}}), {times:1});
  await card.click();
  await page.getByRole("heading", {name:"RoArm-M3"}).waitFor();
  await page.locator(".hw-viewer-card").getByRole("button", {name:"Retry"}).click();
  await page.getByRole("heading", {name:"Kinematics"}).waitFor();
  const canvas = page.getByRole("img", {name:/3D model of roarm_m3/});
  await canvas.waitFor();
  await page.waitForFunction(() => !document.querySelector(".hwv-status"), null, {timeout:20000});
  // The viewer fits a phone. A joint slider moves by keyboard without adding a canvas, and the summary shows the total mass.
  const slider = page.getByRole("slider").first();
  await page.setViewportSize({width:320, height:720});
  assert.ok(await page.locator(".hw-viewer-card").evaluate(el =>
    [el, ...el.querySelectorAll(".hwv-tools, .hwv-joints")].every(item => item.scrollWidth <= item.clientWidth + 1)));
  await page.setViewportSize({width:1440, height:900});
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.getByRole("img", {name:/3D model/}).count(), 1);
  assert.ok(await page.getByText("Total mass 0.449 kg.").isVisible());

  // Back to the library, then Devices links to the Monitor switches on Status, and Sources lists lab uploads.
  await page.getByRole("link", {name:"Back to the library"}).click();
  await page.getByRole("tab", {name:/^Library/, selected:true}).waitFor();
  await page.getByRole("tab", {name:/^Devices/}).click();
  await page.getByRole("button", {name:"Register device", exact:true}).waitFor();
  await page.getByRole("link", {name:"Open status", exact:true}).click();
  assert.ok(await page.getByRole("switch", {name:"Monitor Depth camera", exact:true}).isVisible());
  await page.getByRole("tab", {name:/Sources/}).click();
  await page.getByText("Lab uploads").waitFor();
  // Linked from the dialog above, so the Menagerie is listed as a pinned source once the tab's own read answers.
  await page.getByRole("button", {name:/MuJoCo Menagerie GitHub/}).waitFor();
  await verifyHardwarePackageAppearance(page, context, hosts.research);
  assert.deepEqual(errors, []);
  console.log("hardware library: upload, checks, save, 3D view and tabs pass");
} finally {
  await browser.close();
}
