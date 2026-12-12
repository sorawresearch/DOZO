// Use an isolated authority and ordinary operator actions on the research gateway.
import assert from "node:assert/strict";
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
  // The card is centred in the right half of a wide window, beside the copy rather than against the edge.
  const cardCentre = await form().evaluate((el) => { const r = el.getBoundingClientRect(); return r.x + r.width / 2; });
  assert.ok(Math.abs(cardCentre - 1440 * 0.75) <= 24, `sign-in card centre at ${cardCentre}px, expected about ${1440 * 0.75}px`);
  assert.equal(await page.getByRole("link", { name: /register|sign up/i }).count(), 0);
  await button("Show password").click();
  assert.equal(await page.getByLabel("Password", { exact: true }).getAttribute("type"), "text");
  await button("Hide password").click();
  await fill("admin", "incorrect");
  await page.getByRole("alert").waitFor();
  await fill("admin", password);
  await button("My permissions").click();
  const permissions = page.getByRole("dialog", { name: "My permissions" });
  await permissions.getByRole("cell", { name:"Manage", exact:true }).waitFor();
  await page.keyboard.press("Escape");
  await button("Settings").click();
  const securitySettings = page.getByRole("dialog",{name:"Settings",exact:true});
  await securitySettings.getByRole("button",{name:"Security",exact:true}).click();
  await select("Allowed sign-in", "Operator device or enrolled authenticator", securitySettings);
  await securitySettings.getByRole("button",{name:"Save changes"}).click();
  await securitySettings.getByText("All changes saved").waitFor();
  assert.equal((await (await context.request.get(hosts.research+"/api/auth/factory-policy")).json()).mode,"operator_or_authenticator");
  await select("Allowed sign-in","Operator device",securitySettings);
  await securitySettings.getByRole("button",{name:"Close",exact:true}).last().click();
  await page.getByRole("button",{name:"Discard changes",exact:true}).click();
  assert.equal((await (await context.request.get(hosts.research+"/api/auth/factory-policy")).json()).mode,"operator_or_authenticator");
  await button("Settings").click();
  await securitySettings.getByRole("button",{name:"Security",exact:true}).click();
  await securitySettings.getByRole("button",{name:"Change password",exact:true}).click();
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
  await securitySettings.getByRole("button",{name:"Close",exact:true}).last().click();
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
  assert.ok(await managed.getByRole("checkbox", {name: "Account enabled"}).isDisabled());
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
  await dialog().getByLabel("Account ID").fill("scientist");
  await dialog().getByLabel("Initial password", {exact:true}).fill(memberPassword);
  await dialog().getByRole("button", { name: "Create account" }).click();
  await page.getByRole("row").filter({ hasText: "scientist" }).waitFor();

  await button("Teams").click();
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
  await select("Principal type", "Team", dialog());
  await dialog().getByRole("button", { name: "Save access" }).click();
  await dialog().getByText("Select an account or team.").waitFor();
  await select("Principal", "researchers", dialog());
  await select("Permission", "Editor · read and write", dialog());
  const checkedDirectory = studio.waitForResponse(r => r.url().endsWith("/api/auth/session") && r.ok());
  await dialog().getByRole("button", { name: "Save access" }).click();
  await button("Edit researchers access").waitFor();
  await checkedDirectory;
  assert.equal(await draftName.inputValue(), "Keep this draft");
  async function preserveDraft(action) {
    const decision = studio.waitForEvent("dialog").then(async (d) => {
      assert.match(d.message(), /unsaved scene changes/i);
      await d.dismiss();
    });
    await Promise.all([decision, action()]);
    assert.equal(await draftName.inputValue(), "Keep this draft");
  }
  await preserveDraft(async () => {
    await scopePicker.click();
    await studio.getByRole("option", {name:"Trial lab", exact:true}).click();
  });
  assert.equal(await scopePicker.innerText(), initialWorkspace);
  await preserveDraft(() => studio.getByRole("button", {name:/^Sign out/}).click());
  await studio.close();

  // A seeded recipe belongs to the old workspace. Declining the real workspace picker
  // must preserve both the unsaved recipe and the current server-side session scope.
  const recipeTab = await context.newPage();
  const fixtureVersion = {id:"recipe-draft-test", name:"Draft exercise", version:1};
  await recipeTab.route("**/api/data/versions", route => route.fulfill({json:{operator:true, versions:[fixtureVersion]}}));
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
  const cancelChange = recipeTab.waitForEvent("dialog").then(async d => {
    assert.match(d.message(), /unsaved recipe changes/i);
    await d.dismiss();
  });
  await Promise.all([cancelChange,recipeTab.getByRole("option",{name:"Trial lab",exact:true}).click()]);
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

  await page.getByRole("button", { name: /^Sign out/ }).click();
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
  assert.equal(await page.getByRole("combobox", { name: "Active workspace" }).innerText(), "Trial lab");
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
  await page.goto(page.url().split("#")[0] + "#spatial");
  await page.getByRole("heading", { name: "Workcell access required" }).waitFor();
  assert.equal((await context.request.get(hosts.research + "/api/rgb.jpg")).status(), 403);
  await page.getByRole("link", { name: "Account & access" }).first().click();
  await button("Authenticator · Off").waitFor();
  await button("Settings").click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Devices & access", exact: true }).click();
  assert.equal(await settings.getByLabel("Listen address", { exact: true }).count(), 0);
  assert.equal((await context.request.get(hosts.research + "/api/admin/listener")).status(), 403);
  await settings.getByRole("button", { name: "Security", exact: true }).click();
  await settings.getByRole("button", { name: "Set up authenticator", exact: true }).click();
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
  await other.getByRole("button", { name: /^Sign out/ }).click();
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
  await page.getByRole("table", { name: "Audit log" }).getByText("purge", { exact: true }).first().waitFor();
  await page.getByRole("button", { name: /^Sign out/ }).click();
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
