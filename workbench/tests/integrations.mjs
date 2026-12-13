// Operator flow: Integrations. Register an adapter version from a manifest template, run standalone
// inference, archive and restore it, import a pinned repository from Hugging Face, register an adapter
// from that import and read its provenance, delete the import and the archived version, then open
// Hardware telemetry, the Integration guide and the workspace adapter form (scene-adapters.mjs).
//
// Setup: settings_fixture.py runs this suite (all suites, or --integrations-only) with its hosts JSON
// as argv[2] and answers Hugging Face requests offline with the shipped Cartesian gain manifest as the
// example/gain repository, so the real import queue, verifier and registry run. The suite signs in as
// the fixture administrator. No browser routes are stubbed.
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
  /** The button labeled exactly `name`. */
  const button = (name) => page.getByRole("button", { name, exact: true });
  /** The open dialog titled exactly `name`. */
  const dialog = (name) => page.getByRole("dialog", { name, exact: true });
  // Each manifest template fills the manifest with its adapter; the radial template is optional.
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
  // The registered Cartesian gain answers standalone inference with the expected gains.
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
  // An archived version is listed only with Include archived and can be restored.
  await button("Archive version").click();
  await button("Confirm change").click();
  await page.getByLabel("Include archived").check();
  await page.getByRole("button", { name: /Cartesian gain.*Archived/ }).click();
  await button("Restore version").click();
  await button("Confirm change").click();
  await button("Hugging Face imports").click();
  await button("Import from Hugging Face").click();
  // Hugging Face resolves an exact repository revision; the form says where to find the ID.
  await page.getByText("Copy the exact ID from the repository's Hugging Face page", {exact:false}).waitFor();
  await page.getByLabel("Repository ID").fill("example/gain");
  await page.getByLabel("File paths (optional)").fill("adapter.json");
  await button("Start import").click();
  await dialog("Import details")
    .getByRole("link", { name: "adapter.json" })
    .waitFor();
  await page
    .getByLabel("DOZO adapter manifest in this import")
    .fill("adapter.json");
  // An adapter registered from the import keeps the repository in its provenance.
  await button("Register from import").click();
  await button("Models").click();
  await page.getByRole("button", { name: /Imported gain.*1\.0\.0/ }).click();
  await dialog("Imported gain").getByText("Manifest and provenance").click();
  assert.match(
    await dialog("Imported gain").locator("details pre").innerText(),
    /example\/gain/,
  );
  // After a reload the import is Ready, its pinned file downloads, and deleting it empties the list.
  await page.reload();
  await button("Hugging Face imports").click();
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
  // The imported adapter is archived, then deleted, and leaves the list.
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
