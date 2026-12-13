import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const { research } = JSON.parse(process.argv[2]);
assert.equal(new URL(research).hostname, "127.0.0.1");
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  await signInFixture(context, research);
  const page = await context.newPage();
  await page.goto(research + "/workbench/#depth");
  const open = () =>
    page
      .getByRole("button", { name: "Arm A calibration", exact: true })
      .click();
  await open();
  const cal = page.getByRole("dialog", { name: "Arm A calibration" });
  await cal.getByLabel("Session name").fill("Fixture RGB-D survey");
  const create = cal.getByRole("button", { name: "Create draft" });
  assert.ok(await create.isDisabled());
  await cal.getByRole("combobox", { name: "Visible reference point" }).click();
  await page
    .getByRole("option", {
      name: "Visible point coincides with the reported tool center",
    })
    .click();
  await create.click();
  await cal.getByText("Fixture RGB-D survey", { exact: true }).waitFor();
  await page.reload();
  await open();
  await cal.getByText("Fixture RGB-D survey", { exact: true }).waitFor();
  await cal.getByRole("button", { name: "New session" }).click();
  await cal.getByRole("combobox", { name: "Visible reference point" }).click();
  await page
    .getByRole("option", {
      name: "Marker with a measured offset to the tool center",
    })
    .click();
  await cal.getByLabel("X offset (mm)").waitFor();
  await cal.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.keyboard.press("Escape");

  // The mock handles every wrist request locally. Opening and preparing never touch a device.
  const requests = [];
  const writes = [];
  await page.route("**/api/workcell-controls**", async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path === "/api/workcell-controls") {
      assert.equal(req.method(), "GET");
      return route.fulfill({
        json: { arm_online: false, supervisor_armed: false, requests },
      });
    }
    const m = path.match(
      /^\/api\/workcell-controls\/([0-9a-f]{32})\/(prepare|cancel)$/,
    );
    assert.ok(m);
    assert.equal(req.method(), "POST");
    assert.equal(req.headers()["x-workcell-action"], "wrist-request");
    assert.equal(req.postData(), null);
    writes.push(m[2]);
    const at = Date.now() / 1000;
    if (m[2] === "prepare")
      requests.unshift({
        id: m[1],
        state: "pending",
        created_at: at,
        updated_at: at,
        expires_at: at + 300,
        result: null,
        has_feedback: false,
      });
    else requests[0].state = "cancelled";
    return route.fulfill({ json: { request: requests[0] } });
  });
  await page.goto(research + "/workbench/?panel=scene");
  await page.getByRole("button", { name: "Workcell controls" }).click();
  const controls = page.getByRole("dialog", { name: "Workcell controls" });
  await controls.getByText("No signal", { exact: true }).waitFor();
  assert.deepEqual(writes, []);
  await controls.getByRole("button", { name: "Request wrist test" }).click();
  assert.equal(
    await controls.getByRole("link", { name: "Review on this station" }).getAttribute("href"),
    "dozo-workcell://review/" + requests[0].id,
  );
  await controls.getByText("On-site command", { exact: true }).click();
  await controls
    .getByText("/opt/dozo/bin/dozo-review-wrist " + requests[0].id, {
      exact: true,
    })
    .waitFor();
  await controls.getByRole("button", { name: "Cancel request" }).click();
  await controls.getByText("cancelled", { exact: true }).waitFor();
  assert.deepEqual(writes, ["prepare", "cancel"]);
  assert.equal(await controls.getByRole("link", { name: "Review on this station" }).count(), 0);
  requests[0].state = "preparing";
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Workcell controls" }).click();
  await controls.getByText("preparing", { exact: true }).waitFor();
  assert.equal(await controls.getByText("On-site command").count(), 0);
  assert.ok(
    await controls
      .getByRole("button", { name: "Request wrist test" })
      .isDisabled(),
  );
  await controls.getByRole("button", { name: "Cancel request" }).click();
  await controls.getByText("cancelled", { exact: true }).waitFor();
  // Change an active editor to a viewer while its unsaved form is still open.
  const headers = { Origin: research };
  const directory = research + "/api/admin/directory";
  async function administer(data) {
    const response = await context.request.post(directory, { data, headers });
    assert.equal(response.status(), 200, await response.text());
  }
  const existing = await (await context.request.get(directory)).json();
  for (const id of ["workcell", "readingroom"]) {
    if (!existing.workspaces.some((w) => w.id === id))
      await administer({ action: "create_workspace", id, name: id });
  }
  const user = "cal-reader", password = randomUUID();
  await administer({ action: "create_account", user, password });
  const grant = { action: "grant_workspace", subject_type: "user", subject: user };
  await administer({ ...grant, id: "workcell", role: "editor" });
  await administer({ ...grant, id: "readingroom", role: "editor" });
  const reader = await browser.newContext();
  const login = await reader.request.post(research + "/api/auth/login", { headers, data: { user, password } });
  assert.equal(login.status(), 200);
  async function activate(workspace) {
    const response = await reader.request.post(research + "/api/auth/workspace", { data: { workspace }, headers });
    assert.equal(response.status(), 200, await response.text());
  }
  await activate("workcell");
  const readerPage = await reader.newPage();
  await readerPage.goto(research + "/workbench/#depth");
  const button = readerPage.getByRole("button", { name: "Arm A calibration", exact: true });
  await button.click();
  const form = readerPage.getByRole("dialog", { name: "Arm A calibration" });
  await form.getByRole("button", { name: "New session" }).click();
  await form.getByLabel("Session name").fill("Stale editor draft");
  await form.getByRole("combobox", { name: "Visible reference point" }).click();
  await readerPage.getByRole("option", { name: "Visible point coincides with the reported tool center" }).click();
  await administer({ ...grant, id: "workcell", role: "viewer" });
  await Promise.all([
    readerPage.waitForResponse(r => new URL(r.url()).pathname === "/api/calibrations" &&
      r.request().method() === "POST" && r.status() === 403),
    form.getByRole("button", { name: "Create draft" }).click(),
  ]);
  await form.waitFor({ state: "detached" });
  await button.click();
  await form.getByText("Fixture RGB-D survey", { exact: true }).waitFor();
  assert.equal(await form.getByRole("button", { name: "New session" }).count(), 0);
  assert.equal(await form.getByRole("button", { name: "Capture stationary pose" }).count(), 0);
  const records = await (await reader.request.get(research + "/api/calibrations")).json();
  assert.ok(!records.sessions.some((record) => record.title === "Stale editor draft"));
  await activate("readingroom");
  await readerPage.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await form.waitFor({ state: "detached" });
  assert.equal(await button.count(), 0);
  await reader.close();

  // A previous installation may still report an unconfigured base or a duplicate ID.
  let armA = true, registered = ["arm_B"];
  await page.route(research + "/workbench/site.js", async route => {
    const response = await route.fetch();
    await route.fulfill({response, body: (await response.text()) +
      `\nObject.assign(window.dozoSite.workcell_devices, {arm_A:${armA}, arm_B:false});`});
  });
  await page.route(research + "/api/monitor", route => route.fulfill({ json: {
    updated_unix_s: Date.now() / 1000, camera: {online:false}, metrics: null,
    arms: {arm_A:{online:false}, arm_B:{online:false}},
    scene: {registered_arms: registered, T_world_color_optical:armA ? [[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]] : null},
  }}));
  await page.goto(research + "/workbench/?panel=instruments");
  await page.getByRole("tab", {name:"Arms", exact:true}).click();
  await page.locator(".arm-cells .tone-warn").filter({hasText:"0 / 1 calibrated"}).waitFor();
  registered = ["arm_A"];
  await page.locator(".arm-cells .tone-success").filter({hasText:"1 / 1 calibrated"}).waitFor();
  registered = ["arm_A", "arm_A", "arm_B"];
  await page.getByRole("tab", {name:"Status", exact:true}).click();
  await page.locator(".health-list").getByText("1 / 1 calibrated", {exact:true}).waitFor();
  for (const configured of [true, false]) {
    armA = configured;
    await page.goto(research + "/workbench/?panel=scene");
    await page.getByRole("button", {name:"Layers", exact:true}).click();
    await page.locator(".scene-facts").getByText(armA ? "1 / 1 calibrated" : "No arms configured", {exact:true}).waitFor();
    assert.equal(await page.getByRole("checkbox", {name:"Show estimated bases"}).count(), 0);
    // The calibration count is also in Settings → Devices & access, which a standalone panel opens by its link.
    await page.goto(research + "/workbench/#settings");
    const settings = page.getByRole("dialog", {name:"Settings"});
    await settings.getByRole("button", {name:"Devices & access", exact:true}).click();
    await settings.getByText(armA ? "1 of 1 base calibrated" : "No arms configured", {exact:true}).waitFor();
    await page.keyboard.press("Escape");
    await settings.waitFor({state:"hidden"});
  }
  console.log(
    "Verified calibration persistence, live role downgrade, workspace isolation and supervised request controls.",
  );
} finally {
  await browser.close();
}
