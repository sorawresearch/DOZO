// Drive the research assistant through the signed-in UI with a scripted model: a full-page task with tools
// and typed results, an approval that is denied, the window reading the current page, settings that
// persist, and a viewer who cannot change workspace settings.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import { chromium } from "playwright-core";
import { choose } from "./controls.mjs";
import { signInFixture } from "./gateway-login.mjs";

const origin = process.argv[2];
const browser = await chromium.launch({ channel: "chrome" });
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await signInFixture(ctx, origin);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(20000);
  const main = page.locator("main");

  // Providers ship off: the page opens on a new install first.
  const fixtureKey = "test-" + randomUUID();
  const { workspace } = await (await ctx.request.get(origin + "/api/auth/session")).json();
  const raWrite = async (path, data) => {
    const response = await ctx.request.post(origin + "/api/ra/" + path, { data,
      headers: { Origin: origin, "X-Workcell-Action": "assistant", "X-Dozo-Workspace": workspace ?? "" } });
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  await page.goto(origin + "/workbench/#assistant");
  await main.getByRole("heading", { name: "What should we look into?" }).waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Message");
  assert.equal(await main.getByRole("navigation", { name: "Research assistant" }).count(), 0, "no page tabs");
  assert.equal(await main.locator(".ra-tabs, .ra-welcome p, .ra-welcome .ra-tile").count(), 0);
  const rail = main.locator(".ra-rail");
  assert.equal(Math.round((await rail.boundingBox()).width), 248);
  const [greeting, composer, idea] = await Promise.all([main.getByRole("heading", { name: "What should we look into?" }),
    main.locator(".ra-composer"), main.locator(".ra-idea").first()].map(l => l.boundingBox()));
  assert.ok(greeting.y < composer.y && composer.y < idea.y && composer.y + composer.height < 0.7 * 960);
  assert.equal(await main.locator(".ra-idea").count(), 4);
  assert.ok(composer.width <= 760);
  await rail.getByRole("link", { name: "Assistant settings", exact: true }).click();
  await main.locator(".ras-section h2").first().waitFor();
  assert.equal(new URL(page.url()).searchParams.get("view"), "settings");
  assert.equal(await rail.locator(".ra-session, .ra-search").count(), 0, "the settings view lists no conversations");
  await rail.getByRole("button", { name: "New conversation" }).waitFor();
  await rail.getByRole("link", { name: "Back to conversations", exact: true }).click();
  await main.getByRole("heading", { name: "What should we look into?" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("view"), null);
  const modelButton = main.locator(".ra-composer .ra-model");
  const menu = main.getByRole("dialog", { name: "Choose a model" });
  const group = title => menu.getByRole("group", { name: title, exact: true });
  const settingsNow = async () => (await ctx.request.get(origin + "/api/ra/settings")).json();
  const sourcesSeen = [];
  page.on("request", r => { if (new URL(r.url()).pathname === "/api/ra/sources") sourcesSeen.push(r.url()); });
  assert.equal(await main.getByLabel("Message").getAttribute("placeholder"), "Ask, or give a task");
  await main.getByRole("button", { name: "Choose a model", exact: true }).waitFor();
  const notice = main.locator(".ra-model-notice");
  assert.match(await notice.innerText(), /Turned off for this workspace/);
  assert.equal(sourcesSeen.length, 0, "sources wait for a model menu");
  await modelButton.click();
  await group("Local").locator(".ra-model-off").getByText("Turned off for this workspace").waitFor();
  assert.deepEqual(sourcesSeen.map(url => new URL(url).searchParams.get("kind")).sort(), ["local", "plans"]);
  assert.deepEqual(await menu.getByRole("group").evaluateAll(n => n.map(e => e.getAttribute("aria-label"))), ["Subscription plans", "API providers", "Local"]);
  assert.equal(await menu.getByRole("option").count(), 0, "nothing can be chosen on a new install");
  await menu.locator(".ra-model-off", { hasText: "Anthropic" }).getByRole("link", { name: "Set up" }).waitFor();
  const shape = await menu.boundingBox();
  assert.ok(shape.y >= 0 && shape.y + shape.height <= 960 && shape.x >= 0);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 320, height: 568 });
  await modelButton.click();
  const shortSearch = menu.getByLabel("Search models");
  const shortBounds = await menu.boundingBox();
  assert.ok(shortBounds.y >= 0 && shortBounds.y + shortBounds.height <= 568);
  assert.ok(await shortSearch.evaluate(el => el === document.activeElement));
  await shortSearch.click({ trial: true });
  const shortList = menu.getByRole("listbox");
  assert.ok(await shortList.locator(".ra-model-off").evaluateAll(providers => providers.every(provider => {
    const reason = provider.querySelector("span").getBoundingClientRect();
    const action = provider.querySelector("a")?.getBoundingClientRect();
    return !action || reason.top >= action.bottom || reason.right <= action.left;
  })), "the disabled reason and setup link do not overlap");
  assert.ok(await shortList.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop > 0; }));
  assert.ok((await shortSearch.boundingBox()).y >= 0);
  await page.keyboard.press("Escape");
  assert.ok(await modelButton.evaluate(el => el === document.activeElement));
  await page.setViewportSize({ width: 1280, height: 280 });
  await main.getByLabel("Message").fill("A long draft\n".repeat(15));
  const lastIdea = main.locator(".ra-idea").last();
  await lastIdea.scrollIntoViewIfNeeded();
  assert.ok(await lastIdea.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight), "a short window can reach the suggestions");
  await main.getByLabel("Message").fill("");
  await page.setViewportSize({ width: 1440, height: 960 });
  await notice.getByRole("link", { name: "Set up" }).click();
  assert.equal(new URL(page.url()).searchParams.get("provider"), "anthropic");
  await main.locator("#ras-provider-anthropic").waitFor();
  const target = await main.locator("#ras-provider-anthropic").boundingBox();
  assert.ok(target.y >= 0 && target.y < 960, "Set up shows the provider's card");
  await main.locator(".ra-rail").getByRole("link", { name: "Back to conversations", exact: true }).click();

  // A closed launcher reads preferences only. Opening it verifies the saved choice before any turn.
  const windowSeen = [];
  const trackWindow = r => windowSeen.push(new URL(r.url()).pathname);
  page.on("request", trackWindow);
  const launcher = page.getByRole("button", { name: /^Research assistant/ });
  const win = page.getByRole("dialog", { name: "Research assistant" });
  await page.goto(origin + "/workbench/?view=board#arena");
  await launcher.waitFor();
  assert.ok(!windowSeen.includes("/api/ra/settings") && !windowSeen.includes("/api/ra/sources"));
  let releaseSettings;
  const holdSettings = new Promise(resolve => { releaseSettings = resolve; });
  await page.route("**/api/ra/settings", async route => { await holdSettings; await route.continue(); });
  await launcher.click();
  const windowDraft = win.getByLabel("Message");
  try {
    await windowDraft.fill("Keep this until a model is ready");
    assert.equal(await win.locator(".ra-model").count(), 0);
    assert.ok(await win.getByRole("button", { name: "Send", exact: true }).isDisabled());
    await windowDraft.press("Enter");
  } finally { releaseSettings(); }
  await win.getByRole("button", { name: "Choose a model", exact: true }).waitFor();
  assert.match(await win.locator(".ra-model-notice").innerText(), /Turned off for this workspace/);
  assert.ok(await win.getByRole("button", { name: "Send", exact: true }).isDisabled());
  await windowDraft.press("Enter");
  assert.equal(await windowDraft.inputValue(), "Keep this until a model is ready");
  assert.ok(!windowSeen.includes("/api/ra/sessions") && !windowSeen.includes("/api/ra/sources"));
  await page.unroute("**/api/ra/settings");
  await page.setViewportSize({ width: 320, height: 568 });
  await page.reload();
  await launcher.click();
  await win.getByRole("button", { name: "Choose a model", exact: true }).waitFor();
  assert.match(await win.locator(".ra-model-notice").innerText(), /Turned off for this workspace/);
  assert.ok(await win.locator(".ra-window-empty p").evaluate(el =>
    el.getBoundingClientRect().top >= el.closest(".ra-scroll").getBoundingClientRect().top),
    "the first instruction is visible when a new short window opens");
  await page.setViewportSize({ width: 1440, height: 960 });
  page.off("request", trackWindow);
  await page.goto(origin + "/workbench/#assistant");

  // Verify an Anthropic key (the fixture lists its models), then turn Anthropic and Local on.
  await raWrite("keys", { provider: "anthropic", key: fixtureKey });
  const shipped = await (await ctx.request.get(origin + "/api/ra/settings")).json();
  assert.ok(!Object.values(shipped.workspace.values.providers).some(p => p.enabled), "providers ship off");
  const team = structuredClone(shipped.workspace.values);
  team.providers.anthropic.enabled = true;
  team.providers.local.enabled = true;
  await raWrite("settings", { changes: { workspace: { values: team, revision: shipped.workspace.revision } } });
  await page.reload();
  await main.getByRole("heading", { name: "Research assistant" }).waitFor();
  await main.getByText("Assistant ready").waitFor();
  const initial = await (await ctx.request.get(origin + "/api/ra/launcher")).json();
  assert.equal(initial.values.launcher.mark, "arm");
  await main.locator('.ra-head .ra-mark.st-ready[data-figure="arm"]').waitFor();
  const navGlyph = page.getByRole("navigation",{name:"Workspace",exact:true}).getByRole("link",{name:"Research assistant"}).locator("svg path");
  const compactPath = await navGlyph.getAttribute("d");
  assert.ok(compactPath?.length > 20 && readFileSync(new URL("../../design/prototype/RAIcon.dc.html", import.meta.url), "utf8").includes('d="' + compactPath + '"'), "the navigation glyph uses the signed-off prototype");
  await page.emulateMedia({reducedMotion:"reduce"});
  assert.equal(await main.locator(".ra-head .ra-mark-eyes").evaluate(node => getComputedStyle(node).animationName), "none");
  await page.emulateMedia({reducedMotion:"no-preference"});
  assert.equal(await main.locator(".ra-head .ra-mark-eyes").evaluate(node => getComputedStyle(node).animationName), "ra-eye-blink");
  // The model menu, starting with the sources read failing.
  let failing = true, release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/ra/sources?kind=*", async route => {
    if (failing) return route.fulfill({ status: 503, json: { error: "down" } });
    await held;
    await route.continue();
  });
  await page.reload();
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).click();
  await group("Subscription plans").getByText("Status unavailable").waitFor();
  await group("Local").getByText("Status unavailable").waitFor();
  await group("API providers").getByRole("option", { name: /Claude Haiku 4\.5/ }).waitFor();       // hosted is complete without sources
  assert.equal(await group("API providers").getByRole("option", { name: /Claude Sonnet 4\.6/ }).getAttribute("aria-selected"), "true");
  await group("API providers").locator(".ra-model-off", { hasText: "OpenAI" }).getByText("Turned off for this workspace").waitFor();
  failing = false;
  await group("Local").getByRole("button", { name: "Check again" }).click();
  await group("Subscription plans").getByText("Checking the Simulation Computer…").waitFor();
  await group("Local").getByText("Checking the Simulation Computer…").waitFor();
  const checkingReads = sourcesSeen.length;
  await modelButton.click();
  await modelButton.click();
  await group("Local").getByText("Checking the Simulation Computer…").waitFor();
  assert.equal(sourcesSeen.length, checkingReads, "reopening shares the pending source check");
  // The row reached with the keyboard stays the active one when the sources answer and rows are added.
  const activeRow = () => page.evaluate(() => document.getElementById(document.querySelector('main [aria-label="Search models"]').getAttribute("aria-activedescendant") ?? "")?.textContent);
  await page.keyboard.press("ArrowDown");
  const reached = await activeRow();
  assert.ok(reached && !/Sonnet 4\.6/.test(reached), "the arrow left the current choice");
  release();
  await group("Local").getByRole("option", { name: /lab-local/ }).nth(2).waitFor();
  assert.equal(await activeRow(), reached, "new rows keep the keyboard position");
  assert.deepEqual(await group("Local").locator(".ra-model-under").allInnerTexts(), ["127.0.0.1:8000", "127.0.0.1:11434", "127.0.0.1:1234"]);
  await group("Subscription plans").locator(".ra-model-off", { hasText: "Claude Code" }).getByText("Turned off for this workspace").waitFor();
  await page.unroute("**/api/ra/sources?kind=*");
  const reads = sourcesSeen.length;
  // Keyboard only: every enabled row is reachable and nothing else; Escape closes and focus returns.
  const search = menu.getByLabel("Search models");
  const total = await menu.getByRole("option").count(), visited = new Set();
  for (let i = 0; i < total; i++) { await page.keyboard.press("ArrowDown"); visited.add(await search.getAttribute("aria-activedescendant")); }
  assert.equal(visited.size, total);
  await search.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })));
  await page.waitForTimeout(300);
  assert.ok(await menu.isVisible(), "Enter that commits input-method text chooses nothing");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.ok(await modelButton.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await menu.waitFor();
  assert.equal(sourcesSeen.length, reads, "a menu reopened within a minute reads sources once");
  await page.keyboard.type("haiku");
  assert.deepEqual([await menu.getByRole("option").count(), await menu.locator(".ra-model-off").count()], [1, 0]);
  // The choice is committed before the next turn can use it, including keyboard submission.
  let finishSave;
  const savingChoice = new Promise(resolve => { finishSave = resolve; });
  let redundantReads = 0;
  await page.route("**/api/ra/settings", async route => {
    if (route.request().method() === "GET") {
      redundantReads++;
      return route.fulfill({ status: 503, json: { error: "Unexpected refresh." } });
    }
    if (route.request().method() === "POST") await savingChoice;
    await route.continue();
  });
  const posted = page.waitForRequest(r => new URL(r.url()).pathname === "/api/ra/settings" && r.method() === "POST");
  await page.keyboard.press("Enter");
  assert.deepEqual(Object.keys((await posted).postDataJSON().changes), ["account"]);
  assert.ok(await modelButton.evaluate(el => el === document.activeElement));
  try {
    assert.ok(await modelButton.isDisabled());
    const draft = main.getByLabel("Message");
    await draft.fill("Keep this draft on the selected model");
    assert.ok(await main.getByRole("button", { name: "Send", exact: true }).isDisabled());
    await draft.press("Enter");
    assert.equal(await draft.inputValue(), "Keep this draft on the selected model");
    await draft.fill("");
  } finally { finishSave(); }
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor();
  assert.equal(redundantReads, 0, "the confirmed model save is sufficient");
  await page.unroute("**/api/ra/settings");
  assert.deepEqual((await settingsNow()).personal.values.models.chat, { provider: "anthropic", model: "claude-haiku-4-5" });
  // The same mounted route must discard the old workspace's verified provider before the next read finishes.
  const scope = page.getByRole("combobox", {name:"Active workspace"});
  let releaseScope;
  const scopeRead = new Promise(resolve => { releaseScope = resolve; });
  await page.route("**/api/ra/settings", async route => { await scopeRead; await route.continue(); }, {times:1});
  const requestedScope = page.waitForRequest("**/api/ra/settings");
  await choose(scope, workspace === "reading" ? "legacy" : "reading");
  await requestedScope;
  try {
    const draft = main.getByLabel("Message");
    await draft.fill("Hold until this workspace loads");
    assert.equal(await modelButton.count(), 0);
    assert.ok(await main.getByRole("button", { name: "Send", exact: true }).isDisabled());
  } finally { releaseScope(); }
  await notice.getByText(/Turned off for this workspace/).waitFor();
  await choose(scope, workspace);
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor();
  // Settings shows the same choice.
  await main.locator(".ra-rail").getByRole("link", { name: "Assistant settings", exact: true }).click();
  assert.equal(await main.getByLabel("Full-page conversations model", { exact: true }).getAttribute("value"), "claude-haiku-4-5");
  await main.locator(".ra-rail").getByRole("link", { name: "Back to conversations", exact: true }).click();
  // Effort: Haiku 4.5 documents none; Sonnet 4.6 lists four with High as the default.
  await modelButton.click();
  assert.equal(await menu.getByRole("radiogroup", { name: "Effort" }).count(), 0);
  await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).click();
  const effort = menu.getByRole("radiogroup", { name: "Effort" });
  assert.deepEqual(await effort.getByRole("radio").allInnerTexts(), ["Default · High", "Low", "Medium", "High", "Max"]);
  await menu.getByText("Context window 1,000,000 tokens").waitFor();
  await effort.getByRole("radio", { name: "Max", exact: true }).click();
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6 · Max", exact: true }).click();
  await effort.getByRole("radio", { name: "Default · High", exact: true }).click();
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor();
  assert.deepEqual((await settingsNow()).personal.values.models.chat, { provider: "anthropic", model: "claude-sonnet-4-6" });
  // Personal settings changed elsewhere after this page read them: one reload, one retry, both changes kept.
  const stale = await settingsNow();
  await raWrite("settings", { changes: { account: { values: { ...stale.personal.values, max_output_tokens: 4096 }, revision: stale.personal.revision } } });
  const statuses = [];
  const watch = r => { if (new URL(r.url()).pathname === "/api/ra/settings" && r.request().method() === "POST") statuses.push(r.status()); };
  page.on("response", watch);
  await modelButton.click();
  await menu.getByRole("option", { name: /Claude Haiku 4\.5/ }).click();
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor();
  page.off("response", watch);
  assert.deepEqual(statuses, [409, 200], "one reload and one retry");
  const merged = (await settingsNow()).personal.values;
  assert.deepEqual([merged.max_output_tokens, merged.models.chat.model], [4096, "claude-haiku-4-5"]);
  // An edit to the same model in another tab must survive a conflicting selection.
  const otherTab = await settingsNow();
  const otherChoice = { provider: "anthropic", model: "claude-sonnet-4-6", effort: "max" };
  await raWrite("settings", { changes: { account: { revision: otherTab.personal.revision, values: {
    ...otherTab.personal.values, models: { ...otherTab.personal.values.models, chat: otherChoice } } } } });
  statuses.length = 0;
  page.on("response", watch);
  await modelButton.click();
  await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await page.locator(".toast").getByText("The model changed elsewhere. Review the current model and choose again.").waitFor();
  page.off("response", watch);
  assert.deepEqual(statuses, [409]);
  assert.deepEqual((await settingsNow()).personal.values.models.chat, otherChoice);
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6 · Max", exact: true }).click();
  await menu.getByRole("option", { name: /Claude Haiku 4\.5/ }).click();
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor();
  // Any other refusal: the server's sentence as a toast, the previous choice kept.
  await page.route("**/api/ra/settings", route => route.request().method() === "POST"
    ? route.fulfill({ status: 400, json: { error: "Choose a model enabled in the workspace's assistant settings." } }) : route.continue());
  await modelButton.click();
  await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await page.locator(".toast").getByText("Choose a model enabled in the workspace's assistant settings.").waitFor();
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor();
  await page.unroute("**/api/ra/settings");
  // A hanging retry after a revision conflict must time out and reread settings before unblocking sends.
  const deadline = await page.evaluate(() => {
    const ui = window.dozoSite.ui, previous = ui.action_timeout_ms;
    ui.action_timeout_ms = 200;
    return previous;
  });
  const attempts = [];
  await page.route("**/api/ra/settings", route => {
    const method = route.request().method();
    attempts.push(method);
    if (method === "GET") return route.continue();
    if (attempts.length === 1) return route.fulfill({status:409, json:{error:"Stale revision."}});
    // Hold the retry until the browser aborts it.
  });
  try {
    await modelButton.click();
    await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
    await page.waitForFunction(() => !document.querySelector("main .ra-model")?.hasAttribute("aria-busy"), null, {timeout:3000});
    assert.deepEqual(attempts, ["POST", "GET", "POST", "GET"]);
    await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor();
  } finally {
    await page.unroute("**/api/ra/settings");
    await page.evaluate(ms => { window.dozoSite.ui.action_timeout_ms = ms; }, deadline);
  }
  // A committed choice with an unreadable reply needs a successful reconciliation before sending.
  await page.route("**/api/ra/settings", async route => {
    if (route.request().method() === "GET") return route.fulfill({status:503, json:{error:"Reconciliation interrupted."}});
    const response = await route.fetch();
    assert.ok(response.ok());
    await route.fulfill({status:200, contentType:"application/json", body:"{"});
  });
  await modelButton.click();
  await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await main.getByText("Reconciliation interrupted.").waitFor();
  await main.getByLabel("Message").fill("Keep this until the choice is confirmed");
  assert.ok(await main.getByRole("button", { name: "Send", exact: true }).isDisabled());
  await page.unroute("**/api/ra/settings");
  await main.getByRole("button", {name:"Retry", exact:true}).click();
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor();
  await main.getByLabel("Message").fill("");
  // The same model ID on three endpoints; the second is not the workspace default.
  await modelButton.click();
  await group("Local").getByRole("option", { name: /lab-local/ }).nth(1).click();
  await main.getByRole("button", { name: "Model: lab-local", exact: true }).click();
  assert.deepEqual((await settingsNow()).personal.values.models.chat, { provider: "local", model: "lab-local", endpoint: "http://127.0.0.1:11434/v1" });
  assert.deepEqual(await group("Local").getByRole("option").evaluateAll(n => n.map(e => e.getAttribute("aria-selected"))), ["false", "true", "false"]);
  await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/ra/settings" && r.request().method() === "POST" && r.ok()),
    group("Local").getByRole("option", { name: /lab-local/ }).first().click()]);   // the label does not change, so wait for the save
  assert.deepEqual((await settingsNow()).personal.values.models.chat, { provider: "local", model: "lab-local" });
  // A model ID typed in Settings that no server lists.
  const typed = await settingsNow();
  await raWrite("settings", { changes: { account: { values: { ...typed.personal.values, models: { ...typed.personal.values.models, chat: { provider: "local", model: "typed-by-hand" } } }, revision: typed.personal.revision } } });
  await page.evaluate(() => window.dispatchEvent(new Event("dozo-ra-settings")));
  await main.getByRole("button", { name: "Model: typed-by-hand", exact: true }).click();
  const custom = group("Local").getByRole("option", { name: /typed-by-hand/ });
  assert.equal(await custom.getAttribute("aria-selected"), "true");
  await custom.getByText("custom", { exact: true }).waitFor();
  assert.equal(await group("Local").getByRole("option").count(), 4);
  const localDraft = main.getByLabel("Message");
  let releaseCheck;
  const heldCheck = new Promise(resolve => { releaseCheck = resolve; });
  await page.route("**/api/ra/sources?kind=local", async route => {
    await heldCheck;
    await route.fulfill({status:503, json:{error:"Status unavailable."}});
  }, {times:1});
  await menu.getByRole("button", {name:"Check again"}).click();
  try {
    await menu.getByText("Checking the Simulation Computer…").waitFor();
    await localDraft.fill("Wait for a fresh answer");
    await localDraft.press("Enter");
    assert.equal(await localDraft.inputValue(), "Wait for a fresh answer");
    assert.ok(await custom.isDisabled());
  } finally { releaseCheck(); }
  await menu.getByText("Status refresh failed.").waitFor();
  await custom.waitFor();
  assert.ok(await custom.isDisabled());
  assert.ok(await group("API providers").getByRole("option", {name:/Claude Haiku/}).isEnabled());
  await localDraft.fill("");
  await page.route("**/api/ra/sources?kind=local", route => route.fulfill({status:403, json:{error:"Access denied."}}), {times:1});
  await menu.getByRole("button", {name:"Check again"}).click();
  await group("Local").getByText("Status unavailable").waitFor();
  assert.equal(await custom.count(), 0, "a denied source read clears retained server details");
  await localDraft.fill("Keep this while offline");
  await localDraft.press("Enter");
  assert.equal(await localDraft.inputValue(), "Keep this while offline");
  await localDraft.fill("");
  // The gateway still approves the saved endpoint even if it cannot list the server's models.
  await page.route("**/api/ra/sources?kind=local", async route => {
    const response = await route.fetch();
    const sources = await response.json();
    await route.fulfill({json:{...sources, local:sources.local.map(server =>
      ({...server, running:false, models:[], error:"Model list unavailable"}))}});
  }, {times:1});
  await group("Local").getByRole("button", {name:"Check again"}).click();
  await main.getByText(/Local model list unavailable/).waitFor();
  await localDraft.fill("Try the saved model");
  assert.ok(await main.getByRole("button", {name:"Send", exact:true}).isEnabled());
  await localDraft.fill("");
  await menu.getByRole("button", {name:"Check again"}).click();
  await custom.waitFor();
  await group("API providers").getByRole("option", { name: /Claude Haiku 4\.5/ }).click();
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor();

  const message = main.getByLabel("Message");
  await message.fill("Compare pi0.5 on LIBERO and tell me what to run next");
  await message.press("Enter");
  await main.getByRole("heading", { name: "π0.5 on LIBERO" }).waitFor();
  await main.locator(".ra-usage").waitFor(); // shown once the turn has finished
  const turnModel = async () => (await (await ctx.request.get(origin + "/api/ra/sessions/" + new URL(page.url()).searchParams.get("c") + "?after=0&wait=0")).json())
    .events.filter(e => e.type === "turn" && e.model).at(-1).model;
  assert.deepEqual(await turnModel(), { provider: "anthropic", model: "claude-haiku-4-5" });
  assert.match(page.url(), /[?&]c=ra-[0-9a-f]{24}/, "a new conversation gets a link");
  const savedConversationUrl = page.url();
  const transcript = main.locator(".ra-transcript");
  await transcript.locator('.ra-answer .ra-reply-avatar .ra-mark.st-done[data-figure="arm"]').first().waitFor();
  await main.locator('.ra-head .ra-mark.st-done[data-figure="arm"]').waitFor();
  await transcript.getByText("Published results · libero · pi0.5").waitFor();
  const more = transcript.locator(".ra-card").first().getByRole("button", { name: /^Show all \d+ rows$/ });
  if (await more.count()) await more.click();
  assert.ok(await transcript.locator(".ra-table").first().getByText("openpi · LIBERO evaluation results").count(), "tool results carry their source");
  const chartCard = transcript.locator(".ra-card").filter({ has: page.locator(".ra-kind", { hasText: "chart.line" }) });
  const linePlot = chartCard.getByRole("img", { name: /Wilson 95%/ });
  await linePlot.locator("svg text").filter({ hasText: "episodes" }).waitFor();
  assert.ok(await linePlot.getAttribute("_echarts_instance_"));
  await chartCard.locator(".ra-legend").getByText("95% interval width, points").waitFor();
  const downloadCsv = page.waitForEvent("download");
  await chartCard.getByRole("button", { name: "CSV" }).click();
  const csvFile = await downloadCsv;
  assert.equal(readFileSync(await csvFile.path(), "utf8"), [
    'series,episodes,"95% interval width, points"', "Wilson 95%,10,38.6", "Wilson 95%,50,17.2",
    "Wilson 95%,100,12", "Wilson 95%,250,7.5", "Wilson 95%,500,5.3", "Wilson 95%,1000,3.7",
  ].join("\n"));
  assert.equal(await transcript.locator(".ra-metrics > div").count(), 2);
  assert.equal(await transcript.locator(".ra-plan li").count(), 3);
  assert.equal(await transcript.locator(".ra-md .ra-table").count(), 1, "a Markdown table renders as a table");
  assert.equal(await transcript.locator(".ra-math").first().innerText(), "± 19");
  assert.equal(await transcript.locator(".ra-code code").innerText(), 'from scipy.stats import binomtest\nbinomtest(9, 10).proportion_ci("wilson")');
  const sortBy = transcript.locator(".ra-md .ra-table th button", { hasText: "OpenPI" });
  const firstSuite = () => transcript.locator(".ra-md .ra-table tbody tr").first().locator("td").first().innerText();
  await sortBy.click();
  assert.equal(await firstSuite(), "Spatial", "numbers sort highest first");
  await sortBy.click();
  assert.equal(await firstSuite(), "Long", "a second click reverses the order");
  const css = (locator, property) => locator.evaluate((el, p) => getComputedStyle(el)[p], property);
  const token = name => page.evaluate(n => { const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = "var(" + n + ")"; const value = getComputedStyle(probe).color; probe.remove(); return value; }, name);
  const activity = transcript.locator(".ra-activity");
  assert.equal(await activity.count(), 1, "the turn's tools fold into one line");
  assert.match((await activity.locator(":scope > summary").innerText()).trim(), /^Show a result · 4 steps · \d+(\.\d)? (ms|s)$/);
  assert.equal(await activity.getAttribute("open"), null);
  assert.ok(await activity.evaluate(el => el.classList.contains("ok")));
  await activity.locator(":scope > summary").click();
  assert.equal(await activity.locator(".ra-tool").count(), 4);
  await activity.locator(".ra-tool").first().getByText("Arena results").waitFor();
  assert.ok((await activity.boundingBox()).y < (await transcript.locator(".ra-table").first().boundingBox()).y, "the line precedes its results");
  assert.match(await main.locator(".ra-usage").innerText(), /^.+ · [\d.]+k? in · [\d.]+k? out · Unpriced$/);
  const block = transcript.locator(".ra-md .ra-code");
  assert.match(await block.locator("header").innerText(), /python/);
  await block.getByRole("button", { name: "Copy", exact: true }).waitFor();
  assert.equal(await css(block.locator("pre"), "overflowX"), "auto");
  assert.equal(await css(transcript.locator(".ra-md .ra-table-scroll"), "overflowX"), "auto");
  assert.equal(await css(transcript.locator(".ra-md .ra-table td.num").first(), "textAlign"), "right");
  const panel = main.locator(".ra-panel");
  assert.equal(await panel.count(), 0, "the panel is closed by default");
  const details = main.getByRole("button", { name: "Details", exact: true });
  await details.click();
  assert.ok(await panel.locator(".ra-steps li").count() >= 5, "Details follows the task");
  await panel.locator(".ra-usage-grid").getByText("Tokens").waitFor();
  await panel.locator(".ra-results").getByRole("button", { name: /Interval width by episodes/ }).click();
  await panel.locator(".ra-chart").waitFor();
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await panel.waitFor({ state: "detached" });
  assert.ok(await details.evaluate(el => el === document.activeElement));
  const session = await main.locator(".ra-session[aria-current='page']").innerText();
  assert.doesNotMatch(session, /claude-|messages/, "rows show the title only");
  assert.match(session, /Compare pi0.5 on LIBERO/);

  await modelButton.click();
  await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor();
  await message.fill("Please refresh the arena");
  await message.press("Enter");
  const approval = transcript.locator(".ra-approval.waiting");
  await approval.waitFor();
  assert.deepEqual(await turnModel(), { provider: "anthropic", model: "claude-sonnet-4-6" }, "the choice applies to the next message");
  await main.locator(".ra-head .ra-mark.st-approval").waitFor();
  assert.match(await approval.innerText(), /Refresh arena results\?/);
  assert.equal(await firstSuite(), "Long", "new events preserve the operator's sort on a previous reply");
  await approval.getByRole("button", { name: "Deny" }).click();
  await transcript.getByText("The refresh was not started.").waitFor();
  await transcript.locator(".ra-approval.denied").waitFor();
  const refused = transcript.locator(".ra-activity.bad");
  assert.equal(await refused.count(), 1);
  assert.notEqual(await refused.getAttribute("open"), null, "a denied tool opens its line");
  assert.match(await refused.locator(":scope > summary").innerText(), /Refresh arena results · 1 step/);
  await page.waitForFunction(() => document.querySelectorAll("main .ra-usage").length === 2);   // one line per finished turn
  assert.equal(await transcript.locator(".ra-tool.muted").count(), 1, "the denied tool never ran");

  // A saved Local choice is usable during a stalled subscription check and after its timeout.
  await modelButton.click();
  await group("Local").getByRole("option", {name:/lab-local/}).first().click();
  await main.getByRole("button", {name:"Model: lab-local", exact:true}).waitFor();
  await page.route("**/api/ra/sources?kind=plans", () => {}, {times:1});
  await page.reload();
  await main.getByText("The refresh was not started.").waitFor();
  assert.equal(await main.locator(".ra-approval.denied").count(), 1, "a conversation reopens from the server");

  await main.getByRole("button", {name:"Model: lab-local", exact:true}).click();
  await group("Subscription plans").getByText("Checking the Simulation Computer…").waitFor();
  await message.fill("Local route available");
  const canUseLocal = async () => {
    assert.ok(await main.getByRole("button", {name:"Send", exact:true}).isEnabled());
    assert.equal(await transcript.locator(".ra-fork").count(), 2);
  };
  await canUseLocal();
  await group("Subscription plans").getByText("Status unavailable").waitFor();
  await canUseLocal();
  await group("Subscription plans").getByRole("button", {name:"Check again"}).click();
  await group("Subscription plans").getByText("Turned off for this workspace").first().waitFor();
  await menu.getByRole("option", {name:/Claude Sonnet 4\.6/}).click();
  await main.getByRole("button", {name:"Model: Claude Sonnet 4.6", exact:true}).waitFor();

  await message.fill("Please write my lab note");
  await message.press("Enter");
  const saveApproval = transcript.locator(".ra-approval.waiting");
  await saveApproval.waitFor();
  assert.match(await saveApproval.innerText(), /Save a script or text artifact/);
  const proposed = transcript.locator(".ra-tool", { hasText: "Save a script or text artifact" }).last();
  const working = transcript.locator(".ra-activity.run");
  assert.match(await working.locator(":scope > summary").innerText(), /Save a script or text artifact/);
  await details.click();
  assert.equal(await panel.locator(".ra-steps li.running small").innerText(), "running", "a current tool remains live while it awaits approval");
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal(await working.getAttribute("open"), null);
  await working.locator(":scope > summary").click();
  await proposed.locator("summary").click();
  assert.match(await proposed.locator("pre").innerText(), /lab-note.py/);
  await saveApproval.getByRole("button", { name: "Approve" }).click();
  await transcript.getByText("Lab note saved.").waitFor();
  assert.ok(await proposed.locator("pre").isVisible(), "tool completion keeps the expanded arguments open");
  const receipt = transcript.getByRole("link", { name: /lab-note.py/ });
  const stored = await ctx.request.get(origin + await receipt.getAttribute("href"));
  assert.equal(stored.status(), 200);
  assert.equal(await stored.text(), 'print("lab note")\n');
  await transcript.getByText("Acquisition metadata", { exact: true }).waitFor();
  await transcript.getByText(/Showing the recorded data for/).waitFor();
  await page.reload();
  await main.getByText("Lab note saved.").waitFor();
  assert.equal(await receipt.count(), 1, "the approved artifact link survives reload");

  const thoughts = await transcript.locator(":scope > .ra-thinking").count();
  await message.fill("Show the wide results");
  await message.press("Enter");
  await transcript.getByText("Intro line.").waitFor();
  assert.equal(await transcript.locator(":scope > .ra-thinking").count(), thoughts, "thinking between tools stays inside the folded line");
  assert.equal(await transcript.locator(".ra-activity").last().locator(".ra-thinking").count(), 2);
  await page.waitForFunction(() => document.querySelectorAll("main .ra-usage").length === 4);
  const md = transcript.locator(".ra-answer .ra-md").last();
  assert.deepEqual([await css(md.locator("p").first(), "fontSize"), await css(md.locator("p").first(), "lineHeight")], ["14px", "22px"]);
  assert.deepEqual(await Promise.all(["fontSize", "lineHeight", "fontWeight", "marginTop"].map(p => css(md.locator("h3"), p))), ["16px", "24px", "600", "20px"]);
  assert.deepEqual(await Promise.all(["fontSize", "lineHeight", "fontWeight"].map(p => css(md.locator("h4"), p))), ["14px", "22px", "600"]);
  assert.equal(await css(md.locator("li").nth(1), "marginTop"), "4px");
  assert.equal(await css(md.locator("blockquote"), "borderLeftWidth"), "2px");
  assert.equal(await css(md.locator("p code"), "backgroundColor"), await token("--surface-raised"));
  assert.equal(await css(md.locator("a"), "color"), await token("--accent"));
  assert.equal(await css(md.locator("a"), "textDecorationLine"), "none");
  await md.locator("a").hover();
  assert.equal(await css(md.locator("a"), "textDecorationLine"), "underline");
  assert.equal(await transcript.locator(".ra-activity").last().locator(".ra-tool").count(), 5);
  const cards = transcript.locator(".ra-result");
  const facts = await cards.evaluateAll(nodes => nodes.map(n => ({ kind: n.querySelector(":scope > header .ra-kind")?.textContent,
    icon: !!n.querySelector(":scope > header svg"), title: n.querySelector(":scope > header b")?.textContent,
    expand: [...n.querySelectorAll(":scope > header button")].some(b => b.textContent === "Expand") })));
  assert.ok(facts.every(f => f.kind && f.icon && f.title), "one header for every result");
  for (const f of facts) assert.equal(f.expand, ["table", "chart.line", "chart.bar", "json", "diff", "code"].includes(f.kind), f.kind);
  for (const kind of ["table", "chart.line", "chart.bar", "metrics", "json", "code", "diff", "plan", "ref"]) assert.ok(facts.some(f => f.kind === kind), kind);
  const twelve = cards.filter({ hasText: "Twelve runs" });
  assert.equal(await twelve.locator("tbody tr").count(), 10);
  await twelve.getByRole("button", { name: "Show all 12 rows", exact: true }).click();
  assert.deepEqual([await twelve.locator("tbody tr").count(), await twelve.getByRole("button", { name: /Show all/ }).count()], [12, 0]);
  const chart = cards.filter({ hasText: "Interval width by episodes" });
  assert.ok(Math.abs((await chart.locator(".ra-chart").boundingBox()).height - 240) <= 1);
  const expand = chart.getByRole("button", { name: "Expand", exact: true });
  const address = page.url();
  await expand.click();
  await panel.getByRole("heading", { name: "Interval width by episodes · 90% success" }).waitFor();
  await panel.getByRole("button", { name: "CSV", exact: true }).waitFor();
  const bigChart = await panel.locator(".ra-chart").boundingBox(), side = await panel.boundingBox(), shell = await main.locator(".ra-page").boundingBox();
  assert.ok(bigChart.height > 240 && bigChart.height <= 0.7 * 960 + 1);
  assert.ok(Math.abs(side.width - Math.max(420, 0.44 * shell.width)) <= 2);
  assert.equal(page.url(), address, "the panel is not in the URL");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  assert.ok(await expand.evaluate(el => el === document.activeElement), "focus returns to Expand");
  await cards.filter({ hasText: "Twelve runs" }).getByRole("button", { name: "Expand", exact: true }).click();
  assert.equal(await panel.locator("tbody tr").count(), 12, "the panel shows every row");
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  // New events keep the expanded result; another conversation never shows it.
  await expand.click();
  await message.fill("hello");
  await message.press("Enter");
  await transcript.getByText("Hello. Ask me about benchmarks, runs or models.").waitFor();
  await panel.getByRole("heading", { name: /Interval width by episodes/ }).waitFor();
  await main.locator(".ra-rail").getByRole("button", { name: "New conversation" }).click();
  await main.getByRole("heading", { name: "What should we look into?" }).waitFor();
  assert.equal(await panel.count(), 0, "a new conversation closes the panel");
  await message.fill("hello");
  await message.press("Enter");
  await transcript.getByText("Hello. Ask me about benchmarks, runs or models.").waitFor();
  await main.getByRole("button", { name: "Details", exact: true }).click();
  await panel.waitFor();
  await main.locator(".ra-session", { hasText: "Compare pi0.5 on LIBERO" }).click();
  await transcript.getByText("Lab note saved.").waitFor();
  assert.equal(await panel.count(), 0, "the panel never carries over to another conversation");
  await main.locator(".ra-session", { hasText: "hello" }).first().click();
  await transcript.getByText("Hello. Ask me about benchmarks, runs or models.").waitFor();
  assert.equal(await panel.count(), 0, "and it is closed on the way back");
  await main.locator(".ra-session", { hasText: "Compare pi0.5 on LIBERO" }).click();
  await transcript.getByText("Lab note saved.").waitFor();
  // A turn cut short by a restart: its last tool never finished and no turn event closed it.
  await page.route("**/api/ra/sessions/ra-*", async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch(), data = await response.json();
    if (!("state" in data)) return route.fulfill({ response });
    data.state = "interrupted";
    if (Array.isArray(data.events)) {
      const at = data.events.findLastIndex(e => e.type === "tool");
      if (at >= 0) {
        data.events = data.events.slice(0, at + 1);
        data.events[at] = { ...data.events[at], state: "running", ms: undefined, summary: undefined };
        // Each tool request can have usage of its own. Control the whole interrupted turn's total.
        const start = data.events.findLastIndex(e => e.type === "user");
        const replies = data.events.slice(start + 1).filter(e => e.type === "assistant");
        for (const reply of replies) delete reply.usage;
        replies[0].usage = {input:750, output:26, usd:null};
        replies.at(-1).usage = {input:3, output:1, usd:null};
      }
    }
    await route.fulfill({ response, json: data });
  });
  await page.reload();
  const cut = transcript.locator(".ra-activity").last();
  await cut.waitFor();
  await transcript.locator(".ra-usage").filter({hasText:/753 in · 27 out/}).waitFor();
  assert.match(await cut.locator(":scope > summary").innerText(), /interrupted/, "a tool left running by a dead turn does not spin");
  assert.equal(await transcript.locator(".ra-activity.run").count(), 0);
  await details.click();
  assert.equal(await panel.locator(".ra-steps li.interrupted small").innerText(), "interrupted", "Details agrees with the interrupted tool in the transcript");
  assert.equal(await panel.locator(".ra-steps li.running").count(), 0);
  await page.keyboard.press("Escape");
  await page.unroute("**/api/ra/sessions/ra-*");
  await page.reload();
  await transcript.getByText("Lab note saved.").waitFor();
  for (const file of ["assistant.css", "render.tsx"])
    assert.equal(readFileSync(new URL("../src/assistant/" + file, import.meta.url), "utf8").match(/#[0-9a-fA-F]{3,8}\b/g), null, file + " has no hex colours");
  const plot = transcript.locator(".ra-chart svg").first();
  await plot.waitFor();
  for (const name of ["--series-1", "--chart-grid"]) {
    const expected = await token(name);
    assert.ok(await plot.locator("path").evaluateAll((paths, target) => paths.some(p => getComputedStyle(p).stroke === target), expected),
      "The ECharts series and grid use the workbench tokens");
  }

  await page.goto(origin + "/workbench/#arena");
  await main.getByRole("table", { name: "Benchmark matrix" }).waitFor();
  // On another page the sidebar still lists the assistant.
  await page.getByRole("navigation", {name:"Workspace",exact:true}).locator('a.nav-link[title="Research assistant"]').waitFor();
  await launcher.locator('.ra-mark.st-ready[data-figure="arm"]').waitFor();
  windowSeen.length = 0;
  page.on("request", trackWindow);
  await launcher.click();
  await win.getByText("Reading this page").waitFor();
  await win.locator('.ra-window-head .ra-mark.st-reading[data-figure="arm"]').waitFor();
  const regular = await win.boundingBox();
  const minimize = win.getByRole("button", { name: "Minimize", exact: true });
  const maximize = win.getByRole("button", { name: "Maximize", exact: true });
  assert.ok((await minimize.boundingBox()).x < (await maximize.boundingBox()).x);
  assert.equal(await minimize.locator("path").getAttribute("d"), "M5 12h14");
  const draft = "Keep this unsent question";
  await win.getByLabel("Message").fill(draft);
  await maximize.click();
  const large = await win.boundingBox();
  assert.ok(large.width > regular.width && large.height > regular.height);
  assert.ok(page.url().endsWith("#arena"));
  await minimize.click();
  await launcher.waitFor();
  assert.equal(await win.count(), 0);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+j" : "Control+j");
  assert.equal(await win.getByLabel("Message").inputValue(), draft);
  assert.equal((await win.boundingBox()).width, large.width);
  await win.getByRole("button", { name: "Restore window" }).click();
  assert.equal((await win.boundingBox()).width, regular.width);
  await win.getByRole("button", { name: /^Model: / }).waitFor();
  assert.ok(windowSeen.includes("/api/ra/settings") && !windowSeen.includes("/api/ra/sources"), "the window verifies the provider before opening the menu");
  assert.equal(await win.locator(".ra-window-head small").innerText(), "Model arena", "the header no longer names the model");
  const winModel = win.locator(".ra-composer .ra-model");
  assert.match(await winModel.getAttribute("aria-label"), /^Model: /);
  const chatBefore = (await settingsNow()).personal.values.models.chat;
  await winModel.click();
  const windowMenu = win.getByRole("dialog", { name: "Choose a model" });
  await windowMenu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).waitFor();
  assert.ok(windowSeen.includes("/api/ra/settings") && windowSeen.includes("/api/ra/sources"));
  const inside = await windowMenu.boundingBox(), frame = await win.boundingBox();
  assert.ok(inside.y >= frame.y && inside.x >= frame.x && inside.x + inside.width <= frame.x + frame.width);
  await page.keyboard.press("Escape");
  await windowMenu.waitFor({ state: "hidden" });
  assert.ok(await win.isVisible(), "Escape closes the menu, not the window");
  assert.ok(await winModel.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await windowMenu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await win.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor();
  const places = (await settingsNow()).personal.values.models;
  assert.deepEqual([places.window, places.chat], [{ provider: "anthropic", model: "claude-sonnet-4-6" }, chatBefore]);
  const readSwitch = win.getByRole("switch", { name: "Read this page" });
  async function checkKnob(button) {
    const checked = await button.getAttribute("aria-checked") === "true";
    const track = await button.boundingBox(), knob = await button.locator("i, span").first().boundingBox();
    const gap = checked ? track.x + track.width - knob.x - knob.width : knob.x - track.x;
    assert.ok(gap >= 0 && gap <= 3, "switch knob reaches the " + (checked ? "right" : "left") + " edge: " + gap);
  }
  await checkKnob(readSwitch);
  await readSwitch.click();
  await win.getByText("Page reading is off", { exact: true }).waitFor();
  await readSwitch.locator("i").evaluate(e => Promise.all(e.getAnimations().map(a => a.finished)));
  await checkKnob(readSwitch);
  await readSwitch.click();
  await win.getByRole("button", { name: "What is sent" }).click();
  assert.match(await win.locator(".ra-sent").innerText(), /Benchmark matrix · \d+ rows/);
  await win.getByLabel("Message").fill("What does this page show?");
  await win.getByLabel("Message").press("Enter");
  await win.getByText(/model arena overview/).waitFor();
  await win.locator('.ra-answer .ra-mark.st-done[data-figure="arm"]').waitFor();
  assert.equal(await win.locator(".ra-usage").count(), 0, "the window shows no usage line");
  await readSwitch.click();
  await win.getByLabel("Message").fill("Show the wide results");
  await win.getByRole("button", { name: "Send", exact: true }).click();   // present once the previous turn has finished
  await win.getByText("Intro line.").waitFor();
  assert.ok(await win.locator(".ra-result").count() >= 5);
  assert.equal(await win.getByRole("button", { name: "Expand", exact: true }).count(), 0, "the window has no Expand");
  await readSwitch.click();
  assert.match(await win.locator(".ra-context-chip").innerText(), /Model arena/, "the message records what was read");
  await minimize.click();
  await launcher.click();
  await win.getByRole("link", { name: "Open full chat" }).click();
  await main.getByText(/model arena overview/).waitFor();
  assert.match(page.url(), /[?&]c=ra-[0-9a-f]{24}#assistant/);

  await page.goto(origin + "/workbench/?view=settings#assistant");
  await main.getByRole("heading", { name: "Providers" }).waitFor();
  const settingsSwitch = main.getByRole("switch", { name: "Show the launcher", exact: true });
  await settingsSwitch.click();
  await settingsSwitch.locator("i").evaluate(e => Promise.all(e.getAnimations().map(a => a.finished)));
  await checkKnob(settingsSwitch);
  await settingsSwitch.click();
  const armBot = main.getByRole("radio",{name:"Arm bot"});
  const antennaBot = main.getByRole("radio",{name:"Antenna bot"});
  assert.equal(await armBot.getAttribute("aria-checked"), "true");
  await antennaBot.click();
  assert.equal((await (await ctx.request.get(origin + "/api/ra/launcher")).json()).values.launcher.mark, "arm", "drafts never change the enrolled figure");
  await page.setViewportSize({width:390, height:844});
  const openDrawer = main.getByRole("button", {name:"Conversations", exact:true});
  const hideDrawer = main.getByRole("button", {name:"Hide conversations", exact:true});
  await openDrawer.press("Enter");
  await hideDrawer.waitFor();
  assert.ok(await hideDrawer.evaluate(el => el === document.activeElement));
  assert.ok(await main.locator(".ra-settings").evaluate(el => el.inert));
  page.once("dialog", dialog => dialog.dismiss());
  await main.locator(".ra-rail").getByRole("link", { name: "Back to conversations", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("view"), "settings", "a refused discard keeps the draft");
  assert.ok(await hideDrawer.isVisible());
  page.once("dialog", dialog => dialog.dismiss());
  await main.locator(".ra-rail").getByRole("button", { name: "New conversation" }).click();
  assert.equal(new URL(page.url()).searchParams.get("view"), "settings");
  await hideDrawer.click();
  assert.ok(await openDrawer.evaluate(el => el === document.activeElement));
  await openDrawer.click();
  await page.keyboard.press("Escape");
  assert.ok(await openDrawer.evaluate(el => el === document.activeElement));
  await page.setViewportSize({width:1440, height:960});
  assert.equal(await antennaBot.getAttribute("aria-checked"), "true");
  await main.getByRole("region",{name:"Unsaved settings"}).getByRole("button",{name:"Discard"}).click();
  assert.equal(await armBot.getAttribute("aria-checked"), "true");
  await antennaBot.click();
  await main.getByRole("button", {name:"Bottom left", exact:true}).click();
  await main.getByLabel("Anthropic key").fill(fixtureKey);
  await main.locator(".ras-provider", { has: page.getByLabel("Anthropic key") }).getByRole("button", { name: "Replace", exact: true }).click();
  await main.getByText("•••• " + fixtureKey.slice(-4)).waitFor();
  // Claude Sonnet 4.6 lists Low, Medium, High and Max, with High as Anthropic's default, and a 1M-token window.
  const chatEffort = main.getByLabel("Full-page conversations effort", { exact: true });
  assert.equal(await chatEffort.getAttribute("value"), "");
  await main.getByText("Context window 1,000,000 tokens").first().waitFor();
  await chatEffort.click();
  assert.equal(await page.getByRole("option", { name: "Extra high" }).count(), 0, "Sonnet 4.6 has no Extra high level");
  await page.getByRole("option", { name: "Default · High" }).waitFor();
  await page.getByRole("option", { name: "Max", exact: true }).click();
  await page.getByRole("region", { name: "Unsaved settings" }).getByRole("button", { name: "Save" }).click();
  await main.getByText("Settings saved.").waitFor();
  const saved = await (await page.request.get(origin + "/api/ra/settings")).json();
  assert.equal(saved.personal.values.models.chat.effort, "max");
  assert.equal("thinking" in saved.personal.values, false);
  const sources = await (await page.request.get(origin + "/api/ra/sources")).json();
  assert.equal(sources.plans["claude-code"].allowed, false, "plans are closed until an administrator opens them");
  assert.equal(sources.local.length, saved.local_endpoints.length);
  // A denial clears previously verified server status. A fresh authorized read can restore it.
  const servers = main.getByRole("list", { name: "Approved local servers" });
  const checkServers = servers.getByRole("button", { name: "Check again", exact: true });
  await servers.getByText(/· 1 model/).first().waitFor();
  await page.route("**/api/ra/sources?kind=local", route => route.fulfill({ status: 403, json: { error: "Access denied" } }));
  await checkServers.click();
  await servers.getByText("Unavailable", { exact: true }).first().waitFor();
  assert.equal(await servers.getByText(/· 1 model/).count(), 0);
  await page.unroute("**/api/ra/sources?kind=local");
  await checkServers.click();
  await servers.getByText(/· 1 model/).first().waitFor();
  // Every provider card shows its brand mark, not a letter. Local is many servers, so it keeps a neutral icon.
  const marks = await main.locator(".ras-provider header .ras-logo").evaluateAll(nodes =>
    nodes.map(n => [n.classList[1], n.textContent.trim(), n.querySelector("svg")?.getAttribute("fill") ?? null]));
  assert.deepEqual(marks.map(([p, text]) => [p, text]), ["anthropic", "openai", "google", "openrouter", "flock", "local", "claude-code", "codex"].map(p => [p, ""]));
  assert.ok(marks.filter(([p]) => !["google", "local"].includes(p)).every(([, , fill]) => fill === "currentColor"), "monochrome marks follow the theme");
  assert.equal(await main.locator(".ras-logo.google svg radialGradient stop").count(), 3, "Gemini keeps its official gradient");
  assert.equal(await main.locator(".ras-logo.local svg").count(), 1);
  const plans = main.getByRole("region", { name: "Subscription plans" });
  const claudeCard = plans.locator(".ras-provider", { has: page.getByRole("switch", { name: "Use Claude Code" }) });
  await claudeCard.getByText("Claude Code isn't open to your account. Choose the accounts that may use it.").waitFor();
  assert.ok(await plans.getByRole("switch", { name: "Use Claude Code" }).isDisabled(), "a plan turns on only when verified");
  // A site administrator opens the plan to accounts from the card; the grant is kept on the Simulation Computer.
  const claudeAccounts = claudeCard.getByRole("group", { name: "Accounts that may use Claude Code" });
  await claudeAccounts.getByRole("checkbox", { name: "admin", exact: true }).click();
  await main.getByText("Plan access saved.").waitFor();
  await claudeCard.getByText("Claude Code isn't installed on the Simulation Computer.").waitFor();
  assert.equal(await claudeAccounts.getByRole("checkbox", { name: "admin", exact: true }).isChecked(), true);
  await claudeAccounts.getByRole("checkbox", { name: "reader", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[role="group"][aria-label="Accounts that may use Claude Code"] input[aria-label="reader"]')?.checked
    && !document.querySelector('[role="group"][aria-label="Accounts that may use Claude Code"] input:disabled'));
  const granted = await (await ctx.request.get(origin + "/api/ra/settings")).json();
  assert.deepEqual(granted.plan_access.accounts, { "claude-code": ["admin", "reader"], codex: [] });
  assert.equal(granted.plans["claude-code"].allowed, true);
  // A directory update removed one grantee but only disabled another. Save exactly the surviving grants.
  const directory = await (await ctx.request.get(origin + "/api/admin/directory")).json();
  directory.accounts = directory.accounts.filter(a => a.user !== "reader").map(a => ({...a, enabled:false}));
  directory.accounts.push({user:"new-member", enabled:true, admin:false});
  await page.route("**/api/admin/directory", route => route.fulfill({json:directory}), {times:1});
  await page.evaluate(() => window.dispatchEvent(new Event("dozo:directory-changed")));
  const planWrite = page.waitForRequest("**/api/ra/plan-access");
  await page.route("**/api/ra/plan-access", route => route.fulfill({json:granted}), {times:1});
  await claudeAccounts.getByRole("checkbox", {name:"new-member"}).click();
  assert.deepEqual((await planWrite).postDataJSON().accounts, ["admin", "new-member"]);
  // A same-workspace demotion must immediately hide all grants, even if settings cannot be read.
  await page.route("**/api/ra/settings", route => route.fulfill({status:503, json:{error:"Role refresh failed."}}), {times:1});
  await page.evaluate(() => window.dispatchEvent(new Event("dozo:session-changed")));
  await main.getByText("Role refresh failed.").waitFor();
  assert.equal(await claudeAccounts.count(), 0);
  await page.route("**/api/ra/settings", route => route.fulfill({json:{...granted, editor:false, plan_access:null}}), {times:1});
  await main.getByRole("button", {name:"Retry", exact:true}).click();
  await main.getByText("Workspace settings are read-only for viewers.").waitFor();
  assert.equal(await plans.getByRole("checkbox").count(), 0);
  await page.evaluate(() => window.dispatchEvent(new Event("dozo:session-changed")));
  await claudeAccounts.getByRole("checkbox", {name:"reader"}).waitFor();
  assert.equal(saved.personal.values.launcher.side, "left");
  assert.equal(saved.personal.values.launcher.mark, "antenna");
  await main.locator('.ra-head .ra-mark[data-figure="antenna"]').waitFor();
  const positioned = await ctx.newPage();
  try {
    await positioned.goto(origin + "/workbench/#arena");
    const button = positioned.getByRole("button", {name:/^Research assistant/});
    await button.locator('.ra-mark[data-figure="antenna"]').waitFor();
    assert.equal(await positioned.getByRole("navigation",{name:"Workspace",exact:true}).locator('a.nav-link[title="Research assistant"] svg path').getAttribute("d"), compactPath);
    await positioned.reload();
    await button.locator('.ra-mark[data-figure="antenna"]').waitFor();
    const fab = await button.boundingBox();
    assert.ok(fab.x > 1250, "a saved left-side preference keeps the launcher at the bottom right");
    await button.click();
    await positioned.getByRole("dialog",{name:"Research assistant"}).locator('.ra-window-head .ra-mark[data-figure="antenna"]').waitFor();
    assert.ok((await positioned.getByRole("dialog", {name:"Research assistant"}).boundingBox()).x < 48,
      "the open window honors the saved left-side preference");
    await positioned.goto(savedConversationUrl);
    await positioned.locator('.ra-answer .ra-mark.st-done[data-figure="antenna"]').first().waitFor();
    const conversation = new URL(savedConversationUrl).searchParams.get("c");
    const snapshot = await (await ctx.request.get(origin + "/api/ra/sessions/" + conversation + "?after=0&wait=0")).json();
    // Replay edge cases locally without adding synthetic records to the saved conversation.
    const chartEvents = [
      { kind: "chart.line", title: "Single point", data: { series: [{ name: "Origin", points: [[0, 0]] }] } },
      { kind: "chart.bar", title: "Signed changes", data: { unit: "ms", bars: [
        { label: "Trial", value: -3 }, { label: "<b>Zero</b>", value: 0 }, { label: "Trial", value: 6 },
      ] } },
      { kind: "chart.line", data: { series: [] } },
      { kind: "chart.bar", data: { bars: [] } },
    ].map((part, i) => ({ type: "part", seq: snapshot.cursor + i + 1, ...part }));
    const events = [...snapshot.events, ...chartEvents];
    // Hold the first streaming frame so a fast scripted model cannot finish before the UI is inspected.
    await positioned.route("**/api/ra/sessions/" + conversation + "?**", async route => {
      if (new URL(route.request().url()).searchParams.get("after") !== "0") return route.abort();
      return route.fulfill({json:{...snapshot, events, cursor:chartEvents.at(-1).seq, state:"running", revision:1, partial:{text:"A partial reply",thinking:""}}});
    });
    await positioned.reload();
    await positioned.locator('.ra-answer.live .ra-mark.st-thinking[data-figure="antenna"]').waitFor();
    await positioned.locator(".ra-answer.live").getByText("A partial reply").waitFor();
    const single = positioned.getByRole("img", { name: /Single point.*Origin/ });
    const signed = positioned.getByRole("img", { name: /Signed changes.*Trial: -3 ms.*Trial: 6 ms/ });
    await single.locator("svg path[fill]:not([fill=none]):not(defs *)").waitFor();
    await signed.locator("svg text").filter({ hasText: "<b>Zero</b>" }).waitFor();
    for (const value of ["-3 ms", "0 ms", "6 ms"]) await signed.getByText(value, { exact: true }).waitFor();
    const bars = await signed.locator("svg path[fill]:not([fill=none])").evaluateAll(paths =>
      paths.filter(p => !p.closest("defs")).map(p => p.getBoundingClientRect()).filter(r => r.width > 0).map(r => [r.left, r.right]));
    assert.equal(bars.length, 2, "zero has a label and no fabricated bar");
    assert.ok(Math.abs(bars[0][1] - bars[1][0]) < 1, "negative and positive bars meet at zero");
    await positioned.getByText("No data points.", { exact: true }).waitFor();
    await positioned.getByText("No bars.", { exact: true }).waitFor();
    await positioned.setViewportSize({ width: 390, height: 844 });
    // The saved answer contains both a curve and a bar chart. Replay adds one more of each.
    await positioned.waitForFunction(() => {
      const plots = [...document.querySelectorAll(".ra-chart svg, .ra-bars svg")];
      return document.querySelectorAll(".ra-chart svg").length === 2 &&
        document.querySelectorAll(".ra-bars svg").length === 2 && plots.every(svg => {
        const rect = svg.getBoundingClientRect();
        return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth + 1;
      });
    });
    assert.ok(await positioned.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  } finally { await positioned.close(); }
  assert.ok(!JSON.stringify(saved).includes(fixtureKey), "keys are never returned");

  const flock = main.locator(".ras-provider", { has: page.getByRole("switch", { name: "Use FLock" }) });
  await flock.getByText("https://api.flock.io/v1", { exact: true }).waitFor();
  const useFlock = flock.getByRole("switch", { name: "Use FLock" });
  assert.equal(await useFlock.getAttribute("aria-checked"), "false");
  assert.ok(await useFlock.isDisabled(), "a provider turns on only after its key lists models");
  await flock.getByText("Save a key that lists models to turn this on.").waitFor();
  await flock.getByLabel("FLock key").fill("flock-fixture-key-ab12");
  await flock.getByRole("button", { name: "Save key" }).click();
  await flock.getByText("•••• ab12").waitFor();
  await page.waitForFunction(() => !document.querySelector('[role="switch"][aria-label="Use FLock"]')?.disabled);
  await useFlock.click();
  assert.equal(await useFlock.getAttribute("aria-checked"), "true");
  const chatProvider = main.getByLabel("Full-page conversations provider");
  const windowProvider = main.getByLabel("The window on a page provider");
  const windowModel = main.getByLabel("The window on a page model", { exact: true });
  await flock.getByRole("checkbox", { name: "lab-flash" }).check();
  await flock.getByRole("checkbox", { name: "lab-pro" }).check();
  await choose(windowProvider, { label: "FLock" });
  await windowModel.click();
  assert.equal(await page.getByRole("option", { name: "lab-other" }).count(), 0);
  await page.getByRole("option", { name: "lab-pro", exact: true }).click();
  const saveSettings = page.getByRole("region", { name: "Unsaved settings" }).getByRole("button", { name: "Save" });
  await saveSettings.click();
  await main.getByText("Settings saved.").waitFor();
  await page.reload();
  await windowProvider.getByText("FLock", { exact: true }).waitFor();
  assert.equal(await windowModel.getAttribute("value"), "lab-pro");
  assert.equal(await chatProvider.getAttribute("value"), saved.personal.values.models.chat.provider);
  assert.equal(await main.getByLabel("Full-page conversations model", { exact: true }).getAttribute("value"), saved.personal.values.models.chat.model);
  await choose(chatProvider, { label: "FLock" });
  await saveSettings.click();
  await main.getByText("Settings saved.").waitFor();
  const configured = await (await page.request.get(origin + "/api/ra/settings")).json();
  assert.deepEqual(configured.personal.values.models.chat, { provider: "flock", model: "lab-flash" });
  assert.deepEqual(configured.personal.values.models.window, { provider: "flock", model: "lab-pro" });
  assert.equal(configured.workspace.values.providers.flock.enabled, true);
  assert.ok(!JSON.stringify(configured).includes("flock-fixture-key"), "FLock credentials are write-only");

  assert.deepEqual(configured.workspace.values.enabled_models.flock, ["lab-flash", "lab-pro"]);
  const local = main.getByRole("switch", { name: "Use Local" });
  assert.equal(await local.getAttribute("aria-checked"), "true");
  await choose(windowProvider, { label: "Local · OpenAI-compatible" });
  await main.getByRole("textbox", { name: "The window on a page local model ID" }).fill("lab-local");
  await saveSettings.click();
  await main.getByText("Settings saved.").waitFor();
  await page.reload();
  // The verified server lists its models, so the saved model is chosen from that list.
  await main.getByRole("combobox", { name: "The window on a page local model" }).getByText("lab-local", { exact: true }).waitFor();
  assert.equal(await main.getByRole("textbox", { name: "The window on a page local model ID" }).count(), 0);

  const reader = await browser.newContext();
  const login = await reader.request.post(origin + "/api/auth/login", { headers: { Origin: origin },
    data: { user: "reader", password: process.env.DOZO_TEST_ACCOUNT_PASSWORD } });
  assert.equal(login.status(), 200);
  const viewer = await reader.newPage();
  await viewer.goto(origin + "/workbench/?view=settings#assistant");
  await viewer.locator("main").getByText("Workspace settings are read-only for viewers.").waitFor();
  assert.equal(await viewer.locator("main").getByLabel("Anthropic key").count(), 0);
  assert.equal(await viewer.locator("main").getByLabel("FLock key").count(), 0);
  assert.equal(await viewer.locator("main").getByLabel("Workspace instructions").isDisabled(), true);
  assert.equal(await viewer.locator("main").getByRole("radio",{name:"Arm bot"}).getAttribute("aria-checked"), "true", "another operator retains the default figure");
  // The reader works in another workspace and is no administrator: the grant follows the account there, and the
  // choice of accounts stays with administrators.
  const theirPlans = viewer.locator("main").getByRole("region", { name: "Subscription plans" });
  await theirPlans.getByText("Claude Code isn't installed on the Simulation Computer.").waitFor();
  await theirPlans.getByText("Codex isn't open to your account. A site administrator can open it to you.").waitFor();
  assert.equal(await theirPlans.getByRole("checkbox").count(), 0);
  assert.equal((await (await reader.request.get(origin + "/api/ra/settings")).json()).plan_access, null);
  const theirs = await (await reader.request.get(origin + "/api/ra/sessions")).json();
  assert.deepEqual(theirs.sessions, [], "conversations belong to their account");
  await viewer.goto(origin + "/workbench/#assistant");
  await viewer.locator("main").getByRole("button", { name: "Choose a model", exact: true }).click();
  assert.match(await viewer.locator("main .ra-model-notice").innerText(), /Turned off for this workspace/);
  await viewer.locator("main .ra-model-menu .ra-model-off").first().waitFor();
  assert.equal(await viewer.locator("main").getByRole("link", { name: "Set up" }).count(), 0, "a viewer sees the reason only");
  await reader.close();

  await page.evaluate(() => localStorage.removeItem("dozo.ra.rail"));
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(savedConversationUrl);
  const strip = main.locator(".ra-rail");
  await strip.getByRole("button", { name: "Show conversations", exact: true }).waitFor();
  // A small desktop window steps the root size down once (theme.css), and every length follows it.
  const step = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize) / 16);
  assert.equal(Math.round((await strip.boundingBox()).width), Math.round(48 * step), "the rail starts collapsed at 1179 px and narrower");
  await strip.getByRole("button", { name: "New conversation" }).waitFor();
  await strip.getByRole("link", { name: "Assistant settings" }).waitFor();
  await main.getByRole("button", { name: "Details", exact: true }).click();
  const cover = await main.locator(".ra-panel").boundingBox(), column = await main.locator(".ra-main").boundingBox();
  assert.ok(Math.abs(cover.x - column.x) <= 1 && Math.abs(cover.width - column.width) <= 1, "the panel covers the main column");
  assert.ok(await main.locator(".ra-panel").evaluate(el => el.contains(document.activeElement)), "focus moves into the panel");
  assert.notEqual(await main.locator(".ra-main").getAttribute("inert"), null, "the covered conversation cannot be reached");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  assert.ok(await details.evaluate(el => el === document.activeElement), "Escape returns focus to Details after the conversation becomes interactive");
  await strip.getByRole("button", { name: "Show conversations", exact: true }).press("Enter");
  assert.ok(await strip.getByRole("button", { name: "Hide conversations", exact: true }).evaluate(el => el === document.activeElement));
  assert.equal(Math.round((await strip.boundingBox()).width), Math.round(248 * step));
  await page.reload();
  await strip.getByRole("button", { name: "Hide conversations", exact: true }).press("Enter");     // the choice was kept; now collapse again
  assert.ok(await strip.getByRole("button", { name: "Show conversations", exact: true }).evaluate(el => el === document.activeElement));
  assert.equal(await page.evaluate(() => localStorage.getItem("dozo.ra.rail")), '"collapsed"');
  await page.evaluate(() => localStorage.removeItem("dozo.ra.rail"));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/workbench/#assistant");
  await main.getByLabel("Message").waitFor();
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  assert.ok(await fits(), "no sideways scrolling on a phone");
  await main.getByLabel("Message").click({ trial: true });                                  // not under the app's bars
  assert.ok(!(await strip.isVisible()));
  const openList = main.getByRole("button", { name: "Conversations", exact: true });
  await openList.click();
  await main.getByRole("heading", { name: "Research assistant" }).waitFor();
  const sheet = await strip.boundingBox();
  assert.ok(sheet.x === 0 && sheet.y === 0 && sheet.height >= 843, "a full-height drawer");
  await page.keyboard.press("Escape");
  await strip.waitFor({ state: "hidden" });
  assert.ok(await openList.evaluate(el => el === document.activeElement));
  await openList.click();
  await strip.getByRole("button", { name: "Hide conversations", exact: true }).click();
  await strip.waitFor({ state: "hidden" });
  await openList.click();
  await strip.locator(".ra-session", { hasText: "Compare pi0.5 on LIBERO" }).click();
  await strip.waitFor({ state: "hidden" });
  await main.locator(".ra-transcript").getByText("Lab note saved.").waitFor();
  assert.ok(await fits(), "wide results stay inside the phone");
  await expand.click();
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await panel.waitFor({ state: "detached" });
  assert.ok(await expand.evaluate(el => el === document.activeElement), "closing a full-screen result returns focus to Expand");
  await main.locator(".ra-composer .ra-model").click();
  const phoneMenu = await main.getByRole("dialog", { name: "Choose a model" }).boundingBox();
  assert.ok(phoneMenu.x >= 0 && phoneMenu.x + phoneMenu.width <= 390 && phoneMenu.y >= 0);
  await page.keyboard.press("Escape");
  await page.goto(origin + "/workbench/#arena");
  assert.ok(await launcher.evaluate(el => !!el.closest(".phone-bar")), "The assistant stays clear of phone content");
  await launcher.click();
  const phoneWindow = await win.boundingBox();
  const phoneMax = win.getByRole("button", {name: "Maximize", exact: true});
  await phoneMax.click();
  const phoneLarge = await win.boundingBox();
  assert.ok(phoneLarge.width > phoneWindow.width && phoneLarge.height > phoneWindow.height);
  assert.ok(phoneLarge.x >= 0 && phoneLarge.x + phoneLarge.width <= 390 && phoneLarge.y + phoneLarge.height <= 844);
  await win.getByRole("button", {name:"Restore window"}).click();
  await page.keyboard.press("Escape");
  await launcher.waitFor();
  assert.deepEqual(errors, []);
  console.log("Signed-in research assistant passed a scripted task with tools, tables, charts, metrics, plans, Markdown and code, a denied approval, reopening from the server, the window reading the current page, selected ready, streaming and completed reply figures, persisted personal appearance, saved settings with write-only keys, provider marks, plans opened by an administrator, independent FLock model choices, a read-only viewer, private conversations, the chat-first page, the model menu with its reasons and slow or failing sources, a revision conflict, local endpoints, folded tool activity, result cards, the side panel, chart colours and the narrow layouts.");
} finally {
  await browser.close();
}
