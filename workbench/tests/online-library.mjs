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
    discoveries = 0,
    canManageAssets = true;
  const errors = [], thumbnailRequests = [], meshRequests = [];
  const originalRequests = [], posterRequests = [], previewRequests = [];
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
    discoveries++;
    if (holdSearch && await holdSearch === 503) return route.fulfill({status:503,json:{error:"Publisher busy"}});
    const p = new URL(route.request().url()).searchParams;
    if (!p.get("revision")) latest = true;
    const packages = p.get("q") === "missing" ? [] : p.get("q") === "filtered" ? ["object-8", "crate"] :
      ["box", "crate", "no-image", ...Array.from({ length: 25 }, (_, i) => "object-" + i),
        "airSystem_compressor_d01", "appliance_charcoalStove_taiwanese_a01",
        "appliance_dishwasher_a01", "appliance_dishwasher_b01",
        ...Array.from({ length: 11 }, (_, i) => "object-" + (i + 29))];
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
  let releasePreview, finishPreview;
  const delayedPreview = new Promise(resolve => { releasePreview = resolve; });
  const previewFinished = new Promise(resolve => { finishPreview = resolve; });
  await page.route("**/api/scenes/asset-preview?**", async (route) => {
    const p = new URL(route.request().url()).searchParams;
    const selected = p.get("package");
    previewRequests.push(selected);
    if (selected === "object-19") await delayedPreview;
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
    }).finally(() => { if (selected === "object-19") finishPreview(); });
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
  let failure = "";
  await page.route("**/api/scenes/assets/download", (route) => {
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(route.request().postDataJSON(), {
      repository: "test/props",
      revision: sha,
      package: "crate",
    });
    assert.equal(route.request().headers()["x-dozo-config"], "catalog-pinned");
    if (failure) return route.fulfill({status: 409, json: {error: failure}});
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
  const appliance = dialog.getByRole("region", { name: "Appliance", exact: true });
  assert.equal(await appliance.getByRole("button").count(), 3);
  await appliance.getByRole("button", { name: "appliance_dishwasher_b01" }).waitFor();
  await dialog.getByRole("heading", { name: "Air System", exact: true }).waitFor();
  await button("object-19").evaluate(row => row.scrollIntoView({ block: "center" }));
  await button("object-19").locator("img").evaluate(image => image.decode());
  await page.evaluate(() => document.fonts.ready);
  const layout = () => dialog.evaluate(panel => {
    const rect = node => {
      const { x, y, width, height, bottom } = node.getBoundingClientRect();
      return { x, y, width, height, bottom };
    };
    const list = panel.querySelector(".online-choices");
    return {
      frame: rect(panel), list: rect(list), scroll: list.scrollTop,
      pages: rect(panel.querySelector(".online-pages")),
      photo: rect(panel.querySelector(".online-photo")),
      actions: rect(panel.querySelector(".online-actions")),
    };
  });
  const before = await layout();
  assert.ok(before.scroll > 0 && before.list.height > 300, "The list uses all available height");
  assert.ok(Math.abs(before.actions.bottom - before.pages.bottom) < 1, "Pagination aligns with the bottom of the preview");
  assert.ok(before.pages.y - before.list.bottom < 12, "No unused space below the scrollable list");
  const controls = await dialog.locator(".online-details h3, .online-links a, .online-edit, .online-actions button").elementHandles();
  assert.equal(controls.length, 4);
  await Promise.all([
    page.waitForRequest(req => req.url().includes("/asset-preview?") && req.url().includes("package=object-19")),
    button("object-19").click(),
  ]);
  await dialog.getByRole("img", { name: "Package thumbnail of object 19" }).evaluate(img => img.decode());
  assert.deepEqual(await layout(), before, "Slow package metadata leaves the dialog, image, controls and list in place");
  assert.ok(await button("Download to library").isDisabled());
  assert.ok(await button("Edit package details").isDisabled());
  assert.ok(await button("Package details").isDisabled(), "An unresolved package must not open an unrelated blank entry");
  assert.equal(await dialog.locator(".online-links a").getAttribute("href"), null);
  assert.ok(await dialog.evaluate((panel, nodes) => nodes.every(n => panel.contains(n)), controls));
  await button("object-20").click();
  const current = dialog.getByRole("img", { name: "Publisher preview of object-20" });
  await current.evaluate(img => img.decode());
  releasePreview();
  await previewFinished;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(await current.isVisible(), "A late first response cannot replace a newer selection");
  assert.deepEqual(await layout(), before);
  assert.ok(await dialog.evaluate((panel, nodes) => nodes.every(n => panel.contains(n)), controls));
  for (const control of controls) await control.dispose();

  const previewNode = await current.elementHandle();
  await button("Package details").click();
  const displayName = dialog.getByLabel("Display name");
  assert.equal(await displayName.inputValue(), "object-20");
  assert.equal(await dialog.getByLabel("Package directory").inputValue(), "object-20");
  await displayName.fill("Draft package");
  await button("Browse dataset").click();
  assert.deepEqual(await layout(), before);
  await button("Package details").click();
  assert.equal(await displayName.inputValue(), "Draft package");
  const discard = page.getByRole("alertdialog", {name: "Discard unsaved package details?"});
  await page.keyboard.press("Escape");
  await discard.getByRole("button", {name: "Keep editing"}).click();
  assert.equal(await displayName.inputValue(), "Draft package");
  await button("Start blank").click();
  await discard.getByRole("button", {name: "Discard changes"}).click();
  assert.equal(await displayName.inputValue(), "");
  await button("Register source").click();
  assert.ok(await dialog.locator("input[name=id]").evaluate(el => el === document.activeElement && el.getAttribute("aria-invalid") === "true"));
  await button("Use selected package").click();
  assert.ok(await button("Register source").isEnabled());
  assert.equal(await dialog.getByLabel("Package directory").inputValue(), "object-20");
  await button("Browse dataset").click();
  assert.ok(await previewNode.isVisible(), "Tab switches retain the preview node");
  assert.deepEqual(await layout(), before);
  const grip = button("Resize window");
  const corner = await grip.boundingBox();
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await page.mouse.down();
  await page.mouse.move(corner.x + corner.width / 2 + 40, corner.y + corner.height / 2 + 24, { steps: 5 });
  await page.mouse.up();
  const expanded = await layout();
  assert.ok(expanded.frame.width > before.frame.width && expanded.frame.height > before.frame.height);
  assert.ok(expanded.list.height > before.list.height && expanded.photo.height > before.photo.height);
  assert.ok(Math.abs(expanded.actions.bottom - expanded.pages.bottom) < 1);
  await grip.press("Enter");
  assert.deepEqual(await layout(), before);
  assert.ok(await previewNode.isVisible());
  await previewNode.dispose();
  assert.equal(discoveries, 1, "Previewing, switching tabs and resizing never repeat discovery");
  assert.deepEqual(previewRequests, ["box", "object-19", "object-20"]);
  assert.deepEqual(posterRequests, ["box", "object-20"]);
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
  await button("Package details").click();
  assert.equal(await dialog.getByLabel("Package directory").inputValue(), "crate", "A new selection replaces the previous unedited form");
  await button("Browse dataset").click();
  for (const width of [1400, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const resized = await layout();
    if (width <= 390) {
      assert.ok(resized.pages.bottom <= resized.photo.y, "Narrow layouts stack list and preview");
      assert.ok(resized.list.height >= 200, "The narrow list has room for multiple rows");
    }
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && [...el.querySelectorAll(".dialog-body,.online-card,.online-list")]
      .every(section => section.scrollWidth <= section.clientWidth)), "No horizontal overflow at " + width + "px");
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
  await page.setViewportSize({ width: 320, height: 568 });
  await button("Edit package details").click();
  assert.ok(await dialog.locator(".source-heading").evaluate(el =>
    document.activeElement === el && el.getBoundingClientRect().top >= el.closest(".dialog-body").getBoundingClientRect().top
      && el.closest(".dialog-body").scrollTop === 0), "Open at the start of the form after scrolling to a package");
  assert.equal(await displayName.inputValue(), "crate");
  await button("Browse dataset").click();
  await page.setViewportSize({ width: 1400, height: 900 });
  assert.equal(downloads, 0);
  const notices = dialog.locator(".toast-stack .toast.tone-danger");
  for (const message of ["Library busy", "Library busy", "Package changed"]) {
    failure = message;
    const response = page.waitForResponse(r => r.url().endsWith("/api/scenes/assets/download"));
    await button("Download to library").click();
    await response;
    await notices.first().getByText(message, {exact: true}).waitFor();
  }
  assert.equal(await notices.count(), 2, "Repeated failures share one notification");
  assert.ok(await notices.first().evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.top >= 0 && box.top < 36 && box.right <= innerWidth && box.right > innerWidth - 36
      && el.contains(document.elementFromPoint(box.x + 25, box.y + 20));
  }), "The front notification is visible above the dialog at the top right of the viewport");
  await notices.first().getByRole("button", {name: "Dismiss"}).click();
  await notices.getByText("Library busy").waitFor();
  await notices.getByRole("button", {name: "Dismiss"}).click();
  failure = "";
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
  // Disabling USD prevents an otherwise authorized install, while browsing and placement stay available.
  canManageAssets = true;
  await page.route("**/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await response.text() +
      "\nwindow.dozoSite.research_components = { ...window.dozoSite.research_components, usd: false };" });
  }, { times: 1 });
  await page.goto(url);
  await dialog.getByText(/Downloads require the USD runtime/).waitFor();
  assert.ok(await button("Download to library").isDisabled());
  assert.ok(await button("Edit package details").isEnabled());
  await dialog.locator('.online-photo[data-preview-state="ready"]').waitFor();
  await button("Close").click();
  assert.ok(await page.getByRole("button", { name: "Download White corrugated box" }).isDisabled());
  assert.ok(await page.getByRole("button", { name: "Place Yellow cube" }).isEnabled());
  assert.equal(downloads, 1);
  await checkPreviewBytes();
  await checkMaterialPlacement(page, origin, url, sha);
  assert.deepEqual(errors, []);
  console.log(
    "Online library: head discovery, grouped lists, stable delayed selection, form retention, resizing, lazy thumbnails, interactive geometry, stale selection, context disposal, incomplete provider image, revision change, explicit download, reload, empty results and shared installation permissions passed",
  );
} finally {
  await browser.close();
}
