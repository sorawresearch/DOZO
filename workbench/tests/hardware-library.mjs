// Hardware library: upload a model archive, read its checks, save it, view it in 3D and reach the device switches.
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
  await page.goto(hosts.research + "/workbench/#hardware");
  await page.getByRole("heading", {name:"Hardware", exact:true}).waitFor();
  await page.locator(".hw-page").waitFor();

  await page.getByRole("button", {name:"Add to library"}).first().click();
  const dialog = page.getByRole("dialog", {name:"Add to the library"});
  await dialog.locator('input[type="file"]').setInputFiles(archive);
  await dialog.getByText("Meshes resolve").waitFor();
  assert.match(await dialog.getByText(/URDF · roarm\.urdf · 8 files/).textContent(), /8 files/);
  assert.equal(await dialog.getByLabel("Name").inputValue(), "roarm_m3");
  await dialog.getByLabel("Name").fill("RoArm-M3");
  assert.equal(await dialog.getByLabel("Model ID").inputValue(), "roarm-m3");
  await dialog.getByLabel("Maker").fill("Waveshare");
  await dialog.getByRole("combobox", {name:"Type", exact:true}).click();
  await page.getByRole("option", {name:"Arm", exact:true}).click();
  await dialog.getByLabel("Tags").fill("desktop, 6-dof");
  await dialog.getByRole("button", {name:"Add to library", exact:true}).click();
  await dialog.waitFor({state:"detached"});

  const card = page.getByRole("link", {name:/RoArm-M3/});
  await card.waitFor();
  assert.match(await card.textContent(), /Waveshare · Arm/);
  await page.getByRole("button", {name:/Waveshare/}).click();
  assert.equal(await page.locator(".hw-card").count(), 1);
  await page.getByRole("button", {name:/Waveshare/}).click();

  await card.click();
  await page.getByRole("heading", {name:"RoArm-M3"}).waitFor();
  await page.getByRole("heading", {name:"Kinematics"}).waitFor();
  const canvas = page.getByRole("img", {name:/3D model of roarm_m3/});
  await canvas.waitFor();
  await page.waitForFunction(() => !document.querySelector(".hwv-status"), null, {timeout:20000});
  const slider = page.getByRole("slider").first();
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.getByRole("img", {name:/3D model/}).count(), 1);
  assert.ok(await page.getByText("Total mass 0.449 kg.").isVisible());

  await page.getByRole("link", {name:"Back to the library"}).click();
  await page.getByRole("tab", {name:/My devices/}).click();
  await page.getByRole("heading", {name:"Live in system"}).waitFor();
  assert.ok(await page.getByRole("switch", {name:/Include Depth camera/}).isVisible());
  await page.getByRole("tab", {name:/Sources/}).click();
  await page.getByText("Lab uploads").waitFor();
  assert.ok(await page.getByRole("button", {name:/MuJoCo Menagerie/}).isVisible());
  await verifyHardwarePackageAppearance(page, context, hosts.research);
  assert.deepEqual(errors, []);
  console.log("hardware library: upload, checks, save, 3D view and tabs pass");
} finally {
  await browser.close();
}
