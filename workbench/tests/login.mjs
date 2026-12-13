// Use an isolated authority and ordinary operator actions on the research gateway.
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
import { openAccountItem } from "./account-menu.mjs";
import { chromium } from "playwright-core";
import { randomBytes, createHmac } from "node:crypto";

const hosts = JSON.parse(process.argv[2]);
const password = process.env.DOZO_TEST_ACCOUNT_PASSWORD;
const memberPassword = randomBytes(24).toString("hex");
assert.ok(password);
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const errors = [];
function totp(secret) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret].map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac("sha1", key).update(counter).digest(),
    start = digest.at(-1) & 15;
  return ((digest.readUInt32BE(start) & 0x7fffffff) % 1000000).toString().padStart(6, "0");
}
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  const form = () => page.getByRole("form", { name: "Sign in" });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const dialog = () => page.getByRole("dialog");
  const fill = async (user, pw) => {
    await page.getByLabel("Account ID").fill(user);
    await page.getByLabel("Password", { exact: true }).fill(pw);
    await button("Sign in").click();
  };
  const select = async (label, item, scope = page) => {
    await scope.getByRole("combobox", { name: label, exact: true }).click();
    await page.getByRole("option", { name: item, exact: true }).click();
  };
  const entry = "/workbench/?from=bookmark#access";
  const requests = [];
  page.on("request", req => {
    if (/^https?:/.test(req.url()) && new URL(req.url()).origin === hosts.workcell) requests.push(req.url());
  });
  await page.goto(hosts.workcell + entry);
  await form().waitFor();
  assert.equal(new URL(page.url()).pathname, "/login");
  assert.equal(new URL(page.url()).searchParams.get("next"), entry);
  assert.equal((await context.request.get(hosts.research + "/api/rgb.jpg")).status(), 401);
  assert.equal((await context.request.get(hosts.research + "/api/monitor")).status(), 401);
  for (const path of ["/workbench/site.js", "/api/auth/session"]) {
    assert.equal((await context.request.get(hosts.workcell + path)).status(), 404);
  }
  assert.equal(await page.getByRole("navigation").count(), 0);
  const wordmark = await page.locator(".login-intro .brand b").evaluate((el) => [el.textContent, parseFloat(getComputedStyle(el).fontSize)]);
  assert.deepEqual(wordmark, ["OZO", 34]);
  const ink = await page.locator(".login-intro .brand").evaluate((el) => {
    // The D's ink spans the capitals of OZO: its stem from cap height down to the baseline.
    const b = el.querySelector("b"), svg = el.querySelector(".dozo-mark"), stem = svg.querySelector("path");
    const probe = document.createElement("i");
    probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
    b.appendChild(probe); const baseline = probe.getBoundingClientRect().top; probe.remove();
    const cs = getComputedStyle(b), ctx = document.createElement("canvas").getContext("2d");
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const box = svg.getBoundingClientRect(), k = box.height / 96, bb = stem.getBBox(), half = parseFloat(getComputedStyle(stem).strokeWidth) / 2;
    return { top: box.top + (bb.y - half) * k, bottom: box.top + (bb.y + bb.height + half) * k,
      capTop: baseline - ctx.measureText("Z").actualBoundingBoxAscent, baseline };
  });
  assert.ok(Math.abs(ink.top - ink.capTop) <= 1 && Math.abs(ink.bottom - ink.baseline) <= 1, JSON.stringify(ink));
  // The form is centered in its own column. On phones the live scene sits above it.
  const intro = await page.locator(".login-intro").boundingBox(), panel = await form().boundingBox();
  assert.ok(Math.abs(intro.width - 1440 * 1.35 / 2.35) <= 1);
  assert.ok(Math.abs(panel.x + panel.width / 2 - (intro.width + 1440) / 2) <= 1);
  for (const [width, height] of [[320, 568], [375, 667], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const canvas = await page.locator(".login-scene canvas").boundingBox();
    const fields = await form().boundingBox();
    assert.ok(canvas.height > 0 && canvas.y + canvas.height <= fields.y);
    assert.ok(fields.x >= 0 && fields.x + fields.width <= width && fields.y + fields.height <= height);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.ok(await page.getByRole("img", { name: "DOZO by CyPhAI Labs" }).isVisible());
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await page.getByRole("link", { name: /register|sign up/i }).count(), 0);
  await button("Show password").click();
  assert.equal(await page.getByLabel("Password", { exact: true }).getAttribute("type"), "text");
  await button("Hide password").click();
  // Messages sit under their field and the form keeps its top edge; focus goes to the field to fix.
  assert.equal(await page.title(), "Sign in · DOZO");
  await page.getByText("Keep me signed in on this device", { exact: true }).waitFor();
  const formTop = (await form().boundingBox()).y;
  await button("Sign in").click();
  await form().locator("#signin-user-error").getByText("Enter your account ID.").waitFor();
  assert.equal(await page.getByLabel("Account ID").evaluate(el => el === document.activeElement && el.getAttribute("aria-invalid")), "true");
  await fill("admin", "incorrect");
  await form().locator("#signin-password-error[role=alert]").waitFor();
  const passwordInput = page.getByLabel("Password", { exact: true });
  await page.waitForFunction(() => document.activeElement?.getAttribute("name") === "password");
  assert.equal(await passwordInput.getAttribute("aria-describedby"), "signin-password-error");
  assert.equal(await page.getByLabel("Account ID").getAttribute("aria-invalid"), "true");
  assert.equal((await form().boundingBox()).y, formTop, "An error leaves the form in place");
  await fill("admin", password);
  await button("My permissions").click();
  const permissions = page.getByRole("dialog", { name: "My permissions" });
  await permissions.getByRole("cell", { name:"Manage", exact:true }).waitFor();
  await page.keyboard.press("Escape");
  await openAccountItem(page, "Settings");
  const securitySettings = page.getByRole("dialog",{name:"Settings",exact:true});
  // Personal security lives on Account & access; Settings only links there.
  await securitySettings.getByRole("link",{name:"Account & access",exact:true}).waitFor();
  assert.equal(await securitySettings.getByRole("button",{name:"Security",exact:true}).count(),0);
  await securitySettings.getByRole("button",{name:"Sign-in policy",exact:true}).click();
  await select("Allowed sign-in", "Operator device or enrolled authenticator", securitySettings);
  await securitySettings.getByRole("button",{name:"Save changes"}).click();
  await securitySettings.getByText("All changes saved").waitFor();
  assert.equal((await (await context.request.get(hosts.research+"/api/auth/factory-policy")).json()).mode,"operator_or_authenticator");
  await select("Allowed sign-in","Operator device",securitySettings);
  await securitySettings.getByRole("button",{name:"Close",exact:true}).last().click();
  await page.getByRole("button",{name:"Discard changes",exact:true}).click();
  assert.equal((await (await context.request.get(hosts.research+"/api/auth/factory-policy")).json()).mode,"operator_or_authenticator");
  await button("Change password").click();
  const changeDialog = page.getByRole("dialog",{name:"Change password",exact:true});
  await changeDialog.getByLabel("Current password",{exact:true}).fill(password);
  await changeDialog.getByLabel("New password",{exact:true}).fill("temporary UI credential for fixture");
  await changeDialog.getByRole("button",{name:"Show new password",exact:true}).click();
  assert.equal(await changeDialog.getByLabel("New password",{exact:true}).getAttribute("type"),"text");
  await changeDialog.getByLabel("Confirm new password",{exact:true}).fill("mismatched password in fixture");
  await changeDialog.getByRole("button",{name:"Review change"}).click();
  await changeDialog.getByText("The new passwords must match.").waitFor();
  await changeDialog.getByLabel("Confirm new password",{exact:true}).fill("temporary UI credential for fixture");
  await changeDialog.getByRole("button",{name:"Review change"}).click();
  await changeDialog.getByRole("button",{name:"Confirm change"}).waitFor();
  assert.equal((await context.request.get(hosts.research+"/api/auth/session")).status(),200);
  await changeDialog.getByRole("button",{name:"Cancel",exact:true}).click();
  const builtIn = page.getByRole("table", {name: "Accounts"}).getByRole("row").filter({hasText: "admin"});
  const manage = builtIn.getByRole("button", {name: "Manage"});
  const desktop = page.viewportSize();
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await manage.waitFor();
    const name = await builtIn.locator("b").boundingBox(), action = await manage.boundingBox();
    assert.ok(name.x >= 0 && name.x + name.width < action.x && action.x + action.width <= width);
    assert.ok(name.y >= action.y && name.y < action.y + action.height);
    assert.ok(await builtIn.evaluate(row => row.scrollWidth <= row.clientWidth + 1));
  }
  await page.setViewportSize(desktop);
  await manage.click();
  const managed = page.getByRole("dialog", {name: "Manage admin", exact: true});
  assert.ok(await managed.getByRole("checkbox", {name: "Account active"}).isDisabled());
  assert.ok(await managed.getByRole("checkbox", {name: "Administrator privileges"}).isDisabled());
  assert.equal(await managed.getByRole("button", {name: "Retire account"}).count(), 0);
  await managed.getByRole("button", {name: "Cancel"}).click();
  await button("Create account").click();
  const camera = await context.newPage();
  const origins = new Set();
  camera.on("request", req => {
    if (/^https?:/.test(req.url())) origins.add(new URL(req.url()).origin);
  });
  await camera.goto(hosts.research + "/workbench/#depth");
  await camera.waitForFunction(() => Boolean(window.dozoSite?.labels?.camera));
  const cameraName = await camera.evaluate(() => window.dozoSite.labels.camera);
  for (const mode of ["rgb", "depth"]) {
    const feed = camera.getByAltText(cameraName + " " + mode + " feed");
    await feed.waitFor();
    assert.deepEqual(await feed.evaluate(img => [img.naturalWidth, img.naturalHeight]), [3, 2]);
  }
  await camera.getByRole("button", {name:"Inspect a frame"}).click();
  await camera.getByLabel("Frozen metric depth").waitFor();
  assert.match(await camera.locator(".inspection output").innerText(), /1\.250 m/);
  assert.deepEqual([...origins], [hosts.research]);
  await camera.close();
  assert.equal((await context.request.get(hosts.research + "/api/research/settings")).status(), 200);
  assert.equal((await context.request.get(hosts.workcell + "/api/rgb.jpg")).status(), 403);
  const cookies = await context.cookies();
  assert.ok(cookies.some((c) => c.name === "dozo_session" && c.httpOnly && c.sameSite === "Strict"));
  assert.equal(
    await page.evaluate(() => localStorage.getItem("dozo.session") || sessionStorage.getItem("dozo.session")),
    null,
  );
  // Rejected values are explained beside their fields, by the browser check and by the server.
  const accountId = dialog().getByLabel("Account ID");
  await dialog().getByRole("button", { name: "Create account" }).click();
  await dialog().getByText("Fill in this field.").first().waitFor();
  assert.equal(await accountId.getAttribute("aria-invalid"), "true");
  assert.ok(await accountId.evaluate(input => input === document.activeElement));
  await accountId.fill("admin");
  await dialog().getByLabel("Initial password", {exact:true}).fill(memberPassword);
  await dialog().getByRole("button", { name: "Create account" }).click();
  const taken = dialog().getByText("That ID is already used or reserved.", { exact: true });
  await taken.waitFor();
  assert.equal(await accountId.getAttribute("aria-describedby"), await taken.getAttribute("id"));
  await accountId.fill("scientist");
  await taken.waitFor({ state: "detached" });
  await dialog().getByRole("button", { name: "Create account" }).click();
  await page.locator(".toast").filter({ hasText: "Created account scientist" }).waitFor();
  const scientistRow = page.getByRole("row").filter({ hasText: "scientist" });
  await scientistRow.getByRole("cell", { name: "Never", exact: true }).waitFor();
  assert.doesNotMatch(await builtIn.innerText(), /Never/, "The signed-in administrator has a last sign-in");
  // A deactivated account leaves the list until Show deactivated, where it can be reactivated.
  await scientistRow.getByRole("button", { name: "Manage" }).click();
  await dialog().getByRole("checkbox", { name: "Account active" }).uncheck();
  await dialog().getByRole("button", { name: "Save changes" }).click();
  await page.locator(".toast").filter({ hasText: "Deactivated scientist" }).waitFor();
  await scientistRow.waitFor({ state: "detached" });
  await page.getByRole("checkbox", { name: "Show deactivated (1)" }).check();
  await scientistRow.getByRole("cell", { name: "Deactivated", exact: true }).waitFor();
  await scientistRow.getByRole("button", { name: "Reactivate" }).click();
  await scientistRow.getByRole("cell", { name: "Active", exact: true }).waitFor();
  await page.locator(".toast").filter({ hasText: "Reactivated scientist" }).waitFor();

  await button("Teams").click();
  assert.equal(new URL(page.url()).searchParams.get("tab"), "teams");
  await button("Create team").click();
  await dialog().getByLabel("Name", { exact: true }).fill("Robotics team");
  await dialog().getByLabel("ID", { exact: true }).fill("researchers");
  await dialog().getByRole("button", { name: "Create team" }).click();
  const card = (name) => page.locator("section.access-card").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await card("Robotics team").getByRole("button", { name: "Manage members", exact: true }).click();
  await select("Account", "scientist", dialog());
  await dialog().getByRole("button", { name: "Add member" }).click();
  await dialog().waitFor({ state: "hidden" });
  await page.getByText("scientist", { exact: true }).waitFor();

  await button("Workspaces").click();
  await button("Create workspace").click();
  await dialog().getByLabel("Name", { exact: true }).fill("Trial lab");
  await dialog().getByLabel("ID", { exact: true }).fill("trial-lab");
  await dialog().getByRole("button", { name: "Create workspace" }).click();
  // Directory edits in this tab recheck the other tab's identity without unmounting its scene.
  const studio = await context.newPage();
  await studio.goto(hosts.research + "/workbench/?studio=scene#simulation");
  const draftName = studio.getByLabel("Scene name", { exact: true });
  await draftName.fill("Keep this draft");
  const scopePicker = studio.getByRole("combobox", { name: "Active workspace" });
  const initialWorkspace = await scopePicker.innerText();
  await card("Trial lab").getByRole("button", { name: "Grant access", exact: true }).click();
  await select("Grant to", "Team", dialog());
  await dialog().getByRole("button", { name: "Save access" }).click();
  await dialog().getByText("Choose a team.", { exact: true }).waitFor();
  await select("Team", "researchers", dialog());
  await select("Permission", "Editor · read and write", dialog());
  const checkedDirectory = studio.waitForResponse(r => r.url().endsWith("/api/auth/session") && r.ok());
  await dialog().getByRole("button", { name: "Save access" }).click();
  await button("Edit researchers access").waitFor();
  await page.locator(".toast").filter({ hasText: "Granted editor on Trial lab to researchers (team)" }).waitFor();
  // Each grant has its own Revoke, which asks first.
  await button("Revoke researchers access").click();
  await page.getByRole("dialog", { name: "Revoke access to Trial lab for researchers?" }).getByRole("button", { name: "Cancel" }).click();
  await checkedDirectory;
  assert.equal(await draftName.inputValue(), "Keep this draft");
  async function preserveDraft(action) {
    await action();
    await decideDraft(studio, "Discard unsaved scene changes?");
    assert.equal(await draftName.inputValue(), "Keep this draft");
  }
  await preserveDraft(async () => {
    await scopePicker.click();
    await studio.getByRole("option", {name:"Trial lab", exact:true}).click();
  });
  assert.equal(await scopePicker.innerText(), initialWorkspace);
  await preserveDraft(() => openAccountItem(studio, "Sign out"));
  await preserveDraft(async () => {
    await studio.getByRole("button", { name: "Search pages" }).click();
    const query = studio.getByRole("combobox", { name: "Find a page" });
    await query.fill("run history");
    await query.press("Enter");
  });
  await studio.getByRole("button", {name:/^User menu/}).click();
  const guide = studio.locator("#user-menu").getByRole("link", {name:"User guide", exact:true});
  await preserveDraft(() => guide.click());
  await studio.getByRole("button", {name:/^User menu/}).click();
  const guideUrl = await guide.evaluate(link => link.href);
  await studio.route(guideUrl, route => route.fulfill({ contentType: "text/html", body: "<p>Guide fixture</p>" }));
  const browserQuestions = [];
  studio.on("dialog", async question => { browserQuestions.push(question.type()); await question.dismiss(); });
  await guide.click();
  await decideDraft(studio, "Discard unsaved scene changes?", "Discard changes");
  await studio.waitForURL(guideUrl);
  assert.deepEqual(browserQuestions, [], "A reviewed guide link must not ask twice");
  await studio.close();

  // A seeded recipe belongs to the old workspace. Declining the real workspace picker
  // must preserve both the unsaved recipe and the current server-side session scope.
  const recipeTab = await context.newPage();
  const fixtureVersion = {id:"recipe-draft-test", name:"Draft exercise", version:1, channel:"grasp-telemetry-v1", created_at:0,
    digest:"0".repeat(64), run_count:0, sample_count:0, splits:{train:0, validation:0}, features:[]};
  await recipeTab.route("**/api/data/versions", route => route.fulfill({json:{operator:true, versions:[fixtureVersion]}}));
  // Augmentation is a tab of the version view, which reads the version's manifest first.
  await recipeTab.route("**/api/data/versions/recipe-draft-test/manifest", route => route.fulfill({json:{...fixtureVersion,
    sources:[], schema:{}}}));
  await recipeTab.route("**/api/data/versions/recipe-draft-test/augmentation", route => route.fulfill({json:{
    saved:null, operator:true, unavailable:{}, max_paraphrases:3, training:{reason:"Fixture"}, save_as_version:{reason:"Fixture"},
  }}));
  const recipeReady = recipeTab.waitForResponse(r => r.url().endsWith("/recipe-draft-test/augmentation") && r.ok());
  await recipeTab.goto(hosts.research + "/workbench/#augmentation");
  const noise = recipeTab.getByRole("switch",{name:"Gaussian noise"});
  await recipeReady;
  await noise.click();
  const recipeWorkspace = recipeTab.getByRole("combobox",{name:"Active workspace"});
  const active = await recipeWorkspace.innerText();
  const currentWorkspace = async () => (await (await recipeTab.request.get(hosts.research+"/api/auth/session")).json()).workspace;
  const previousWorkspace = await currentWorkspace();
  await recipeWorkspace.click();
  await recipeTab.getByRole("option", { name: "Trial lab", exact: true }).click();
  await decideDraft(recipeTab, "Discard unsaved recipe changes?");
  assert.equal(await recipeWorkspace.innerText(),active);
  assert.equal(await currentWorkspace(),previousWorkspace);
  assert.equal(await noise.getAttribute("aria-checked"),"true");
  await recipeTab.close();
  await button("Resources").click();
  await button("Upload file").click();
  await dialog()
    .getByLabel("File", { exact: true })
    .setInputFiles({ name: "trial.txt", mimeType: "text/plain", buffer: Buffer.from("trial recording") });
  await select("Target workspace", "Trial lab", dialog());
  await select("Resource owner", "scientist", dialog());
  await dialog().getByRole("button", { name: "Upload file" }).click();
  await page.getByRole("link", { name: "trial.txt" }).waitFor();
  const resource = page.getByRole("row").filter({ hasText: "trial.txt" });
  const adminSession = await (await page.request.get(hosts.research + "/api/auth/session")).json();
  const legacy = adminSession.workspaces.find(w => w.id === "legacy").name;
  async function transfer(target, owner) {
    await resource.getByRole("button", { name: "Assign" }).click();
    await select("Target workspace", target, dialog());
    if (await dialog().getByRole("combobox", {name:"Resource owner"}).innerText() !== owner)
      await select("Resource owner", owner, dialog());
    await dialog().getByRole("button", {name:"Save assignment"}).click();
    await dialog().waitFor({state:"hidden"});
    await resource.getByRole("cell", { name:owner, exact:true }).waitFor();
  }
  await transfer(legacy, "admin");
  await transfer("Trial lab", "scientist");
  const resourcePath = "**/api/access/resources?*";
  let releaseRead;
  const holdRead = new Promise(resolve => { releaseRead = resolve; });
  let failure = 503;
  await page.route(resourcePath, async route => {
    await holdRead;
    return route.fulfill({status:failure, json:{error:"Fixture resource query failed"}});
  });
  const pendingRead = page.waitForRequest(r => new URL(r.url()).pathname === "/api/access/resources");
  await button("Refresh").click();
  await pendingRead;
  assert.equal(await resource.count(), 1, "A pending refresh must keep the same-query resource row");
  releaseRead();
  await page.getByText("Fixture resource query failed").waitFor();
  assert.equal(await resource.count(), 1, "A temporary outage must preserve the resource row");
  failure = 403;
  await button("Refresh").click();
  await resource.waitFor({state:"detached"});
  await page.unroute(resourcePath);
  await button("Refresh").click();
  await resource.waitFor();
  const unchanged = page.waitForResponse((r) =>
    r.request().method() === "GET" && new URL(r.url()).pathname === "/api/access/resources" && r.status() === 304,
  );
  await button("Refresh").click();
  await unchanged;

  await openAccountItem(page, "Sign out");
  await form().waitFor();
  await page.goto(hosts.research + "/workbench/#access");
  await form().waitFor();
  await fill("scientist", memberPassword);
  await page.getByRole("heading", { name: "Resources", exact: true }).waitFor();
  assert.equal(await button("Accounts").count(), 0);
  await button("My permissions").click();
  await permissions.getByRole("cell", { name:"View and edit", exact:true }).waitFor();
  await permissions.getByRole("cell", { name:"Workcell access required", exact:true }).first().waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.getByRole("combobox", { name: "Active workspace" }).count(), 0, "One workspace needs no switcher");
  await page.locator("main").getByText(/Trial lab ·/).first().waitFor();
  assert.equal(await (await page.request.get(hosts.research + "/api/admin/directory")).status(), 403);
  const file = page.getByRole("link", { name: "trial.txt" });
  assert.equal(
    await (await page.request.get(await file.getAttribute("href").then((url) => hosts.research + url))).text(),
    "trial recording",
  );
  const row = page.getByRole("row").filter({ hasText: "trial.txt" });
  async function commitResource(action, label) {
    const committed = page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/access/resources" && r.request().postDataJSON()?.action === action);
    await dialog().getByRole("button", { name: label }).click();
    const result = await committed;
    assert.equal(result.status(), 200, JSON.stringify(await result.json()));
    await dialog().waitFor({ state: "hidden" });
  }
  await row.getByRole("button", { name: "Archive" }).click();
  await commitResource("archive", "Archive resource");
  await row.getByRole("button", { name: "Restore" }).click();
  await commitResource("restore", "Restore resource");
  await row.getByRole("button", { name: "Archive" }).waitFor();
  await file.waitFor();

  // Without workcell access the sidebar has no workcell pages, and a direct address still explains why.
  assert.equal(await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Spatial", exact: true }).count(), 0);
  await page.getByRole("button", {name: "Search pages and records"}).click();
  const finder = page.getByRole("dialog", { name: "Search pages and records" });
  await finder.getByRole("combobox").waitFor();
  assert.equal(await finder.getByRole("option", { name: /Spatial|Depth camera|Hardware/ }).count(), 0);
  // Without workcell access neither the page nor its device records are searched.
  await finder.getByRole("combobox").fill("my devices");
  await finder.getByText("No matching pages or records").waitFor();
  assert.equal(await finder.locator("[data-record]").count(), 0);
  await page.keyboard.press("Escape");
  await page.goto(page.url().split("#")[0] + "#spatial");
  await page.getByRole("heading", { name: "Workcell access required" }).waitFor();
  assert.equal((await context.request.get(hosts.research + "/api/rgb.jpg")).status(), 403);
  await openAccountItem(page, "Account & access");
  await button("Authenticator · Off").waitFor();
  await openAccountItem(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Devices & access", exact: true }).click();
  assert.equal(await settings.getByLabel("Listen address", { exact: true }).count(), 0);
  // A member sees no site administration group.
  assert.equal(await settings.getByRole("group", { name: "Site administration" }).count(), 0);
  assert.equal((await context.request.get(hosts.research + "/api/admin/listener")).status(), 403);
  await page.keyboard.press("Escape");
  await button("Authenticator · Off").click();
  const enrollment = page.getByRole("dialog", { name: "Set up authenticator", exact: true });
  await enrollment.getByLabel("Current password", {exact:true}).fill(memberPassword);
  await enrollment.getByRole("button", { name: "Continue", exact: true }).click();
  await enrollment.getByRole("img", { name: "Authenticator setup QR code" }).waitFor();
  assert.equal(await enrollment.locator("code").isVisible(), false);
  await enrollment.getByText("Enter a setup key instead", { exact: true }).click();
  const secret = await enrollment.locator("code").innerText();
  assert.equal((await (await context.request.get(hosts.research + "/api/auth/session")).json()).mfa_enabled, false);
  await enrollment.getByLabel("Six-digit authenticator code").fill(totp(secret));
  await enrollment.getByRole("button", { name: "Verify code" }).click();
  await page.getByRole("heading", { name: "Save your recovery codes" }).waitFor();
  const [recovery, nextRecovery] = await page.locator(".auth-recovery li").allTextContents();
  assert.ok(recovery && nextRecovery && recovery !== nextRecovery);
  await button("I saved my codes · Sign in").click();
  const challenge = page.getByRole("form", { name: "Verify your sign-in" });
  const codeInput = challenge.getByLabel("Authenticator or recovery code");
  const verify = challenge.getByRole("button", { name: "Verify and sign in" });
  async function openChallenge() {
    await fill("scientist", memberPassword);
    await challenge.getByRole("heading", { name: "Verify your sign-in" }).waitFor();
    assert.equal(await challenge.getByRole("alert").count(), 0);
    assert.equal(await page.getByLabel("Account ID").isVisible(), false);
    assert.equal(await page.getByLabel("Password", { exact: true }).isVisible(), false);
    assert.equal(await codeInput.evaluate((input) => input === document.activeElement), true);
    assert.equal(await codeInput.inputValue(), "");
    assert.equal((await context.request.get(hosts.research + "/api/auth/session")).status(), 401);
  }
  await openChallenge();
  await codeInput.fill("unused-invalid-recovery-code");
  await verify.click();
  await challenge.getByRole("alert").waitFor();
  assert.equal((await context.request.get(hosts.research + "/api/auth/session")).status(), 401);
  await challenge.getByRole("button", { name: "Back to password" }).click();
  await form().waitFor();
  assert.equal(await form().getByRole("alert").count(), 0);
  assert.equal(await codeInput.isVisible(), false);
  await openChallenge();
  await codeInput.fill(recovery);
  await verify.click();
  await button("Authenticator · On").click();
  const disable = page.getByRole("dialog", { name: "Disable authenticator", exact: true });
  await disable.getByLabel("Current password", {exact:true}).fill(memberPassword);
  await disable.getByLabel("Authenticator or recovery code").fill(nextRecovery);
  await disable.getByRole("button", { name: "Disable authenticator", exact: true }).click();
  await form().waitFor();
  await fill("scientist", memberPassword);
  await button("Authenticator · Off").waitFor();
  assert.equal((await (await context.request.get(hosts.research + "/api/auth/session")).json()).mfa_enabled, false);
  await button("Change password").click();
  const newMemberPassword = randomBytes(24).toString("hex");
  await changeDialog.getByLabel("Current password", { exact: true }).fill(memberPassword);
  await changeDialog.getByLabel("New password", { exact: true }).fill(newMemberPassword);
  await changeDialog.getByLabel("Confirm new password", { exact: true }).fill(newMemberPassword);
  await changeDialog.getByRole("button", { name: "Review change" }).click();
  await changeDialog.getByRole("button", { name: "Confirm change" }).click();
  await form().waitFor();
  assert.equal((await context.request.get(hosts.research + "/api/auth/session")).status(), 401);
  await fill("scientist", memberPassword);
  await form().getByRole("alert").waitFor();
  await fill("scientist", newMemberPassword);
  await button("Authenticator · Off").waitFor();
  const other = await context.newPage();
  await other.goto(hosts.research + "/workbench/#access");
  await openAccountItem(other, "Sign out");
  await form().waitFor();
  await fill("admin", password);
  await button("Resources").click();
  const adminRow = page.getByRole("row").filter({ hasText: "trial.txt" });
  await adminRow.getByRole("button", { name: "Archive" }).click();
  await commitResource("archive", "Archive resource");
  await adminRow.getByRole("button", { name: "Permanently delete" }).click();
  await commitResource("purge", "Delete permanently");
  await adminRow.waitFor({ state: "hidden" });
  await button("Audit log").click();
  assert.equal(new URL(page.url()).searchParams.get("tab"), "audit");
  const audit = page.getByRole("table", { name: "Audit log" });
  await audit.getByText("Deleted file permanently", { exact: true }).first().waitFor();
  await audit.getByText("researchers (team) as editor in Trial lab", { exact: true }).waitFor();
  await select("Action", "Deleted file permanently", page);
  await audit.locator("tbody tr").filter({ hasText: "Signed in" }).first().waitFor({ state: "detached" });
  // The filter change clears the table first, so wait for the filtered page before refreshing it.
  await audit.getByText("Deleted file permanently", { exact: true }).first().waitFor();
  // A failed refresh keeps the verified events under the error, and Retry clears the warning.
  const auditRead = (url) => url.pathname === "/api/access/audit";
  await page.route(auditRead, (route) => route.fulfill({ status: 503, json: { error: "Audit store offline" } }));
  await page.evaluate(() => window.dispatchEvent(new Event("dozo:directory-changed")));
  const auditWarning = page.locator(".banner").filter({ hasText: "Showing the last verified events." });
  await auditWarning.waitFor();
  assert.ok(await audit.getByText("Deleted file permanently", { exact: true }).first().isVisible());
  await page.unroute(auditRead);
  await auditWarning.getByRole("button", { name: "Retry" }).click();
  await auditWarning.waitFor({ state: "detached" });
  await audit.getByText("Deleted file permanently", { exact: true }).first().waitFor();
  assert.match(await page.getByRole("link", { name: "Export CSV" }).getAttribute("href"), /format=csv/);
  assert.match(await page.getByRole("link", { name: "Export CSV" }).getAttribute("href"), /action=purge/);
  // A late page must not replace a discarded list, even after changing its filters back.
  const older = page.getByRole("button", { name: "Load older events" });
  const auditEvent = label => ({ source: "account", id: label, at: 100, actor: "admin", action: "purge", label });
  let releaseOlder, failFirst = false, denyOlder = false;
  const pendingOlder = new Promise(resolve => { releaseOlder = resolve; });
  await page.route(auditRead, async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.has("before")) {
      if (denyOlder) return route.fulfill({ status: 403, json: { error: "Audit access revoked" } });
      await pendingOlder;
      return route.fulfill({ json: { events: [auditEvent("Obsolete audit page")], next: null } });
    }
    if (failFirst && params.has("action"))
      return route.fulfill({ status: 503, json: { error: "First page unavailable" } });
    return route.fulfill({ json: { events: [auditEvent(params.has("action") ? "Filtered event" : "All events")],
      actions: [{ id: "purge", label: "Deleted file permanently" }], next: "cursor" } });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("dozo:directory-changed")));
  await audit.getByText("Filtered event").waitFor();
  const requestedOlder = page.waitForRequest(r => r.url().includes("before=cursor"));
  await older.click();
  await requestedOlder;
  await select("Action", "All actions", page);
  await audit.getByText("All events").waitFor();
  failFirst = true;
  await select("Action", "Deleted file permanently", page);
  const missing = page.locator(".banner").filter({ hasText: "Audit log unavailable." });
  await missing.waitFor();
  const obsolete = page.waitForResponse(r => r.url().includes("before=cursor"));
  releaseOlder();
  await (await obsolete).finished();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await audit.getByText("Obsolete audit page").count(), 0);
  failFirst = false;
  await missing.getByRole("button", { name: "Retry" }).click();
  await audit.getByText("Filtered event").waitFor();
  denyOlder = true;
  await older.click();
  await missing.waitFor();
  assert.equal(await older.count(), 0);
  assert.equal(await audit.getByText("Filtered event").count(), 0);
  await page.unroute(auditRead);
  // The tab is part of the address, so a reload opens it again.
  await page.reload();
  await page.getByRole("table", { name: "Audit log" }).waitFor();
  await openAccountItem(page, "Sign out");
  await form().waitFor();
  await page.setViewportSize({ width: 390, height: 800 });
  const box = await form().boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 391);
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 1, "Only the legacy bookmark contacts the workcell directly");
  console.log(
    "Verified bookmark redirection, authenticated camera/monitor relay, frozen metric depth, provisioned login, HttpOnly sessions, team/workspace membership, managed file access, optional MFA setup, sign-in, recovery, disabling and cross-tab logout.",
  );
} finally {
  await browser.close();
}
