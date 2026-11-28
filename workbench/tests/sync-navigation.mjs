// Check the actual shell and a saved checkpoint across an outage and navigation.
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
import {signInFixture} from "./gateway-login.mjs";

const origin = process.argv[2];
const browser = await chromium.launch({channel:"chrome"});
try {
  const ctx = await browser.newContext();
  await signInFixture(ctx, origin);
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  const registry = "**/api/training/checkpoints";
  let registryReads = 0, sessionStatus = 200, authResponses = 0;
  await page.route(registry, route => { registryReads++; return route.continue(); });
  await page.route("**/api/auth/session", route => {
    if (sessionStatus === 200) return route.continue();
    authResponses++;
    return route.fulfill({status:sessionStatus, json:{error:"Simulated session service interruption"}});
  });
  await page.goto(origin + "/workbench/#checkpoints");
  const scope = page.getByRole("combobox",{name:"Active workspace"});
  if (!(await scope.innerText()).includes("Existing lab resources")) {
    await scope.click();
    await page.getByRole("option",{name:"Existing lab resources"}).click();
  }
  const rows = page.getByRole("table",{name:"Checkpoint registry"}).getByRole("checkbox");
  await rows.first().waitFor().catch(async error => { console.error("Checkpoint view", await page.locator("main.app-main").innerText()); throw error; });
  const before = registryReads;
  const nav = name => page.locator("a.nav-link[title='"+name+"']").first().click();
  await nav("Benchmarks");
  await page.getByRole("heading",{name:"Benchmarks",exact:true}).waitFor();
  await nav("Checkpoints");
  await rows.first().waitFor();
  assert.equal(registryReads,before,"revisiting within the sync interval must reuse the approved snapshot");
  const beforeHidden = registryReads;
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {configurable:true, value:true});
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new CustomEvent("dozo:catalog-write", {detail:"/api/training/checkpoints"}));
  });
  assert.equal(registryReads,beforeHidden,"writes in a hidden tab must not start background reads");
  const afterHidden = page.waitForResponse(r => r.url().endsWith("/api/training/checkpoints"));
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await afterHidden;
  assert.ok(registryReads > beforeHidden, "returning to a dirty view must fetch even within its sync interval");
  const input = page.getByRole("searchbox",{name:"Find a checkpoint"});
  await input.fill("LoRA");
  sessionStatus = 503;
  const checkSession = async status => {
    const expected = page.waitForResponse(r=>r.url().endsWith("/api/auth/session") && r.status()===status);
    await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
    await expected;
  };
  await checkSession(503);
  await page.waitForTimeout(80);
  assert.equal(await input.inputValue(),"LoRA");
  assert.equal(await page.getByText("Account service unavailable.",{exact:true}).count(),0);
  sessionStatus = 200;
  await page.reload();
  await rows.first().waitFor();
  assert.ok(registryReads > before, "hard refresh always requests the registry");
  sessionStatus = 401;
  await checkSession(401);
  // An open session that is rejected shows “Your session ended” with no workspace data, then the sign-in form.
  await page.getByRole("heading",{name:"Your session ended",exact:true}).waitFor();
  assert.equal(await rows.count(),0);
  await page.getByRole("button",{name:"Sign in again",exact:true}).click();
  await page.getByRole("form",{name:"Sign in"}).waitFor();
  assert.equal(authResponses,2);
  console.log("Warm navigation reused the registry; hidden writes synchronized on return; session outage preserved the filter; reload fetched and denied access cleared data.");
} finally { await browser.close(); }
