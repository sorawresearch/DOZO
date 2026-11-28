// Exercise the real Three.js decoder and both renderers using a pinned, embedded checker texture.
import assert from "node:assert/strict";
import { previewGlb } from "./asset-viewport.mjs";

async function visibleTexture(canvas) {
  // Read screenshot pixels after browser compositing, independently of renderer state.
  const png = (await canvas.screenshot()).toString("base64");
  return canvas.evaluate(async (_, content) => {
    const image = new Image();
    image.src = "data:image/png;base64," + content;
    await image.decode();
    const pixels = document.createElement("canvas");
    pixels.width = image.width; pixels.height = image.height;
    const ctx = pixels.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const rgba = ctx.getImageData(0, 0, pixels.width, pixels.height).data;
    let pink = 0, cyan = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const [r,g,b] = [rgba[i],rgba[i+1],rgba[i+2]];
      if (r > g+45 && b > g+34 && r > 100) pink++;
      if (g > r+45 && b > r+45 && g > 100) cyan++;
    }
    return [pink, cyan];
  }, png);
}

export async function checkMaterialPlacement(page, origin, url, sha) {
  const pinned = "/api/scenes/asset-material?repository=test%2Fprops&revision=" + sha + "&package=box";
  const stale = pinned.replace(sha, "d".repeat(40));
  const session = await page.context().newCDPSession(page);
  await session.send("Network.enable");
  await session.send("Network.setCacheDisabled", {cacheDisabled:true});
  const glbTransfers = [];
  session.on("Network.requestWillBeSent", ({request}) => {
    const url = new URL(request.url);
    if (["/api/scenes/asset-material", "/api/scenes/asset-mesh"].includes(url.pathname))
      glbTransfers.push([url.pathname, url.searchParams.get("package")]);
  });
  const requests = [];
  const confirmations = [];
  let archive = false, failMaterials = false, holdMaterial;
  await page.route("**/api/scenes/asset-material?**", async route => {
    if (holdMaterial) await holdMaterial;
    if (failMaterials) return route.fulfill({status:503,json:{error:"Material not available"}});
    assert.equal(new URL(route.request().url()).searchParams.get("revision"), sha);
    const key = new URL(route.request().url()).search;
    const headers = {"Cache-Control":"private, no-cache, must-revalidate","ETag":'"checked-' + key + '"'};
    if (route.request().headers()["if-none-match"] === headers.ETag) {
      confirmations.push(key);
      return route.fulfill({status:304,headers});
    }
    requests.push(key);
    await route.fulfill({contentType:"model/gltf-binary",headers,body:previewGlb(1,true)});
  });
  await page.route("**/api/scenes/asset-preview?**", async route => {
    const pkg = new URL(route.request().url()).searchParams.get("package");
    await route.fulfill({json:{source:{package:pkg,repository:"test/props",revision:sha,label:pkg,license:"CC0"}, package_bytes:1024,package_files:1,
      material_url:pinned.replace("package=box", "package=" + pkg), mesh_url:pinned.replace("asset-material","asset-mesh").replace("package=box", "package=" + pkg),
      thumbnail_url:pinned.replace("asset-material","asset-thumbnail").replace("package=box","package=" + pkg),
      poster_url:pinned.replace("asset-material","asset-thumbnail").replace("package=box","package=" + pkg) + "&poster=1",installed:true}});
  });
  // Use a builtin's normal file persistence and supply independent current/pinned media as the service does.
  const media = {kind:"usd",label:"Checker model",size_m:[1,1.6,1],installed:true};
  await page.route("**/api/scenes/catalog", async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({json:{...data,operator:true,assets:data.assets.map(asset => asset.id === "cube"
      ? {...asset,...media,material_url:archive ? stale : pinned} : asset)}});
  });
  await page.route(/\/api\/scenes\/scene-[0-9a-f]{64}$/, async route => {
    const record = await (await route.fetch()).json();
    if (record.assets?.cube) Object.assign(record.assets.cube,media,{material_url:pinned});
    await route.fulfill({json:record});
  });
  await page.goto(url);
  const dialog = page.getByRole("dialog",{name:"Online asset library"});
  const gallery = dialog.locator('.online-photo[data-preview-state="ready"] canvas');
  const button = name => dialog.getByRole("button",{name,exact:true});
  const delay = await page.evaluate(async () => (await (await fetch("/api/scenes/catalog")).json()).limits.preview_selection_delay_ms);
  const expectPoster = async (pkg, expectedTransfers) => {
    await dialog.getByRole("img",{name:"Publisher preview of " + pkg}).evaluate(img => img.decode());
    await button("Preview in 3D").waitFor();
    // Wait past the configured selection delay to catch any scheduled conversion/download.
    await page.waitForTimeout(delay + 180);
    assert.equal(glbTransfers.length, expectedTransfers, "Poster state must not request geometry or materials: " + pkg);
  };
  await expectPoster("box", 0);
  await button("Preview in 3D").focus();
  await page.keyboard.press("Enter");
  await gallery.waitFor();
  const colors = async canvas => {
    const [pink,cyan] = await visibleTexture(canvas);
    assert.ok(pink > 60 && cyan > 60, 'Expected both embedded texture colors, found ' + [pink,cyan]);
  };
  await colors(gallery);
  assert.equal(requests.length,1);
  const firstCanvas = await gallery.elementHandle();
  await button("crate").click();
  await dialog.locator('.online-photo[data-preview-state="ready"][data-mesh-url*="package=crate"]').waitFor();
  assert.ok(await gallery.evaluate((canvas, initial) => canvas === initial, firstCanvas), "Explicit selection reuses the renderer");
  await firstCanvas.dispose();
  await colors(gallery);
  assert.deepEqual(glbTransfers, [["/api/scenes/asset-material","box"], ["/api/scenes/asset-material","crate"]]);
  await button("Next").click();
  await expectPoster("object-29", 2);
  await button("Previous").click();
  await expectPoster("box", 2);
  await dialog.getByLabel("Find packages").fill("filtered");
  await button("Search packages").click();
  await expectPoster("object-8", 2);
  await dialog.getByLabel("Find packages").fill("");
  await button("Search packages").click();
  await expectPoster("box", 2);
  await button("Close").click();
  await page.getByRole("button",{name:"Browse asset sources"}).click();
  await expectPoster("box", 2);
  await button("Preview in 3D").click();
  await gallery.waitFor();
  await colors(gallery);
  assert.equal(glbTransfers.length, 3, "Explicit re-view revalidates the saved representation");
  assert.equal(confirmations.length, 1);
  assert.equal(requests.length, 2, "Cached model body is reused after the gateway confirms access");
  console.log("Online asset preview CDP: 0 GLB requests on open; 1 body per explicitly selected model; no GLB on paging, filtering or passive reopen; one body-free validation on explicit re-view.");
  await dialog.getByRole("button",{name:"Close",exact:true}).click();
  const stage = page.getByRole("img",{name:"3D scene viewport"});
  const handle = page.locator('[draggable=true][data-asset="cube"]');
  await handle.dragTo(stage);
  await page.getByRole("button",{name:"Fit scene"}).click();
  await colors(stage);
  await handle.dragTo(stage,{targetPosition:{x:100,y:150}});
  await page.getByRole("button",{name:"cube-2",exact:true}).waitFor();
  assert.equal(requests.length,2,"gallery and both scene objects share one transfer per unique model with browser HTTP cache disabled");
  await page.getByLabel("Scene name",{exact:true}).fill("Pinned checker material");
  await page.getByRole("button",{name:"Save scene",exact:true}).click();
  await page.waitForURL(u=>/^scene-[0-9a-f]{64}$/.test(u.searchParams.get("scene")||""));
  archive=true;
  await Promise.all([page.waitForResponse(r=>r.url().includes(pinned)),page.reload()]);
  await page.getByRole("button",{name:"cube-2",exact:true}).waitFor();
  await page.getByRole("button",{name:"Fit scene"}).click();
  await colors(stage);
  assert.equal(requests.at(-1), new URL(pinned, origin).search, "saved revision must load its pinned material after the catalog changes");
  failMaterials=true;
  await page.goto(url);
  await button("Preview in 3D").click();
  await dialog.getByText("Geometry only",{exact:true}).waitFor();
  failMaterials=false;
  let finishMaterial;
  holdMaterial = new Promise(resolve => { finishMaterial = resolve; });
  const beforeRetry = await gallery.elementHandle();
  const retryRead = page.waitForRequest(req => req.url().includes("/api/scenes/asset-material?"));
  await dialog.getByRole("button",{name:"Retry materials"}).click();
  await retryRead;
  assert.ok(await beforeRetry.isVisible(), "Known geometry remains interactive during a material retry");
  finishMaterial();
  await dialog.getByText("Geometry only",{exact:true}).waitFor({state:"hidden"});
  await gallery.waitFor();
  assert.ok(await gallery.evaluate((canvas, prior) => canvas === prior, beforeRetry));
  await beforeRetry.dispose();
  await colors(gallery);
  await session.detach();
}
