// Preview geometry and full asset installation are independent requests.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { checkPreviewBytes } from "./preview-bytes.mjs";
import { checkMaterialPlacement } from "./material-placement.mjs";
import { checkAssetViewport, previewGlb } from "./asset-viewport.mjs";
const { origin } = JSON.parse(process.argv[2]);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
});
try {
  const page = await browser.newPage({
    viewport: { width: 1400, height: 900 },
  });
  const sha = "b".repeat(40),
    url = origin + "/workbench/?studio=scene&assets=online#simulation";
  let installed = false,
    downloads = 0,
    latest = false,
    selected = "",
    canManageAssets = true;
  const errors = [], thumbnailRequests = [], meshRequests = [];
  const originalRequests = [], posterRequests = [];
  const { original, poster } = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200; canvas.height = 600;
    const ctx = canvas.getContext("2d"), frame = ctx.createImageData(1200,600);
    let rng = 137;
    for (let i=0; i<frame.data.length; i++) {
      rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
      frame.data[i] = i % 4 === 3 ? 255 : rng >>> 24;
    }
    ctx.putImageData(frame,0,0);
    const small = document.createElement("canvas"); small.width=512; small.height=256;
    small.getContext("2d").drawImage(canvas,0,0,512,256);
    return { original:canvas.toDataURL("image/jpeg",.95).split(",")[1], poster:small.toDataURL("image/webp",.78).split(",")[1] };
  });
  const originalBytes = Buffer.from(original,"base64"), posterBytes=Buffer.from(poster,"base64");
  assert.ok(originalBytes.length > 640_000 && posterBytes.length <= 98_304);
  let geometry = false, releaseDelayed, finishDelayed;
  const delayedResponse = new Promise(resolve => { releaseDelayed = resolve; });
  const delayedFinished = new Promise(resolve => { finishDelayed = resolve; });
  await page.route("**/api/scenes/asset-mesh?**", async route => {
    const params = new URL(route.request().url()).searchParams;
    assert.equal(params.get("repository"), "test/props");
    assert.equal(params.get("revision"), sha);
    const pkg = params.get("package");
    meshRequests.push(pkg);
    if (pkg === "no-image") return route.fulfill({status:422,json:{error:"No display mesh"}});
    if (pkg === "object-0") await delayedResponse;
    try {
      await route.fulfill({contentType:"model/gltf-binary",body:previewGlb(pkg === "box" ? 1 : 2.6)});
    } finally {
      if (pkg === "object-0") finishDelayed();
    }
  });
  const changedRevision = "c".repeat(40);
  const placeholderPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAQAAAAEAAQAAAAB0CZXLAAAAH0lEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAvg0hAAABYOSdlwAAAABJRU5ErkJggg==",
    "base64",
  );
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/api/scenes/catalog", async (route) => {
    const response = await route.fetch(),
      data = await response.json();
    await route.fulfill({ json: { ...data, operator: true, can_manage_assets: canManageAssets } });
  });
  let holdSearch;
  await page.route("**/api/scenes/discover?**", async (route) => {
    if (holdSearch && await holdSearch === 503) return route.fulfill({status:503,json:{error:"Publisher busy"}});
    const p = new URL(route.request().url()).searchParams;
    if (!p.get("revision")) latest = true;
    const packages = p.get("q") === "missing" ? [] : p.get("q") === "filtered" ? ["object-8", "crate"] :
      ["box", "crate", "no-image", ...Array.from({ length: 40 }, (_, i) => "object-" + i)];
    const offset = Number(p.get("offset") || 0), pageSize = 32;
    return route.fulfill({
      json: {
        repository: "test/props",
        revision: p.get("revision") || sha,
        total: packages.length,
        matches: packages.length,
        offset,
        packages: packages.slice(offset, offset + pageSize),
        next_offset: offset + pageSize < packages.length ? offset + pageSize : null,
      },
    });
  });
  await page.route("**/api/scenes/asset-preview?**", (route) => {
    const p = new URL(route.request().url()).searchParams;
    selected = p.get("package");
    assert.ok([sha, changedRevision].includes(p.get("revision")));
    return route.fulfill({
      json: {
        source: {
          id: selected,
          repository: "test/props",
          revision: p.get("revision"),
          package: selected,
          entrypoint: selected + ".usd",
          label: selected,
          license: "CC0",
          size_m: [0.1, 0.1, 0.1],
        },
        catalog_revision: "catalog-pinned",
        package_bytes: 2097152,
        package_files: 11,
        asset_id: installed ? selected : null,
        installed,
        installable: true,
        publisher_url: "https://huggingface.co/datasets/test/props",
        thumbnail_url: "/api/scenes/asset-thumbnail?" + p,
        poster_url: "/api/scenes/asset-thumbnail?" + p + "&poster=1",
        mesh_url: geometry ? "/api/scenes/asset-mesh?" + p.toString() : null,
      },
    });
  });
  await page.route("**/api/scenes/asset-thumbnail?**", route => {
    const params = new URL(route.request().url()).searchParams;
    assert.equal(params.get("repository"), "test/props");
    assert.ok([sha, changedRevision].includes(params.get("revision")));
    if (params.get("poster") === "1") {
      posterRequests.push(params.get("package"));
      return route.fulfill({contentType:"image/webp",body:posterBytes});
    }
    if (!params.has("tile")) {
      originalRequests.push(params.get("package"));
      return route.fulfill({contentType:"image/jpeg",body:originalBytes});
    }
    thumbnailRequests.push([params.get("revision"), params.get("package")]);
    if (params.get("package") === "no-image")
      return route.fulfill({ status: 404, body: "No publisher image" });
    return route.fulfill({ contentType: "image/png", body: placeholderPng });
  });
  await page.route("**/api/scenes/assets/download", (route) => {
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(route.request().postDataJSON(), {
      repository: "test/props",
      revision: sha,
      package: "crate",
    });
    assert.equal(route.request().headers()["x-dozo-config"], "catalog-pinned");
    downloads++;
    installed = true;
    return route.fulfill({ json: { id: "crate", installed: true } });
  });
  await page.goto(url);
  const dialog = page.getByRole("dialog", { name: "Online asset library" }),
    button = (name) => dialog.getByRole("button", { name, exact: true });
  await dialog.getByRole("img", { name: "Publisher preview of box" }).waitFor();
  const defaultImage = dialog.getByRole("img",{name:"Publisher preview of box"});
  assert.equal(await defaultImage.evaluate(async img => { await img.decode(); return img.naturalWidth; }),512);
  assert.deepEqual(posterRequests,["box"]);
  assert.deepEqual(originalRequests,[]);
  assert.equal(latest, true);
  // Search rows have real decoded images before a subsequent package is selected.
  for (const name of ["box", "crate"])
    await button(name).locator("img").evaluate(image => image.decode());
  await button("no-image").locator('[title="Publisher image unavailable"]').waitFor();
  assert.ok(!thumbnailRequests.some(([, name]) => name === "object-19"));
  await button("object-19").scrollIntoViewIfNeeded();
  await button("object-19").locator("img").evaluate(image => image.decode());
  await button("crate").click();
  const image = dialog.getByRole("img", { name: "Publisher preview of crate" });
  await image.waitFor();
  await image.evaluate((e) => e.decode());
  const retainedPreview = await image.elementHandle();
  let finishSearch;
  holdSearch = new Promise(resolve => { finishSearch = resolve; });
  const nextRead = page.waitForRequest(req => req.url().includes("/api/scenes/discover?"));
  await button("Search packages").click();
  await nextRead;
  assert.ok(await retainedPreview.isVisible(), "The selected preview stays visible while the same search refreshes");
  assert.equal(await button("crate").getAttribute("aria-pressed"), "true");
  finishSearch(503);
  await dialog.getByText("Publisher busy").waitFor();
  assert.ok(await retainedPreview.isVisible(), "A publisher outage retains the verified preview");
  assert.ok(await button("Download to library").isDisabled());
  holdSearch = undefined;
  await button("Search packages").click();
  await page.waitForFunction(() => !document.querySelector(".online-card button.primary")?.disabled);
  assert.equal(await button("crate").getAttribute("aria-pressed"), "true", "Refreshing the same list preserves selection");
  for (const width of [1400, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const thumb = await button("crate").locator("img").evaluate(el => {
      const rect = el.getBoundingClientRect(), slot = el.parentElement.getBoundingClientRect();
      return { natural: el.naturalWidth, fits: rect.width <= slot.width + 1 && rect.height <= slot.height + 1 };
    });
    assert.deepEqual(thumb, { natural: 256, fits: true }, `Search thumbnail at ${width}px`);
    const bounds = await image.evaluate((element) => {
      const image = element.getBoundingClientRect();
      const container = element.parentElement.getBoundingClientRect();
      return {
        fits: image.top >= container.top && image.left >= container.left &&
          image.bottom <= container.bottom + 1 && image.right <= container.right + 1,
        visible: image.height > 0 && image.width > 0,
      };
    });
    assert.deepEqual(bounds, { fits: true, visible: true }, `Publisher image at ${width}px`);
  }
  await page.setViewportSize({ width: 1400, height: 900 });
  assert.equal(downloads, 0);
  await button("Download to library").click();
  await dialog.getByText("In local library", { exact: true }).waitFor();
  assert.equal(downloads, 1);
  await button("Back to editor").click();
  await page.waitForURL((u) => !u.searchParams.has("assets"));
  await page.goto(url);
  await dialog.getByText("In local library", { exact: true }).waitFor();
  await dialog.getByLabel("Find packages").fill("missing");
  await button("Search packages").click();
  await dialog.getByText("No packages match this search.").waitFor();
  installed = false;
  canManageAssets = false;
  await page.reload();
  await dialog.getByText("No packages match this search.").waitFor();
  assert.equal(await dialog.getByLabel("Find packages").inputValue(), "missing");
  await page.goto(url);
  await dialog.getByRole("img", { name: "Publisher preview of box" }).waitFor();
  assert.equal(await button("Download to library").isDisabled(), true);
  await dialog.getByLabel("Commit (optional)").fill(changedRevision);
  await button("Search packages").click();
  const newImage = button("box").locator('img[src*="' + changedRevision + '"]');
  await newImage.evaluate(image => image.decode());
  assert.ok(thumbnailRequests.some(([revision, pkg]) => revision === changedRevision && pkg === "box"));
  assert.equal(downloads, 1);
  geometry = true;
  assert.deepEqual(originalRequests, [], "Opening, selecting, downloading, filtering and reopening never prefetch the full publisher original");
  await checkAssetViewport(page, url, meshRequests, async () => { releaseDelayed(); await delayedFinished; });
  assert.deepEqual(originalRequests, ["box"], "Only the user opening Publisher image fetched the full source");
  assert.equal(downloads, 1, "3D previews never install full packages");
  await checkPreviewBytes();
  await checkMaterialPlacement(page, origin, url, sha);
  assert.deepEqual(errors, []);
  console.log(
    "Online library: head discovery, lazy thumbnails, interactive geometry, stale selection, context disposal, incomplete provider image, revision change, explicit download, reload, empty results and shared installation permissions passed",
  );
} finally {
  await browser.close();
}
