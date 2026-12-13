import assert from "node:assert/strict";
import { choose, reportGpu, selectedValue } from "./controls.mjs";

export async function workspaceAdapterForm(page, origin) {
  const button = name => page.getByRole("button", {name, exact:true});
  await button("Registered adapters").click();
  const pins = {};
  for (const name of ["servo-affine","tcp-height-score"]) {
    await button("Register adapter").click();
    await choose(page.getByLabel("Manifest template"), name);
    const response = page.waitForResponse(r => r.url().endsWith("/api/integrations/adapters") && r.request().method() === "POST");
    await button("Register version").click();
    const saved = await response;
    assert.equal(saved.status(),201);
    pins[name] = (await saved.json()).entry.digest;
  }
  let registryReads = 0;
  page.on("request", req => { if(req.url().endsWith("/adapters?view=scene")) registryReads++; });
  // The fixture host has no CUDA GPU. The adapter form is checked as if one were free.
  await reportGpu(page);
  await page.goto(origin+"/workbench/#simulation");
  await page.getByRole("navigation",{name:"Workspace"}).getByRole("link",{name:"Scene editor",exact:true}).click();
  await page.getByLabel("Scene name",{exact:true}).fill("Adapter bench");
  await button("Place RoArm-M3").click();
  await button("Save scene").click();
  await page.waitForURL(u => u.searchParams.has("scene"));
  await button("MuJoCo").click();
  assert.equal(registryReads,0);
  await button("Adapters").click();
  assert.equal(await button("Run simulation").isDisabled(),true);
  await choose(page.getByLabel("Controller",{exact:true}),pins["servo-affine"]);
  await choose(page.getByLabel("Terminal scorer",{exact:true}),pins["tcp-height-score"]);
  await page.getByLabel("Control intervals").fill("257");
  assert.equal(await button("Run simulation").isDisabled(),true);
  await page.getByLabel("Control intervals").fill("31");
  await page.getByLabel("Passing score").fill("0.86");
  assert.equal(await button("Run simulation").isEnabled(),true);
  await page.getByText("Save as a workspace task template",{exact:true}).click();
  await page.getByLabel("Template name",{exact:true}).fill("My adapter pair");
  const saving = page.waitForResponse(r => r.url().endsWith("/api/scenes/templates") && r.request().method()==="POST");
  await button("Save template").click();
  assert.equal((await saving).status(),201);
  await page.goto(origin+"/workbench/#simulation");
  await choose(page.getByLabel("Saved task template"), "My adapter pair");
  await page.getByRole("link",{name:"Open saved composition"}).click();
  await page.waitForFunction(() => document.querySelector('button[aria-label="Controller"]')?.value.length===64);
  assert.equal(await selectedValue(page.getByLabel("Controller",{exact:true})),pins["servo-affine"]);
  assert.equal(await selectedValue(page.getByLabel("Terminal scorer",{exact:true})),pins["tcp-height-score"]);
  assert.equal(await page.getByLabel("Control intervals").inputValue(),"31");
  assert.equal(await page.getByLabel("Passing score").inputValue(),"0.86");
  console.log("Workspace adapter registration, independent selection, validation and template reopening passed.");
}
