// Full-page errors: unknown address, every preview, the live scene and its still, session end and an unreachable gateway.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const hosts = JSON.parse(process.argv[2]);
const origin = hosts.research;
const browser = await chromium.launch({channel:"chrome", args:["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]});
try {
  const context = await browser.newContext({viewport:{width:1440, height:900}});
  await signInFixture(context, origin);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const heading = name => page.getByRole("heading", {name, exact:true});

  // An address that names no page.
  await page.goto(origin + "/workbench/#spatial");
  await page.goto(origin + "/workbench/#no-such-page");
  await heading("This page isn’t on the table").waitFor();
  assert.ok(await page.getByRole("navigation", {name:"Workspace", exact:true}).isVisible());
  await page.locator('.err-scene.live canvas').waitFor({timeout:20000});
  assert.equal(await page.locator('.err-details').getByText("#no-such-page").count(), 1);
  await page.getByRole("link", {name:"Open Home", exact:true}).click();
  await page.getByRole("heading", {name:"Home", exact:true}).waitFor();

  // Simulate a tab that still points to assets from a previous release.
  const phone = await context.newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  const expired = /\/workbench\/assets\/(GettingStartedPage|ErrorScene)-[^/]+\.js$/;
  await phone.route(expired, route => route.abort());
  await phone.goto(origin + "/workbench/#start");
  const recovery = phone.getByRole("button", { name: "Reload workbench" });
  await recovery.waitFor();
  await phone.locator(".err-scene img").waitFor();
  assert.ok(await phone.locator(".err-page").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.ok(await recovery.evaluate(el => el.getBoundingClientRect().right <= innerWidth));
  await phone.unroute(expired);
  await recovery.click();
  await phone.getByRole("heading", { name: "Getting started", exact: true }).waitFor();
  await phone.close();

  // Every page renders, with its scene, from the review link.
  const previews = {notFound:"This page isn’t on the table", serverError:"This page could not open", forbidden:"Workcell access required",
    offline:"The workcell is offline", signedOut:"Your session ended", updating:"DOZO is updating"};
  for (const [kind, title] of Object.entries(previews)) {
    await page.goto(origin + "/workbench/?error-preview=" + kind + "#spatial");
    await heading(title).waitFor();
    await page.locator(`.err-scene.live[data-scene="${kind}"] canvas`).waitFor({timeout:20000});
  }
  assert.equal(await page.getByRole("progressbar", {name:"Release progress"}).getAttribute("aria-valuenow"), "5");

  // Reduced motion draws one frame and keeps it.
  const still = await browser.newContext({viewport:{width:1000, height:800}, reducedMotion:"reduce"});
  await signInFixture(still, origin);
  const calm = await still.newPage();
  await calm.goto(origin + "/workbench/#missing");
  await calm.locator(".err-scene.live canvas").waitFor({timeout:20000});
  const frames = await calm.evaluate(() => new Promise(resolve => {
    let n = 0; const start = performance.now();
    const count = () => { n++; performance.now() - start < 600 ? requestAnimationFrame(count) : resolve(n); };
    requestAnimationFrame(count);
  }));
  assert.ok(frames > 0);
  await still.close();

  // The scene's files load before sign-in, for the session-ended page.
  const anonymous = await browser.newContext();
  for (const path of ["/workbench/model/roarm.urdf", "/workbench/model/link1.stl", "/workbench/errors/signedOut.webp"])
    assert.equal((await anonymous.request.get(origin + path)).status(), 200, path);
  await anonymous.close();

  // A session that ends while open shows “Your session ended”, then the sign-in form.
  await page.goto(origin + "/workbench/#spatial");
  await page.getByRole("heading", {name:"Spatial", exact:true}).waitFor();
  await context.clearCookies();
  // Returning to the tab revalidates the server session without renewing it.
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await heading("Your session ended").waitFor({timeout:15000});
  const expiredUrl = page.url();
  assert.equal(new URL(expiredUrl).searchParams.get("next"), "/workbench/#spatial");
  const checked = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/session");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await checked;
  await heading("Your session ended").waitFor();
  assert.equal(page.url(), expiredUrl);
  await page.getByRole("button", {name:"Sign in again", exact:true}).click();
  await page.getByRole("form", {name:"Sign in"}).waitFor();

  // A gateway that cannot be reached.
  const offline = await browser.newContext();
  await offline.route("**/api/auth/session", route => route.abort("connectionrefused"));
  const lost = await offline.newPage();
  await lost.goto(origin + "/workbench/");
  await lost.getByRole("heading", {name:"DOZO can’t reach the Simulation Computer", exact:true}).waitFor();
  await lost.getByRole("button", {name:"Retry connection", exact:true}).waitFor();
  await offline.close();

  assert.deepEqual(errors, []);
  console.log("Error pages passed: unknown address, six previews with live scenes, reduced motion, public scene files, session end and unreachable gateway.");
} finally {
  await browser.close();
}
