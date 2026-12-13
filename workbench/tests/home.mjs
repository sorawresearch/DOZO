// Home per account on the research gateway: an editor arranges sections and widgets with the pointer and the keyboard,
// a failed save keeps the draft, the saved layout follows the account to a fresh browser, a stale window is told to
// reload, Reset to default returns to the role default, and the administrator's Home stays the administrator default.
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
import { chromium } from "playwright-core";

const origin = JSON.parse(process.argv[2]).research;
assert.equal(new URL(origin).hostname, "127.0.0.1");
// The role defaults with Get started first, as an empty workspace draws them.
const memberDefault = [["Get started", "next L"], ["Activity", "running L", "runs M", "activity M"],
  ["Results", "checkpoints M", "benchmarks M", "datasets M", "gpu M"]];
const adminDefault = [["Get started", "next L"], ["Activity", "running L", "activity M", "runs M"],
  ["Compute", "gpu M", "machines M"], ["Results", "checkpoints M", "benchmarks M", "datasets L"]];
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];

async function signIn(user) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const login = await context.request.post(origin + "/api/auth/login", { headers: { Origin: origin },
    data: { user, password: process.env.DOZO_TEST_ACCOUNT_PASSWORD } });
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
}
const button = (page, name) => page.getByRole("button", { name, exact: true });
/** Open Home and wait until its layout is read. */
async function home(page) {
  await page.goto(origin + "/workbench/");
  await button(page, "Customize").waitFor();
}
/** The role default orders its sections once the workspace reads answer, which Next step's suggestion shows. */
const settled = (page) => page.getByRole("region", { name: "Next step", exact: true }).getByRole("link").waitFor();
/** Get started leads an empty workspace and closes any other; the rest of the default is fixed. */
const isDefault = (drawn, layout) => assert.deepEqual(drawn, drawn[0][0] === "Get started" ? layout : [...layout.slice(1), layout[0]]);
/** Each section's title, then its widgets in order with their sizes. */
const arrangement = (page) => page.locator(".home-page").evaluate((root) => [...root.querySelectorAll("[data-section]")].map((s) =>
  [s.querySelector("h2").innerText, ...[...s.querySelectorAll("[data-widget]")].map((w) => w.dataset.widget + " " + w.dataset.size)]));
const order = (group) => group.locator("[data-widget]").evaluateAll((all) => all.map((w) => w.dataset.widget));
const stored = (page) => page.evaluate(() => fetch("/api/home/layout").then((r) => r.json()));

/** Press a widget's handle and move toward `target` in steps, re-reading its box as the grid reflows, until `arrived`. */
async function drag(page, handle, target, arrived) {
  const from = await handle.boundingBox();
  let x = from.x + from.width / 2, y = from.y + from.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let left = 8; left > 0 && !(await arrived()); left--) {
    // A quarter into the target: the dragged widget covers that point once it takes the target's place.
    const box = await target.boundingBox();
    x += (box.x + box.width / 4 - x) / left;
    y += (box.y + box.height / 4 - y) / left;
    await page.mouse.move(x, y);
  }
  assert.ok(await arrived(), "The drag reached its target");
}

try {
  // The administrator's default carries the Compute section with Machines.
  const admin = await signIn("admin");
  await home(admin);
  await settled(admin);
  await admin.getByRole("region", { name: "Machines", exact: true }).waitFor();
  const adminHome = await arrangement(admin);
  isDefault(adminHome, adminDefault);
  // No card repeats its section's title, and a card listing one machine takes one grid row.
  await admin.getByRole("region", { name: "Notifications", exact: true }).waitFor();
  assert.equal(await admin.getByRole("region", { name: "Activity", exact: true }).count(), 0);
  const machines = admin.getByRole("region", { name: "Machines", exact: true });
  await machines.locator(".home-rows, .home-empty").first().waitFor();
  if (await machines.locator(".home-rows > li").count() <= 1) assert.ok((await machines.boundingBox()).height <= 125, "Machines sizes to its content");
  // Cancel via keyboard while the pointer is still down. Escape must not restore the abandoned draft.
  await button(admin, "Customize").click();
  await button(admin, "Move Running work").hover();
  await admin.mouse.down();
  await button(admin, "Cancel").press("Enter");
  await admin.keyboard.press("Escape");
  await admin.mouse.move(20, 20);
  await admin.mouse.up();
  await button(admin, "Customize").waitFor();

  // An editor's default has neither.
  const a = await signIn("member");
  await home(a);
  await settled(a);
  const memberHome = await arrangement(a);
  isDefault(memberHome, memberDefault);
  assert.equal(await a.getByRole("region", { name: "Machines", exact: true }).count(), 0);
  assert.equal(await a.getByRole("heading", { name: "Compute", exact: true }).count(), 0);

  // Another window of the same account starts editing before the first one saves.
  const c = await signIn("member");
  await home(c);
  await settled(c);
  await button(c, "Customize").click();
  await button(c, "Done").waitFor();

  // A new section takes a title and a widget that is not on Home yet.
  await button(a, "Customize").click();
  await button(a, "Add section").click();
  await a.getByRole("textbox", { name: "Section title", exact: true }).last().fill("Mine");
  await button(a, "Add widget to Mine").click();
  const dialog = a.getByRole("dialog", { name: "Add widget", exact: true });
  await dialog.getByRole("button", { name: /^Machines/ }).click();
  await dialog.waitFor({ state: "hidden" });
  await a.getByRole("group", { name: "Mine", exact: true }).getByRole("region", { name: "Machines", exact: true }).waitFor();

  // Sizes, the keyboard and the pointer.
  await a.getByRole("group", { name: "Size of Running work", exact: true }).getByRole("button", { name: "S", exact: true }).click();
  await a.locator('[data-widget="running"][data-size="S"]').waitFor();
  await button(a, "Move Recent runs").focus();
  await a.keyboard.press("ArrowLeft");
  await a.locator("p[role=status]").filter({ hasText: "Recent runs, Activity, position 1 of 3" }).waitFor({ state: "attached" });
  const results = a.getByRole("group", { name: "Results", exact: true });
  // The pointer acts on what is on screen.
  await results.scrollIntoViewIfNeeded();
  await drag(a, button(a, "Move GPU"), results.getByRole("region", { name: "Checkpoints", exact: true }),
    async () => (await order(results))[0] === "gpu");
  await a.mouse.up();
  assert.deepEqual(await order(results), ["gpu", "checkpoints", "benchmarks", "datasets"]);
  // Escape during a drag puts the widget back.
  await drag(a, button(a, "Move Datasets"), results.getByRole("region", { name: "Benchmark results", exact: true }),
    async () => (await order(results)).indexOf("datasets") < 3);
  await a.keyboard.press("Escape");
  await a.mouse.up();
  assert.deepEqual(await order(results), ["gpu", "checkpoints", "benchmarks", "datasets"]);
  assert.equal(await a.locator(".home-widget.lifted").count(), 0);

  // A deleted section's widgets return to the Add widget list.
  await button(a, "Delete section Get started").click();
  await button(a, "Add widget to Mine").click();
  await dialog.getByRole("button", { name: /^Next step/ }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: /^(Start from|Closed-loop tools)/ }).count(), 0);
  await a.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  // A failed save keeps the draft in edit mode; the next Done saves it.
  const saving = Promise.withResolvers();
  const refuse = async route => {
    if (route.request().method() !== "POST") return route.fallback();
    await saving.promise;
    await route.fulfill({ status: 503, json: { error: "Home layouts are unavailable." } });
  };
  await a.route("**/api/home/layout", refuse);
  await button(a, "Done").click();
  try {
    assert.equal(await a.evaluate(() => window.dispatchEvent(new CustomEvent("dozo:before-route", {
      cancelable:true, detail:new URL("#compute", location.href).href,
    }))), false, "navigation still asks about a pending save");
    await decideDraft(a, "Discard your changes to Home?");
  } finally { saving.resolve(); }
  await a.getByRole("alert").filter({ hasText: "Home layouts are unavailable." }).waitFor();
  await button(a, "Done").waitFor();
  await a.unroute("**/api/home/layout", refuse);
  await button(a, "Done").click();
  await button(a, "Customize").waitFor();
  const saved = [["Activity", "runs M", "running S", "activity M"], ["Results", "gpu M", "checkpoints M", "benchmarks M", "datasets M"],
    ["Mine", "machines M"]];
  assert.deepEqual(await arrangement(a), saved);
  assert.equal(await a.getByRole("alert").filter({ hasText: "Home layouts are unavailable." }).count(), 0);

  // The layout follows the account to a fresh browser.
  const b = await signIn("member");
  await home(b);
  assert.deepEqual(await arrangement(b), saved);

  // The stale window cannot overwrite it, and Reload shows it.
  await c.getByRole("group", { name: "Size of Datasets", exact: true }).getByRole("button", { name: "S", exact: true }).click();
  await button(c, "Done").click();
  await c.getByText("Home changed in another window.", { exact: true }).waitFor();
  await button(c, "Reload").click();
  await button(c, "Customize").waitFor();
  assert.deepEqual(await arrangement(c), saved);
  assert.equal(await c.getByText("Home changed in another window.", { exact: true }).count(), 0);

  // Reset to default stores no layout, so the account follows the role default again.
  await button(a, "Customize").click();
  await button(a, "Reset to default").click();
  await button(a, "Done").click();
  await button(a, "Customize").waitFor();
  await settled(a);
  assert.deepEqual(await arrangement(a), memberHome);
  assert.deepEqual(await stored(a), { layout: null, revision: 2 });

  // A failed conflict reload keeps the last saved layout until the read recovers.
  await button(b, "Customize").click();
  await button(b, "Add section").click();
  await button(b, "Done").click();
  await button(b, "Reload").waitFor();
  await b.route("**/api/home/layout", route => route.fulfill({status:503, json:{error:"Unavailable"}}), {times:1});
  await button(b, "Reload").click();
  await button(b, "Retry").waitFor();
  assert.deepEqual(await arrangement(b), saved);
  await button(b, "Retry").click();
  await button(b, "Customize").waitFor();
  await settled(b);
  assert.deepEqual(await arrangement(b), memberHome);

  // The administrator's Home is untouched.
  await home(admin);
  await settled(admin);
  assert.deepEqual(await arrangement(admin), adminHome);
  assert.deepEqual(await stored(admin), { layout: null, revision: 0 });
  assert.deepEqual(errors, []);
  console.log("Home editing and persistence passed.");
} finally {
  await browser.close();
}
