// Compare actual browser rendering using the same geometry and texture at two opacities.
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "three/addons/libs/fflate.module.js";

export async function verifyHardwarePackageAppearance(page, context, origin) {
  const request = context.request;
  const base = origin + "/api/hardware/library";
  const action = { Origin: origin, "X-Workcell-Action": "hardware-library" };
  async function save(id, name, files) {
    const data = Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path, bytes]) =>
      [path, typeof bytes === "string" ? strToU8(bytes) : bytes]))));
    const uploaded = await request.post(base + "/packages", { data, headers: { ...action, "Content-Type": "application/zip" } });
    assert.equal(uploaded.status(), 200, await uploaded.text());
    const manifest = await uploaded.json();
    const saved = await request.post(base, { headers: action, data: { action: "save_entry", id, name, revision: null,
      manufacturer: "Fixture lab", category: "Sensor", package: manifest.id, source: null } });
    assert.equal(saved.status(), 200, await saved.text());
    return manifest;
  }
  async function open(id) {
    await page.goto(origin + "/workbench/?model=" + id + "#hardware");
    await page.reload(); // Open a new catalog snapshot, as a reader returning to the saved models would.
    const canvas = page.locator(".hwv-canvas canvas");
    await canvas.waitFor();
    await page.waitForFunction(() => !document.querySelector(".hwv-status"));
    await settle();
    return canvas;
  }
  const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8//8/AwMDEwMDAwMDAwAkBgMB/DXemwAAAABJRU5ErkJggg==", "base64");
  const colors = new Map();
  for (const [id, alpha] of [["lens-clear", 0.2], ["lens-opaque", 1]]) {
    const urdf = `<robot name="Fixture lens"><link name="body"><visual><geometry><box size=".05 .05 .05"/></geometry>
      <material name="lens"><color rgba=".2 .6 .9 ${alpha}"/><texture filename="../maps/lens.png"/></material>
      </visual></link></robot>`;
    const model = await save(id, id, { "desc/lens.urdf": urdf, "maps/lens.png": png });
    const image = page.waitForResponse(response => response.url().includes(model.id + "/files/maps/lens.png") && response.ok());
    const canvas = await open(id);
    await image;
    colors.set(id, await canvas.screenshot());
    await page.getByRole("button", {name:"Link frames", exact:true}).click();
    await settle();
    await page.getByRole("button", {name:"Shaded", exact:true}).click();
    await settle();
    assert.ok((await canvas.screenshot()).equals(colors.get(id)), "Shaded restores the publisher's opacity");
  }
  assert.ok(!colors.get("lens-clear").equals(colors.get("lens-opaque")), "Transparent and opaque packages render differently");

  const coords = new Float32Array([0,0,0, .1,0,0, 0,.1,0]);
  const mesh = {asset:{version:"2.0"}, scenes:[{nodes:[0]}], nodes:[{mesh:0}], meshes:[{primitives:[{attributes:{POSITION:0}}]}],
    buffers:[{uri:"positions.bin", byteLength:coords.byteLength}], bufferViews:[{buffer:0, byteLength:coords.byteLength}],
    accessors:[{bufferView:0, componentType:5126, count:3, type:"VEC3", min:[0,0,0], max:[.1,.1,0]}]};
  const mixed = await save("mixed-model", "Mixed format model", {"rig.xml":'<mujoco><compiler angle="degree"/><worldbody><body><joint name="pan" range="-90 90"/><joint type="slide" name="travel" range="0 .15"/></body></worldbody></mujoco>',
    "preview.gltf":JSON.stringify(mesh), "positions.bin":new Uint8Array(coords.buffer)});
  assert.equal(mixed.simulation.format, "MJCF");
  assert.equal(mixed.preview.format, "glTF");
  await open("mixed-model");
  await page.getByRole("cell", {name:"90°",exact:true}).waitFor();
  await page.getByRole("cell", {name:"0.15 m",exact:true}).waitFor();
  console.log("Hardware model fixtures: package-local texture, original alpha, mixed-format preview and physical units passed.");
}
