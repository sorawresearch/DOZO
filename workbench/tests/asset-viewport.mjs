// A tiny indexed tetrahedron gives orbit and zoom changes a measurable silhouette.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export function previewGlb(width, textured = false) {
  const positions = new Float32Array([0,0,0, width,0,0, 0,1,0, 0,0,1.6]);
  const indices = new Uint16Array([0,2,1, 0,1,3, 0,3,2, 1,2,3]);
  const uv = new Float32Array([.05,.05,.95,.05,.5,.95,.05,.8]);
  // Magenta/cyan checker, 8 × 8 pixels. Both hues must survive the GPU texture path.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAJUlEQVR4nGN8zbucAQakTljC2UwMOADpEoysVx/AOc8sjtPCDgBg9AZoOCq6VgAAAABJRU5ErkJggg==", "base64");
  const raw = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(indices.buffer),
    ...(textured ? [Buffer.from(uv.buffer), png] : [])]);
  const binary = Buffer.alloc(Math.ceil(raw.byteLength/4)*4);
  raw.copy(binary);
  const manifest = {
    asset: {version:"2.0"}, scene:0, scenes:[{nodes:[0]}], nodes:[{mesh:0}],
    meshes:[{primitives:[{attributes:{POSITION:0},indices:1}]}],
    buffers:[{byteLength:binary.length}],
    bufferViews:[
      {buffer:0,byteOffset:0,byteLength:positions.byteLength,target:34962},
      {buffer:0,byteOffset:positions.byteLength,byteLength:indices.byteLength,target:34963},
    ],
    accessors:[
      {bufferView:0,componentType:5126,count:4,type:"VEC3",min:[0,0,0],max:[width,1,1.6]},
      {bufferView:1,componentType:5123,count:indices.length,type:"SCALAR"},
    ],
  };
  if (textured) {
    const offset = positions.byteLength + indices.byteLength;
    manifest.bufferViews.push({buffer:0,byteOffset:offset,byteLength:uv.byteLength,target:34962},
      {buffer:0,byteOffset:offset+uv.byteLength,byteLength:png.byteLength});
    manifest.accessors.push({bufferView:2,componentType:5126,count:4,type:"VEC2"});
    manifest.images=[{bufferView:3,mimeType:"image/png"}];
    manifest.samplers=[{magFilter:9728,minFilter:9728}];
    manifest.textures=[{source:0,sampler:0}];
    manifest.materials=[{doubleSided:true,pbrMetallicRoughness:{baseColorTexture:{index:0},metallicFactor:0,roughnessFactor:.9}}];
    const primitive=manifest.meshes[0].primitives[0];
    primitive.attributes.TEXCOORD_0=2;
    primitive.material=0;
    manifest.scenes[0].extras={appearance:{status:"authored",imageCount:1,materialCount:1,warnings:[]}};
  }
  const json = Buffer.from(JSON.stringify(manifest)), padded = Buffer.alloc(Math.ceil(json.length/4)*4, 32);
  json.copy(padded);
  const header = Buffer.alloc(12);
  header.write("glTF"); header.writeUInt32LE(2,4);
  header.writeUInt32LE(12+8+padded.length+8+binary.length,8);
  const chunk = (body, type) => {
    const head=Buffer.alloc(8);
    head.writeUInt32LE(body.length); head.writeUInt32LE(type,4);
    return Buffer.concat([head,body]);
  };
  return Buffer.concat([header,chunk(padded,0x4e4f534a),chunk(binary,0x004e4942)]);
}

export async function checkAssetViewport(page, url, meshRequests, releaseDelayed) {
  await page.goto(url);
  const dialog = page.getByRole("dialog",{name:"Online asset library"});
  const choice = name => dialog.getByRole("button",{name,exact:true});
  const ready = dialog.locator('.online-photo[data-preview-state="ready"]');
  const canvas = dialog.locator("canvas");
  await choice("Preview in 3D").click();
  await ready.waitFor();
  assert.deepEqual(meshRequests,["box"], "only the selected package loads geometry");
  const first = await canvas.elementHandle();
  const gl = await first.evaluateHandle(c=>c.getContext("webgl2"));
  const capture = async () => createHash("sha256").update(await canvas.screenshot()).digest("hex");
  const front=await capture();
  const box=await canvas.boundingBox(), start={x:box.x+box.width/2,y:box.y+box.height/2};
  await page.mouse.move(start.x,start.y); await page.mouse.down();
  await page.mouse.move(start.x+58,start.y-24,{steps:7}); await page.mouse.up();
  const rotated=await capture();
  assert.notEqual(rotated,front,"orbit changes actual canvas pixels");
  await page.mouse.wheel(0,-100);
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.notEqual(await capture(),rotated,"wheel zoom changes actual canvas pixels");
  await choice("Reset preview view").click();
  await choice("Publisher image").click();
  assert.equal(await dialog.getByRole("img", {name:"Publisher preview of box"}).evaluate(async img => {
    await img.decode(); return img.naturalWidth;
  }),1200, "Publisher image opens the original resolution");
  await choice("3D view").click();
  assert.ok(await canvas.evaluate((node, initial) => node===initial, first));
  await choice("crate").click();
  await dialog.locator('.online-photo[data-preview-state="ready"][data-mesh-url*="package=crate"]').waitFor();
  assert.ok(await canvas.evaluate((node, initial) => node===initial,first), "one canvas across asset selections");
  assert.notEqual(await capture(),front,"selected geometry is replaced");
  // Leave a request pending while selecting a failed and then a valid model.
  await Promise.all([
    page.waitForRequest(req=>req.url().includes("/asset-mesh?") &&
      new URL(req.url()).searchParams.get("package")==="object-0"),
    choice("object-0").click(),
  ]);
  await choice("no-image").click();
  await dialog.locator('.online-photo[data-preview-state="error"]').waitFor();
  await dialog.getByRole("img", {name:"Publisher preview of no-image"}).evaluate(img => img.decode());
  // `ready` follows glTF decoding. The on-demand renderer draws on its next frame,
  // and a composited screenshot can still show the preceding image or button transition.
  // Sample the *actual model framebuffer* after its indexed WebGL draw, before discard.
  const rendered = await gl.evaluateHandle(ctx => {
    const state = { rgba: null };
    const original = ctx.drawElements;
    ctx.drawElements = function(...args) {
      original.apply(this,args);
      if (this.getParameter(this.DRAW_FRAMEBUFFER_BINDING) !== null) return;
      const rgba = new Uint8Array(this.drawingBufferWidth * this.drawingBufferHeight * 4);
      this.readPixels(0,0,this.drawingBufferWidth,this.drawingBufferHeight,this.RGBA,this.UNSIGNED_BYTE,rgba);
      state.rgba = rgba;
    };
    return state;
  });
  const pixelDigest = () => rendered.evaluate(async ({rgba}) => {
    if (!rgba || !rgba.some((value,i)=>i % 4 === 3 && value > 0)) throw Error("Missing model pixels");
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",rgba))).join(",");
  });
  await choice("box").click();
  await dialog.locator('.online-photo[data-preview-state="ready"][data-mesh-url*="package=box"]').waitFor();
  assert.ok(await canvas.evaluate((node, initial) => node===initial,first));
  await page.waitForFunction(state=>state.rgba !== null, rendered);
  const restored = await pixelDigest();
  await releaseDelayed();
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  assert.ok((await ready.getAttribute("data-mesh-url")).includes("package=box"));
  assert.equal(await pixelDigest(), restored, "obsolete response must leave the selected object intact");
  await rendered.dispose();
  await dialog.getByRole("button",{name:"Close",exact:true}).click();
  await dialog.waitFor({state:"detached"});
  await page.waitForFunction(ctx=>ctx.isContextLost(), gl);
  await first.dispose(); await gl.dispose();
}
