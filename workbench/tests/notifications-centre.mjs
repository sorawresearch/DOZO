// The notification centre on the research gateway: the bell, the list by day and filter, read state,
// a new arrival as a notice, per-account preferences, another workspace's viewer, and the compact sidebar.
import { signInFixture } from "./gateway-login.mjs";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const hosts = JSON.parse(process.argv[2]);
const origin = hosts.research;
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await signInFixture(context, origin);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  // Read the account feed often so a new arrival is noticed within the test.
  await page.route(origin + "/workbench/site.js", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()) + "\nObject.assign(window.dozoSite.ui,{library_poll_ms:500});" });
  });
  await page.goto(origin + "/workbench/#runs");
  const nav = page.locator(".app-sidebar");

  // The dense sidebar lists every page, the workcell group included, at 1280 × 800 without scrolling and keeps every action named.
  const scroll = nav.locator(".nav-scroll");
  await nav.locator('.nav-section[aria-label="Platform"]').waitFor();
  assert.ok(await scroll.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), "The navigation fits a 1280 × 800 screen");
  for (const [role, name] of [["button", "Settings"], ["link", "User guide"], ["link", "Account & access"]]) {
    const control = nav.getByRole(role, { name, exact: true });
    const box = await control.boundingBox();
    assert.ok(box.width <= 32 && box.height <= 32, `${name} is an icon button in the compact footer`);
    assert.equal(await control.getAttribute("title"), name);
  }
  const settingsBox = await nav.getByRole("button", { name: "Settings", exact: true }).boundingBox();
  const navBox = await nav.boundingBox();
  assert.ok(navBox.y + navBox.height - settingsBox.y - settingsBox.height < 24, "The footer sits at the bottom of the sidebar");
  await nav.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("link", { name: "Notification preferences" }).waitFor();
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });

  // The bell counts the unread notifications of every workspace the administrator reads.
  const bell = nav.getByRole("link", { name: /^Notifications/ });
  await nav.getByRole("link", { name: "Notifications, 6 unread" }).waitFor();
  await bell.click();
  await page.waitForURL("**/#notifications");
  const list = page.getByRole("region", { name: "Notifications" });
  await list.getByRole("article", { name: "Sweep finished · Pilot × 12" }).waitFor();
  assert.equal(await list.getByRole("article").count(), 6);
  const earlier = list.getByRole("group", { name: "Earlier" });
  await earlier.getByRole("article", { name: "Run failed · Qualify" }).waitFor();
  await list.getByRole("group", { name: "Yesterday" }).getByRole("article", { name: "Training finished · OpenVLA 7B LoRA" }).waitFor();
  const minutes = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  if (minutes > 5) await list.getByRole("group", { name: "Today" }).getByRole("article", { name: "Bench workstation stopped answering" }).waitFor();
  assert.match(await list.getByRole("article", { name: "Run completed · Confirmation" }).innerText(), /Manipulation lab/);
  assert.match(await list.getByRole("article", { name: "Run failed · Pilot" }).innerText(), /Policy evaluation/);

  // Filters by kind, with counts.
  const filter = list.getByRole("group", { name: "Show" });
  await filter.getByRole("button", { name: /^Compute/ }).click();
  await list.getByRole("status").filter({ hasText: "1 shown · 1 unread" }).waitFor();
  assert.equal(await list.getByRole("article").count(), 1);
  await filter.getByRole("button", { name: /^Reviews/ }).click();
  await list.getByText("Nothing here").waitFor();
  // Use the real feed with shorter pages to check both directions and reset on filter change.
  const limited = (url) => url.pathname === "/api/notifications" && url.searchParams.get("filter") === "runs";
  await page.route(limited, (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set("limit", "2");
    return route.continue({ url: url.href });
  });
  await filter.getByRole("button", { name: /^Runs/ }).click();
  const pager = list.getByRole("group", { name: "Notification pages" });
  const articleNames = () => list.getByRole("article").evaluateAll(rows => rows.map(row => row.getAttribute("aria-label")));
  const two = list.getByRole("status").filter({ hasText: "2 shown · 5 unread" });
  await two.waitFor();
  const first = await articleNames();
  await pager.getByRole("button", { name: "Older" }).click();
  await pager.getByText("Page 2").waitFor();
  await two.waitFor();
  const second = await articleNames();
  await pager.getByRole("button", { name: "Older" }).click();
  await list.getByRole("status").filter({ hasText: "1 shown · 5 unread" }).waitFor();
  assert.equal(new Set([...first, ...second, ...await articleNames()]).size, 5);
  assert.ok(await pager.getByRole("button", { name: "Older" }).isDisabled());
  await pager.getByRole("button", { name: "Newer" }).click();
  await two.waitFor();
  assert.deepEqual(await articleNames(), second);
  await page.unroute(limited);
  await filter.getByRole("button", { name: /^Compute/ }).click();
  await list.getByRole("status").filter({ hasText: "1 shown · 1 unread" }).waitFor();
  await filter.getByRole("button", { name: /^Runs/ }).click();
  await list.getByRole("status").filter({ hasText: "5 shown · 5 unread" }).waitFor();
  const quietHours = page.getByRole("switch", { name: "Quiet hours" });
  await quietHours.click();
  page.once("dialog", d => d.dismiss());
  const openRun = list.getByRole("article", { name: "Training finished · OpenVLA 7B LoRA" }).getByRole("link", { name: "Open run" });
  await openRun.click();
  assert.ok(page.url().endsWith("#notifications"));
  assert.equal((await (await context.request.get(origin + "/api/notifications")).json()).unread.all, 6);
  await quietHours.click();

  // Opening an item reads it and goes to its resource; the count follows.
  await list.getByRole("article", { name: "Training finished · OpenVLA 7B LoRA" }).getByRole("link", { name: "Open run" }).click();
  await page.waitForURL(/\?view=runs&job=vla-c{32}#training$/);
  await nav.getByRole("link", { name: "Notifications, 5 unread" }).waitFor();
  await page.goBack();
  await list.getByRole("article", { name: "Training finished · OpenVLA 7B LoRA" }).waitFor();
  assert.ok(!(await list.getByRole("article", { name: "Training finished · OpenVLA 7B LoRA" }).getAttribute("class")).includes("unread"));
  await page.getByRole("button", { name: "Mark all read" }).click();
  await nav.getByRole("link", { name: "Notifications", exact: true }).waitFor();
  // The badge follows the write at once; the list reads again after it.
  await list.locator(".nt-item.unread").first().waitFor({ state: "detached" });

  // A new arrival surfaces as a notice through the run notices and raises the count.
  let latest = 0;
  await page.route(origin + "/api/notifications?after=*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    latest ||= data.latest;
    const arrival = { id: latest + 1000, kind: "review", filter: "reviews", tone: "accent", title: "Review requested · LIBERO Spatial",
      detail: "evaluator submitted OpenVLA 7B for review.", workspace: "lab", workspace_name: "Manipulation lab",
      href: "?view=imports#arena", resource: { type: "arena-submission", id: "f".repeat(32) }, at: Date.now() / 1000, read: false };
    await route.fulfill({ response, json: { ...data, items: [arrival], latest: latest + 1000, unread: { ...data.unread, all: 1, reviews: 1 } } });
  });
  const notice = page.locator(".toast").filter({ hasText: "Review requested · LIBERO Spatial" });
  await notice.waitFor();
  assert.match(await notice.innerText(), /Manipulation lab/);
  await nav.getByRole("link", { name: "Notifications, 1 unread" }).waitFor();
  await page.unroute(origin + "/api/notifications?after=*");
  await notice.getByRole("button", { name: "Dismiss" }).click();

  // Preferences are saved per account and survive a reload; a stale save is refused.
  const prefs = page.getByRole("region", { name: "Preferences" });
  const browserFinished = prefs.getByRole("checkbox", { name: "Browser: Run, sweep or training finished" });
  assert.equal(await browserFinished.isChecked(), false);
  await browserFinished.check();
  await page.getByRole("region", { name: "Quiet hours" }).getByRole("switch", { name: "Quiet hours" }).click();
  await page.getByRole("button", { name: "Save preferences" }).click();
  await page.getByRole("status").filter({ hasText: "Preferences saved" }).waitFor();
  const saved = await (await context.request.get(origin + "/api/notifications/preferences")).json();
  assert.equal(saved.revision, 1);
  assert.equal(saved.preferences.kinds.finished.browser, true);
  assert.equal(saved.preferences.quiet_hours.enabled, true);
  await prefs.getByRole("checkbox", { name: "In app: Review requested" }).uncheck();
  saved.preferences.quiet_hours.start = "20:00";
  const other = await context.request.post(origin + "/api/notifications/preferences", {
    headers: { Origin: origin, "X-Workcell-Action": "notifications" }, data: { preferences: saved.preferences, revision: 1 } });
  assert.equal(other.status(), 200);
  // The list refresh sees the other window's revision. Our draft still belongs to revision 1.
  await filter.getByRole("button", { name: /^Reviews/ }).click();
  await list.getByText("Nothing here").waitFor();
  await page.getByRole("button", { name: "Save preferences" }).click();
  await page.getByText("changed in another window").waitFor();
  await page.getByRole("button", { name: "Use saved preferences" }).click();
  await prefs.locator('input[aria-label="In app: Review requested"]:checked').waitFor();
  assert.equal(await page.getByLabel("Quiet hours start").inputValue(), "20:00");
  await page.reload();
  await page.getByRole("region", { name: "Preferences" }).locator('input[aria-label="Browser: Run, sweep or training finished"]:checked').waitFor();

  // A taller window relaxes the rows; the footer stays one row of icon buttons at every desktop height.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.waitForFunction(() => document.querySelector(".nav-scroll .nav-link").getBoundingClientRect().height > 26);
  assert.ok((await nav.getByRole("button", { name: "Settings", exact: true }).boundingBox()).width <= 32);

  // A viewer of one workspace sees only that workspace: not another team's run, not the machines.
  const viewer = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const login = await viewer.request.post(origin + "/api/auth/login", { headers: { Origin: origin },
    data: { user: "reader", password: process.env.DOZO_TEST_ACCOUNT_PASSWORD } });
  assert.equal(login.status(), 200);
  const reader = await viewer.newPage();
  reader.on("pageerror", (error) => errors.push(error.message));
  await reader.goto(origin + "/workbench/#notifications");
  const readerList = reader.getByRole("region", { name: "Notifications" });
  await readerList.getByRole("article", { name: "Sweep finished · Pilot × 12" }).waitFor();
  assert.equal(await readerList.getByRole("article").count(), 4);
  assert.equal(await readerList.getByRole("article", { name: "Run failed · Pilot" }).count(), 0);
  assert.equal(await readerList.getByRole("article", { name: "Bench workstation stopped answering" }).count(), 0);
  await reader.locator(".app-sidebar").getByRole("link", { name: "Notifications, 4 unread" }).waitFor();
  await viewer.close();
  assert.deepEqual(errors, []);
  console.log("Verified the bell count, day groups, filters, read state, a new arrival as a notice, saved and conflicting preferences, workspace isolation for a viewer and the compact sidebar at 1280 × 800.");
} finally {
  await browser.close();
}
