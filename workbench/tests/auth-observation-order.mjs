// Exercise overlapping session and activity responses through the real browser hooks.
//
// Operator flow: staying signed in while roles, workspaces and accounts change underneath. The first
// half drives src/auth.ts (useAuth, refreshAuth, directoryChanged, signOut and the activity ping) and
// checks that out-of-order session and activity responses settle on the newest role and workspace,
// that a run submission does not cross an account or workspace switch, and that revocation and
// sign-out win over late responses. The second half opens the Accounts page in two tabs and checks
// that one tab's edit dialog survives the other tab's saves without writing stale flags.
//
// Setup: a Vite dev server over the workbench sources serves a synthetic auth-order page that mounts
// useAuth (or AccessPage with ?accounts). /api/auth/** and /api/admin/directory are stubbed in the
// browser context from an in-memory identity and account list; no gateway or real account runs.
//
// Run directly with `node workbench/tests/auth-observation-order.mjs` (part of make test-browser).
// Needs a local Chrome for playwright-core.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const cacheDir = await mkdtemp(join(tmpdir(), "dozo-auth-order-"));
const fixtureModule = "/src/auth-order-fixture.js";
const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, cacheDir,
  server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error",
  optimizeDeps: {include:["react", "react-dom/client"]},
  plugins: [{name:"auth-order-fixture", resolveId(id) { if (id === fixtureModule) return id; },
    load(id) { if (id === fixtureModule) return `
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {useAuth, refreshAuth, directoryChanged, signOut} from '/src/auth.ts';
      Object.assign(window,{refreshAuth,directoryChanged,signOut});
      const AccessPage = location.search === '?accounts' && (await import('/src/access/AccessPage.tsx')).default;
      function Status(){
        const s=useAuth();
        if (AccessPage && s.status === 'signed-in') return React.createElement(AccessPage);
        return React.createElement('output',{},[s.status,s.admin,s.workspace].join('/'));
      }
      createRoot(document.getElementById('root')).render(React.createElement(Status));
    `; },
  }],
});
let browser;
try {
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({channel:"chrome"});
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  page.on("pageerror", error => console.error(error.message));
  const identity = (admin, workspace) => ({
    user:"operator", admin, workspace, workspaces:[{id:workspace, name:workspace, role:admin ? "editor" : "viewer"}],
    expires:Date.now()/1000 + 3600, idle_expires:Date.now()/1000 + 600,
  });
  const initial = identity(true, "lab-a");
  const reduced = identity(false, "lab-b");
  let current = initial;
  await context.route("**/api/auth/**", route => route.fulfill({json:current}));
  await context.route(/\/auth-order(\?accounts)?$/, route => route.fulfill({contentType:"text/html", body:`
    <div id="root"></div><button id="activity">Record activity</button>
    <script>window.dozoSite={ui:{request_timeout_ms:10000,action_timeout_ms:10000,library_poll_ms:60000}}</script>
    <script type="module" src="${fixtureModule}"></script>`}));
  const status = page.locator("output");
  /**
   * Wait until the fixture's <output> shows the expected auth state.
   * @param {string} expected "status/admin/workspace", for example "signed-in/true/lab-a".
   */
  async function waitState(expected) {
    await page.waitForFunction(text => document.querySelector("output")?.textContent === text, expected);
  }
  /** Restore the editor identity in lab-a and reload the fixture page so each scenario starts clean. */
  async function reset() {
    current = initial;
    await page.goto(origin + "auth-order");
    await waitState("signed-in/true/lab-a");
  }
  /**
   * Intercept the next request to one /api/auth endpoint and leave it unanswered.
   * @param {string} endpoint Path under /api/auth/, such as "session" or "activity".
   * @returns {Promise<{route: Promise<import("playwright-core").Route>}>} The held route; the scenario
   *   fulfills it later to deliver a response out of order.
   */
  async function hold(endpoint) {
    const {promise,resolve} = Promise.withResolvers();
    await page.route("**/api/auth/" + endpoint, route => { resolve(route); }, {times:1});
    return {route:promise};
  }
  /** Start a session check in the page without awaiting it; the promise is kept on window.pendingCheck. */
  async function startCheck() {
    await page.evaluate(() => { window.pendingCheck = window.refreshAuth(); });
  }
  /**
   * Answer a held activity request and wait until the response is consumed and React has painted.
   * @param {Promise<import("playwright-core").Route>} route The held route from hold("activity").
   * @param {object} options Playwright route.fulfill options for the late response.
   */
  async function completeActivity(route, options) {
    const finished = page.waitForEvent("requestfinished", req => req.url().endsWith("/api/auth/activity"));
    await (await route).fulfill(options);
    await finished;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }

  await reset();
  // A submission started in one tab must not follow a workspace or account switch during hashing.
  for (const next of [identity(true, "lab-b"), {...initial, user:"other"}]) {
    current = next;
    const result = await page.evaluate(async () => {
      const {submitRun} = await import("/src/runSubmission.ts");
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      crypto.subtle.digest = async (...args) => { await window.refreshAuth(); return digest(...args); };
      let sent = false;
      const message = await submitRun("rsiLine", null, {title:"Scope test"}, async () => {
        sent = true;
        return {id:"rsi-line-" + "1".repeat(32)};
      }).catch(error => error.message);
      return {sent, message};
    });
    assert.equal(result.sent, false);
    assert.match(result.message, /account or workspace changed/i);
    await reset();
  }
  // An activity response that left before a role reduction must not restore the older admin flag.
  const oldActivity = await hold("activity");
  await page.locator("#activity").click();
  await oldActivity.route;
  current = identity(false, "lab-a");
  await page.evaluate(() => window.refreshAuth());
  await waitState("signed-in/false/lab-a");
  await completeActivity(oldActivity.route, {json:initial});
  assert.equal(await status.textContent(),"signed-in/false/lab-a");

  await reset();
  // A session check that started before a newer activity response must not switch back to lab-a.
  const oldCheck = await hold("session");
  await startCheck();
  await oldCheck.route;
  current = identity(true, "lab-b");
  await page.locator("#activity").click();
  await waitState("signed-in/true/lab-b");
  await (await oldCheck.route).fulfill({json:initial});
  await page.evaluate(() => window.pendingCheck);
  assert.equal(await status.textContent(),"signed-in/true/lab-b");

  await reset();
  // A check started before this tab's own directory write must not restore the access that write reduced.
  const beforeWrite = await hold("session");
  await startCheck();
  await beforeWrite.route;
  current = reduced;
  await page.evaluate(() => window.directoryChanged());
  await waitState("signed-in/false/lab-b");
  await (await beforeWrite.route).fulfill({json:initial});
  await page.evaluate(() => window.pendingCheck);
  assert.equal(await status.textContent(),"signed-in/false/lab-b");

  await reset();
  // A directory notification keeps the editor mounted through revalidation.
  // A reduction in access and an explicit revocation still take effect.
  const directoryNotice = () => page.evaluate(() => {
    const peer = new BroadcastChannel("dozo:identity");
    peer.postMessage("directory-changed");
    peer.close();
  });
  const directoryCheck = await hold("session");
  await directoryNotice();
  await directoryCheck.route;
  assert.equal(await status.textContent(),"signed-in/true/lab-a");
  await (await directoryCheck.route).fulfill({json:reduced});
  await waitState("signed-in/false/lab-b");
  const revokedDirectory = await hold("session");
  await directoryNotice();
  await (await revokedDirectory.route).fulfill({status:401,json:{signed_out:true}});
  await waitState("signed-out/false/");

  await reset();
  // A 401 on an activity ping signs the operator out even after a newer successful session check.
  const revoked = await hold("activity");
  await page.locator("#activity").click();
  await revoked.route;
  await page.evaluate(() => window.refreshAuth());
  // The observable contract is revocation. Chrome can release an unread 401
  // response body without reporting requestfinished after the UI signs out.
  await (await revoked.route).fulfill({status:401, json:{signed_out:true, error:"The session has ended."}});
  await waitState("signed-out/false/");

  await reset();
  // A session check that resolves after Sign out must not sign the operator back in.
  const beforeLogout = await hold("session");
  await startCheck();
  await beforeLogout.route;
  await page.evaluate(() => window.signOut());
  await (await beforeLogout.route).fulfill({json:initial});
  await page.evaluate(() => window.pendingCheck);
  assert.equal(await status.textContent(),"signed-out/false/");

  // Both tabs use the real directory notification and editor with an in-memory directory.
  current = initial;
  const peer = await context.newPage();
  const accounts = ["scientist", "colleague"].map(user => ({user, admin:true, enabled:true}));
  const writes = [];
  await context.route("**/api/admin/directory", route => {
    if (route.request().method() === "POST") {
      const change = route.request().postDataJSON();
      writes.push(change);
      const account = accounts.find(a => a.user === change.user);
      for (const key of ["enabled", "admin"]) if (key in change) account[key] = change[key];
    }
    return route.fulfill({json:{accounts, teams:[], workspaces:[], audit:[]}});
  });
  const row = (tab, user) => tab.locator("tbody tr").filter({hasText:user});
  const manage = (tab, user) => row(tab, user).getByRole("button", {name:"Manage"}).click();
  const save = tab => tab.getByRole("button", {name:"Save changes"}).click();
  // Deactivated accounts stay listed only on request; both tabs follow the scientist through deactivation.
  for (const tab of [page, peer]) {
    await tab.goto(origin + "auth-order?accounts");
    await tab.getByLabel(/^Show deactivated/).check();
  }
  await manage(page, "scientist");
  const draft = page.getByRole("dialog");
  const password = "temporary fixture draft";
  await draft.getByLabel("Reset password (optional)", {exact:true}).fill(password);
  await draft.getByLabel("Confirm reset password", {exact:true}).fill(password);
  await draft.getByLabel("Administrator privileges").uncheck();
  await manage(peer, "colleague");
  await peer.getByLabel("Account active").uncheck();
  await save(peer);
  // A peer's save of a different account leaves this tab's open draft as it was: no conflict notice.
  await row(page, "colleague").getByText("Deactivated").waitFor();
  assert.equal(await draft.getByRole("status").count(), 0);
  assert.equal(await draft.getByLabel("Administrator privileges").isChecked(), false);

  // When the peer deactivates the same account, the draft shows the conflict, adopts the newer active
  // flag and keeps its own admin edit; the password reset asks for confirmation and the save writes
  // only the fields this tab changed.
  await manage(peer, "scientist");
  await peer.getByLabel("Account active").uncheck();
  await save(peer);
  await draft.getByText(/This account changed/).waitFor();
  assert.equal(await draft.getByLabel("Account active").isChecked(), false);
  assert.equal(await draft.getByLabel("Administrator privileges").isChecked(), false);
  await save(page);
  await draft.getByRole("button", {name:"Confirm change"}).click();
  await draft.waitFor({state:"hidden"});
  assert.deepEqual(writes.at(-1), {action:"update_account", user:"scientist", admin:false, password});

  // An untouched draft adopts the peer's newer admin grant, and saving it writes nothing.
  await row(peer, "scientist").getByText("Member").waitFor();
  await manage(page, "scientist");
  await manage(peer, "scientist");
  await peer.getByLabel("Administrator privileges").check();
  await save(peer);
  await draft.getByText(/This account changed/).waitFor();
  assert.equal(await draft.getByLabel("Administrator privileges").isChecked(), true);
  await save(page);
  await draft.waitFor({state:"hidden"});
  assert.equal(writes.length, 4, "Saving an untouched draft must not write stale privileges");
  await peer.close();
  console.log("Account edits survived unrelated changes and preserved newer flags from a second tab.");
  console.log("Session and activity responses preserved the latest role and workspace in both orders, rechecked directory writes and respected revocation and logout.");
} finally {
  await browser?.close();
  await vite.close();
  await rm(cacheDir, {recursive:true, force:true});
}
