// The notification center on the research gateway: the bell, the list by day and filter, per-item read state and
// dismissal, deleted records, opening an item of another workspace, a new arrival as a notice, per-account and
// per-browser preferences, another workspace's viewer, and the compact sidebar.
import { signInFixture } from "./gateway-login.mjs";
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
import { chromium } from "playwright-core";
import { openAccountItem } from "./account-menu.mjs";

const hosts = JSON.parse(process.argv[2]);
const origin = hosts.research;
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({ channel: "chrome" });
const errors = [];
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await signInFixture(context, origin);
  // A legacy Settings bookmark must preserve both history entries without the Navigation API.
  const legacy = await context.newPage();
  await legacy.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
  await legacy.goto(origin + "/workbench/#settings");
  const dialog = legacy.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.waitFor();
  await legacy.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await legacy.waitForFunction(() => !history.state?.dozoSettings);
  await legacy.goForward();
  await dialog.getByRole("link", { name: "Notification preferences" }).click();
  await legacy.getByRole("switch", { name: "Quiet hours" }).click();
  await legacy.evaluate(() => history.back());
  await decideDraft(legacy, "Discard unsaved notification preferences?", "Discard changes");
  await legacy.waitForURL(url => url.hash === "#home");
  await legacy.getByRole("switch", { name: "Quiet hours" }).waitFor({ state: "hidden" });
  await legacy.close();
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
  // The footer is the Hardware status alone, at the bottom of the sidebar. Account destinations are in the avatar's menu.
  const footBox = await nav.locator(".nav-foot").boundingBox();
  const navBox = await nav.boundingBox();
  assert.ok(navBox.y + navBox.height - footBox.y - footBox.height < 24, "The footer sits at the bottom of the sidebar");
  assert.equal(await nav.getByRole("button", { name: "Settings", exact: true }).count(), 0);
  await openAccountItem(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("link", { name: "Notification preferences" }).waitFor();
  // Notification choices live only on the Notifications page.
  assert.equal(await settings.getByRole("switch", { name: "Checkpoint saved" }).count(), 0);
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });

  // The bell counts the unread notifications of every workspace the administrator reads.
  const bar = page.locator(".workspace-bar");
  const bell = bar.getByRole("link", { name: /^Notifications/ });
  await bar.getByRole("link", { name: "Notifications, 7 unread" }).waitFor();
  await bell.click();
  await page.waitForURL("**/#notifications");
  const list = page.getByRole("region", { name: "Notifications" });
  await list.getByRole("article", { name: "Sweep finished · Pilot × 12" }).waitFor();
  assert.equal(await list.getByRole("article").count(), 7);
  // Opening the page reads nothing.
  assert.equal((await (await context.request.get(origin + "/api/notifications")).json()).unread.all, 7);
  const earlier = list.getByRole("group", { name: "Earlier" });
  await earlier.getByRole("article", { name: "Run failed · Qualify" }).waitFor();
  await list.getByRole("group", { name: "Yesterday" }).getByRole("article", { name: "Training finished · OpenVLA 7B LoRA" }).waitFor();
  const minutes = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  if (minutes > 5) await list.getByRole("group", { name: "Today" }).getByRole("article", { name: "Bench workstation stopped answering" }).waitFor();
  // Items of another workspace name it; a record that no longer exists says so instead of linking to it.
  assert.match(await list.getByRole("article", { name: "Run completed · Confirmation" }).innerText(), /Manipulation lab/);
  const pilot = list.getByRole("article", { name: "Run failed · Pilot" });
  assert.match(await pilot.innerText(), /Policy evaluation/);
  for (const name of ["Run failed · Pilot", "Training finished · OpenVLA 7B LoRA", "Bench workstation stopped answering"]) {
    const item = list.getByRole("article", { name });
    await item.getByText("Deleted", { exact: true }).waitFor();
    assert.equal(await item.getByRole("link").count(), 0, name + " has no dead link");
  }

  // Filters by kind, with counts.
  const filter = list.getByRole("group", { name: "Show" });
  await filter.getByRole("button", { name: /^Compute/ }).click();
  await list.getByRole("status").filter({ hasText: "1 shown · 1 unread" }).waitFor();
  assert.equal(await list.getByRole("article").count(), 1);
  await filter.getByRole("button", { name: /^Reviews/ }).click();
  await list.getByRole("status").filter({ hasText: "1 shown · 1 unread" }).waitFor();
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
  await filter.getByRole("button", { name: /^All/ }).click();
  await list.getByRole("status").filter({ hasText: "7 shown · 7 unread" }).waitFor();
  // An item of another workspace switches to it through the same guard as the workspace menu.
  const quietHours = page.getByRole("switch", { name: "Quiet hours" });
  await quietHours.click();
  const review = list.getByRole("article", { name: "Review requested · OpenVLA 7B" });
  await review.getByRole("link", { name: "Open review" }).click();
  await decideDraft(page, "Discard unsaved notification preferences?");
  assert.ok(page.url().endsWith("#notifications"));
  assert.equal((await (await context.request.get(origin + "/api/auth/session")).json()).workspace, "legacy");
  assert.equal((await (await context.request.get(origin + "/api/notifications")).json()).unread.all, 7);
  await quietHours.click();

  // Opening an item switches to its workspace, says so, reads the item and goes to its resource; the count follows.
  await review.getByRole("link", { name: "Open review" }).click();
  await page.waitForURL(/\?view=imports#arena$/);
  await page.locator(".toast").filter({ hasText: "Switched to Policy evaluation" }).waitFor();
  assert.equal((await (await context.request.get(origin + "/api/auth/session")).json()).workspace, "other");
  await bar.getByRole("link", { name: "Notifications, 6 unread" }).waitFor();
  await page.goBack();
  await review.waitFor();
  assert.ok(!(await review.getAttribute("class")).includes("unread"));
  // In its own workspace the item no longer names it.
  assert.doesNotMatch(await review.innerText(), /Policy evaluation/);
  await page.getByRole("button", { name: "Mark all read" }).click();
  await bar.getByRole("link", { name: "Notifications", exact: true }).waitFor();
  // The badge follows the write at once; the list reads again after it.
  await list.locator(".nt-item.unread").first().waitFor({ state: "detached" });

  // Each item can be marked unread again, dismissed, found under Show dismissed and restored.
  await pilot.getByRole("button", { name: "Mark unread: Run failed · Pilot" }).click();
  await bar.getByRole("link", { name: "Notifications, 1 unread" }).waitFor();
  await pilot.getByRole("button", { name: "Mark read: Run failed · Pilot" }).waitFor();
  await pilot.getByRole("button", { name: "Dismiss: Run failed · Pilot" }).click();
  await pilot.waitFor({ state: "detached" });
  await bar.getByRole("link", { name: "Notifications", exact: true }).waitFor();
  await list.getByRole("status").filter({ hasText: "6 shown · 0 unread" }).waitFor();
  const dismissed = list.getByRole("checkbox", { name: "Show dismissed" });
  await dismissed.check();
  await list.getByRole("status").filter({ hasText: "1 shown · 1 unread" }).waitFor();
  assert.ok(await page.getByRole("button", { name: "Mark all read" }).isDisabled());
  await pilot.getByRole("button", { name: "Restore: Run failed · Pilot" }).click();
  await list.getByText("No dismissed notifications").waitFor();
  await dismissed.uncheck();
  await pilot.waitFor();
  await bar.getByRole("link", { name: "Notifications, 1 unread" }).waitFor();
  await pilot.getByRole("button", { name: "Mark read: Run failed · Pilot" }).click();
  await bar.getByRole("link", { name: "Notifications", exact: true }).waitFor();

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
  await bar.getByRole("link", { name: "Notifications, 1 unread" }).waitFor();
  await page.unroute(origin + "/api/notifications?after=*");
  await notice.getByRole("button", { name: "Dismiss" }).click();

  // Checkpoint, benchmark and device notices belong to this browser and apply at once.
  const local = page.getByRole("region", { name: "This browser" });
  await local.getByRole("switch", { name: "Checkpoint saved" }).click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("dozo.preferences")).notices.checkpoints === true);
  assert.equal(await local.getByRole("switch", { name: "Checkpoint saved" }).getAttribute("aria-checked"), "true");

  // Preferences are saved per account and survive a reload; a stale save is refused.
  const prefs = page.getByRole("region", { name: "Preferences" });
  const browserFinished = prefs.getByRole("checkbox", { name: "Browser: Run, sweep or training finished" });
  await page.setViewportSize({ width: 320, height: 700 });
  await page.getByLabel("Quiet hours end").waitFor();
  assert.ok(await page.locator(".nt-quiet-row").evaluate(row =>
    document.documentElement.scrollWidth === innerWidth && row.scrollWidth <= row.clientWidth + 1),
    "Both time fields fit on a narrow phone");
  await page.setViewportSize({ width: 1280, height: 800 });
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
  await list.getByRole("status").filter({ hasText: "1 shown · 0 unread" }).waitFor();
  await page.getByRole("button", { name: "Save preferences" }).click();
  await page.getByText("changed in another window").waitFor();
  await page.getByRole("button", { name: "Use saved preferences" }).click();
  await prefs.locator('input[aria-label="In app: Review requested"]:checked').waitFor();
  assert.equal(await page.getByLabel("Quiet hours start").inputValue(), "20:00");
  await page.reload();
  await page.getByRole("region", { name: "Preferences" }).locator('input[aria-label="Browser: Run, sweep or training finished"]:checked').waitFor();

  // A taller window relaxes the rows; the footer stays one row at every desktop height.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.waitForFunction(() => document.querySelector(".nav-scroll .nav-link").getBoundingClientRect().height > 26);
  assert.ok((await nav.locator(".nav-foot").boundingBox()).height <= 41);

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
  await reader.locator(".workspace-bar").getByRole("link", { name: "Notifications, 4 unread" }).waitFor();
  // Its own workspace's items carry no workspace name.
  assert.doesNotMatch(await readerList.getByRole("article", { name: "Run completed · Confirmation" }).innerText(), /Manipulation lab/);
  await viewer.close();
  assert.deepEqual(errors, []);
  console.log("Verified the bell count, day groups, filters, per-item read and dismissal, deleted records, opening another workspace's item, a new arrival as a notice, browser notices, saved and conflicting preferences, workspace isolation for a viewer and the compact sidebar at 1280 × 800.");
} finally {
  await browser.close();
}
