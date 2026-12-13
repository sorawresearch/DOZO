import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";
import { openAccountItem } from "./account-menu.mjs";

const { research } = JSON.parse(process.argv[2]);
assert.equal(new URL(research).hostname, "127.0.0.1");
const api = research + "/api/admin/listener";
const browser = await chromium.launch({ channel: "chrome", args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await signInFixture(context, research);
  const page = await context.newPage(), peer = await context.newPage();
  const initialURL = research + "/workbench/?studio=scene#simulation";
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const settings = page => page.getByRole("dialog", { name: "Settings", exact: true });
  const field = page => settings(page).getByLabel("Listen address", { exact: true });
  const button = (page, name) => settings(page).getByRole("button", { name, exact: true });
  async function open(page) {
    await openAccountItem(page, "Settings");
    await button(page, "Gateway & nodes").click();
    await field(page).waitFor();
  }
  async function submit(page, name = "Save changes", endpoint = api) {
    const result = page.waitForResponse(res => res.url() === endpoint && res.request().method() === "POST");
    await button(page, name).click();
    return result;
  }
  async function read() {
    const response = await context.request.get(api);
    assert.equal(response.status(), 200);
    return response.json();
  }
  await page.goto(initialURL);
  const sceneName = page.getByLabel("Scene name", { exact: true });
  await sceneName.fill("Keep my scene");
  await open(page);
  const initial = await read();
  assert.equal(initial.listen_host, "*");
  assert.equal(initial.active_listen_host, "127.0.0.1");
  assert.equal(await field(page).inputValue(), "*");
  await field(page).fill("");
  assert.equal(await button(page, "Save changes").isEnabled(), false);
  await field(page).fill("bad.example");
  assert.equal((await submit(page)).status(), 400);
  assert.equal(await field(page).inputValue(), "bad.example");
  await button(page, "Close").last().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Keep editing" }).click();
  assert.equal(await field(page).inputValue(), "bad.example");
  await button(page, "Close").last().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard changes" }).click();
  assert.equal(await sceneName.inputValue(), "Keep my scene");
  assert.equal((await read()).revision, initial.revision);

  await open(page);
  await peer.goto(research + "/workbench/#access");
  await open(peer);
  await field(peer).fill("127.0.0.1");
  await field(page).fill("::1");
  assert.equal(await button(page, "Apply saved address").isEnabled(), false);
  assert.deepEqual(await read(), initial);
  const saved = await submit(page);
  assert.equal(saved.status(), 200);
  assert.equal((await saved.json()).active_listen_host, "127.0.0.1");
  assert.equal(await sceneName.inputValue(), "Keep my scene");
  assert.equal(page.url(), initialURL);
  assert.equal((await submit(peer)).status(), 409);
  assert.equal(await field(peer).inputValue(), "127.0.0.1");
  assert.equal(await button(peer, "Save changes").isEnabled(), false);
  await button(peer, "Reload listener").click();
  await peer.waitForFunction(() => document.querySelector("input[aria-describedby=gateway-listen-help]")?.value === "::1");
  assert.equal(await button(peer, "Save changes").isEnabled(), false);
  // A clean dialog can apply an address saved elsewhere. The original connection receives the result.
  const applied = await submit(peer, "Apply saved address", api + "/apply");
  assert.equal(applied.status(), 200);
  assert.equal((await applied.json()).active_listen_host, "::1");
  await settings(peer).getByText(`[::1]:${initial.port}`, { exact: true }).waitFor();
  assert.equal(await button(peer, "Apply saved address").count(), 0);
  assert.equal((await context.request.get(`http://[::1]:${initial.port}/workbench/`)).status(), 200);
  assert.deepEqual(errors, []);
  console.log("Gateway listener: admin edit, validation, discard, conflict, reload, separate save and live IPv6 apply passed.");
} finally {
  await browser.close();
}
