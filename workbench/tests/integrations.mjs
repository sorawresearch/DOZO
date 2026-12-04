import assert from "node:assert/strict";
import { workspaceAdapterForm } from "./scene-adapters.mjs";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const { research } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ channel: "chrome" });
try {
  const context = await browser.newContext({
    viewport: { width: 1450, height: 900 },
  });
  await signInFixture(context, research);
  const page = await context.newPage(),
    errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(research + "/workbench/#integrations");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = (name) => page.getByRole("dialog", { name, exact: true });
  await button("Register adapter").click();
  const template = page.getByRole("combobox", { name: "Manifest template" });
  if (await template.count()) {
    await template.click();
    const manifest = page.getByRole("textbox", {name: "Adapter manifest (JSON)", exact:true});
    const radial = page.getByRole("option", { name: "Radial Cartesian step", exact: true });
    if (await radial.count()) {
      await radial.click();
      assert.equal(JSON.parse(await manifest.inputValue()).adapter, "radial_step_v1");
      await template.click();
    }
    await page
      .getByRole("option", { name: "Cartesian gain", exact: true })
      .click();
    assert.equal(
      JSON.parse(await manifest.inputValue()).adapter,
      "dense_numpy_v1",
    );
  }
  await button("Register version").click();
  await page.getByRole("button", { name: /Cartesian gain.*1\.0\.0/ }).click();
  await page
    .getByLabel("Inference input (JSON)")
    .fill(JSON.stringify({ inputs: { state: [0.04, -0.02] } }));
  await button("Run inference").click();
  const result = JSON.parse(
    await page
      .getByRole("region", { name: "Inference result" })
      .locator("pre")
      .innerText(),
  );
  assert.ok(Math.abs(result.outputs.action[0] - 0.02) < 1e-7);
  assert.ok(Math.abs(result.outputs.action[1] + 0.01) < 1e-7);
  await button("Archive version").click();
  await button("Confirm change").click();
  await page.getByLabel("Include archived").check();
  await page.getByRole("button", { name: /Cartesian gain.*Archived/ }).click();
  await button("Restore version").click();
  await button("Confirm change").click();
  await button("Hub imports").click();
  await button("Import from Hub").click();
  await page.getByLabel("Repository ID").fill("example/gain");
  await page.getByLabel("File paths (optional)").fill("adapter.json");
  await button("Start import").click();
  await dialog("Import details")
    .getByRole("link", { name: "adapter.json" })
    .waitFor();
  await page
    .getByLabel("DOZO adapter manifest in this import")
    .fill("adapter.json");
  await button("Register from import").click();
  await button("Models").click();
  await page.getByRole("button", { name: /Imported gain.*1\.0\.0/ }).click();
  await dialog("Imported gain").getByText("Manifest and provenance").click();
  assert.match(
    await dialog("Imported gain").locator("details pre").innerText(),
    /example\/gain/,
  );
  await page.reload();
  await button("Hub imports").click();
  await page.getByRole("button", { name: /example\/gain.*Ready/i }).click();
  const file = dialog("Import details").getByRole("link", {
    name: "adapter.json",
  });
  const response = await context.request.get(
    new URL(await file.getAttribute("href"), research).href,
  );
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).kind, "model");
  await button("Delete import").click();
  await button("Confirm deletion").click();
  await page.getByText("No imports yet", { exact: true }).waitFor();
  await button("Registered adapters").click();
  await page.getByRole("button", { name: /Imported gain.*Active/ }).click();
  await button("Archive version").click();
  await button("Confirm change").click();
  await page.getByLabel("Include archived").check();
  await page.getByRole("button", { name: /Imported gain.*Archived/ }).click();
  await button("Delete archived version").click();
  await button("Confirm change").click();
  await dialog("Imported gain").waitFor({ state: "hidden" });
  await page
    .getByRole("button", { name: /Imported gain.*Archived/ })
    .waitFor({ state: "detached" });
  await button("Hardware telemetry").click();
  await page.getByRole("region", { name: "External observations" }).waitFor();
  await button("Integration guide").click();
  await page.getByRole("link", { name: "English guide" }).waitFor();
  await workspaceAdapterForm(page, research);
  assert.deepEqual(errors, []);
  console.log(
    "Integrations browser workflow passed registration, inference, archive/restore, verified import, provenance, reload and deletion.",
  );
} finally {
  await browser.close();
}
