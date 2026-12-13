// Drive the research assistant through the signed-in UI with a scripted model: a full-page task with tools
// and typed results, an approval that is denied, the window reading the current page, settings that
// persist, and a viewer who cannot change workspace settings.
import assert from "node:assert/strict";
import { decideDraft } from "./draft-decisions.mjs";
import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import { chromium } from "playwright-core";
import { choose, choices } from "./controls.mjs";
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
  const contextButton = main.locator(".ra-composer .ra-context-trigger");
  const contextPanel = main.getByRole("region", { name: "Context usage", exact: true });
  async function checkComposer(root) {
    const row = root.locator(".ra-message-field > textarea + .ra-composer-actions");
    await row.locator(".ra-context-trigger svg").first().waitFor();
    assert.ok(await row.evaluate(el => {
      const field = el.parentElement.getBoundingClientRect(), draft = el.previousElementSibling.getBoundingClientRect();
      const controls = [...el.querySelectorAll(".ra-context-trigger, .ra-model, .ra-send")];
      if (controls.length !== 3 || ![".ra-context-trigger", ".ra-model", ".ra-send"].every((name, i) => controls[i].matches(name))) return false;
      const boxes = controls.map(button => button.getBoundingClientRect());
      const [context, model, send] = boxes;
      const center = box => box.top + box.height / 2;
      return getComputedStyle(el).display === "flex" && draft.bottom <= el.getBoundingClientRect().top + 1 &&
        field.left <= context.left && context.right <= model.left && model.right <= send.left && send.right <= field.right &&
        boxes.every(box => box.width > 0 && box.bottom <= field.bottom && Math.abs(center(box) - center(send)) <= 1);
    }), "Context, model and send share one row below the draft inside the message field");
  }
  async function checkSonnet(effort) {
    const labels = modelButton.locator(".ra-current-provider:visible, .ra-current-model:visible, .ra-current-effort:visible");
    assert.deepEqual(await labels.allInnerTexts(), ["Anthropic", "Claude Sonnet 4.6", effort]);
  }
  async function checkPopover(panel) {
    const result = await panel.evaluate(async node => {
      // Give the popover time to reposition after a resize or a late catalog response.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const field = node.closest(".ra-message-field");
      if (!node.matches(".ra-model-menu, .ra-context-panel")) return false;
      const selector = node.matches(".ra-model-menu") ? ".ra-model" : ".ra-context-trigger";
      const trigger = field?.querySelector(selector + '[aria-expanded="true"]');
      if (!trigger || trigger.getAttribute("aria-controls") !== node.id) return false;
      const box = node.getBoundingClientRect(), button = trigger.getBoundingClientRect();
      const above = box.bottom <= button.top + 1;
      const below = box.top >= button.bottom - 1 && field.getBoundingClientRect().top < innerHeight - button.bottom;
      const ok = node.matches('section[popover="manual"]:popover-open') && getComputedStyle(node).position === "fixed" &&
        !node.closest(":modal") && !node.querySelector('[role="dialog"],[role="combobox"]') &&
        box.left >= 0 && box.right <= innerWidth + 1 && box.top >= 0 && box.bottom <= innerHeight + 1 &&
        box.left < button.right && box.right > button.left && (above || below);
      return ok || JSON.stringify({ box, button, innerWidth, innerHeight, above, below, field: field.getBoundingClientRect(),
        style: [node.style.top, node.style.maxHeight], doc: document.scrollingElement.scrollTop, vv: visualViewport && [visualViewport.offsetTop, visualViewport.height] });
    });
    assert.ok(result === true, "A nonmodal popover stays anchored to its own button and fits the viewport: " + result);
  }
  const menu = main.getByRole("region", { name: "Choose a model" });
  // A chosen model shows at once. Wait for its save before reading settings or choosing again.
  const idle = (pg = page, scope = "") => pg.waitForFunction(scope =>
    ![...document.querySelectorAll(scope + " .ra-model")].some(button => button.hasAttribute("aria-busy")), scope);
  // Groups of the model list (a folded <details> is a group too).
  const listGroups = menu.getByRole("listbox", { name: "Models" }).getByRole("group");
  const provider = title => menu.getByRole("listbox", { name: "Models" }).getByRole("group", { name: title, exact: true });
  const off = menu.getByRole("list", { name: "Not available" });
  const localProvider = provider("Local · OpenAI-compatible");
  const settingsNow = async () => (await ctx.request.get(origin + "/api/ra/settings")).json();
  const sourcesSeen = [];
  page.on("request", r => { if (new URL(r.url()).pathname === "/api/ra/sources") sourcesSeen.push(r.url()); });
  assert.equal(await main.getByLabel("Message").getAttribute("placeholder"), "Ask, or give a task");
  await main.getByRole("button", { name: "Choose a model", exact: true }).waitFor();
  const notice = main.locator(".ra-model-notice");
  assert.match(await notice.innerText(), /Turned off for this workspace/);
  assert.equal(sourcesSeen.length, 0, "sources wait for a model menu");
  await modelButton.click();
  await menu.getByText("No models available.").waitFor();
  assert.equal(sourcesSeen.length, 0, "disabled sources need no probe");
  assert.equal(await listGroups.count(), 0);
  assert.equal(await menu.getByRole("option").count(), 0, "nothing can be chosen on a new install");
  // Each provider that cannot be chosen says why, and an editor can open its setup from here.
  assert.match(await off.innerText(), /Anthropic\s*Turned off for this workspace/);
  assert.ok(await off.getByRole("link", { name: "Set up" }).count() > 0, "an editor can set a provider up from the menu");
  await checkPopover(menu);
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 320, height: 568 });
  await modelButton.click();
  const shortSearch = menu.getByLabel("Search models");
  await checkPopover(menu);
  assert.ok(await shortSearch.evaluate(el => el === document.activeElement));
  await shortSearch.click({ trial: true });
  const shortList = menu.getByRole("status");
  assert.ok(await shortList.evaluate(el => el.scrollWidth <= el.clientWidth), "the empty menu fits on a phone");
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
  // Send says why, and pressing it anyway shows the reason until the text changes.
  assert.equal(await win.getByRole("button", { name: "Send", exact: true }).getAttribute("title"), "Choose a model first.");
  assert.equal(await win.locator(".ra-send-why").innerText(), "Choose a model first.");
  await windowDraft.press("End");
  await windowDraft.press("Space");
  assert.equal(await win.locator(".ra-send-why").count(), 0);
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
  // A new window can have a disabled personal default even when this workspace has one usable model.
  const single = await ctx.newPage();
  const singleSettings = await settingsNow();
  singleSettings.workspace.values.providers.local.enabled = false;
  singleSettings.workspace.values.enabled_models.anthropic = ["claude-haiku-4-5"];
  singleSettings.personal.values.models.window = { provider: "openai", model: "previous" };
  // The routed document stands in for the server: a save updates it.
  await single.route("**/api/ra/settings", route => {
    if (route.request().method() === "POST") {
      singleSettings.personal.values = route.request().postDataJSON().changes.account.values;
      singleSettings.personal.revision++;
    }
    return route.fulfill({json:singleSettings});
  });
  await single.goto(origin + "/workbench/#home");
  await single.getByRole("button", { name: /^Research assistant/ }).click();
  await single.getByText("Choose a model for this window.", {exact:true}).waitFor();
  const unconfiguredDraft = single.getByLabel("Message", {exact:true});
  const initialDraftBox = await unconfiguredDraft.boundingBox();
  await single.getByRole("button", {name:"Choose a model",exact:true}).click();
  assert.deepEqual(await unconfiguredDraft.boundingBox(), initialDraftBox);
  const singleMenu = single.getByRole("region", {name:"Choose a model",exact:true});
  assert.equal(await singleMenu.getByRole("option").count(), 1);
  assert.equal(await singleMenu.locator(".ra-model-row svg").count(), 0, "Suggested model is not marked as saved");
  assert.equal(await singleMenu.getByRole("searchbox").count(), 0);
  assert.equal(await single.getByText("Choose a model for this window.", {exact:true}).count(), 0);
  assert.ok((await singleMenu.boundingBox()).height < 300, "One choice fits without a large empty panel");
  // A click uses the model: there is no separate confirmation.
  await singleMenu.getByRole("option").click();
  await single.getByRole("button", {name:"Model: Claude Haiku 4.5", exact:true}).waitFor(); await idle(single);
  assert.deepEqual(singleSettings.personal.values.models.window, {provider:"anthropic", model:"claude-haiku-4-5"});
  await single.setViewportSize({width:390, height:780});
  await idle(single); await single.getByRole("button", {name:"Model: Claude Haiku 4.5", exact:true}).click();
  await singleMenu.getByText("This model uses the provider’s default.").waitFor();
  assert.ok(await singleMenu.locator(".ra-budgets").evaluate(el => el.scrollHeight <= el.clientHeight + 1),
    "All standard context sizes fit in the floating window on a phone");
  await single.setViewportSize({width:320, height:568});
  await checkPopover(singleMenu);
  await single.getByLabel("Message", { exact: true }).click({ trial: true });
  // Back from setup opened in the menu, the only usable model replaces a choice that cannot be used.
  singleSettings.personal.values.models.chat = {provider:"openai", model:"previous"};
  await single.setViewportSize({width:1280, height:800});
  await single.goto(origin + "/workbench/#assistant");
  await single.getByRole("button", {name:"Choose a model", exact:true}).click();
  await singleMenu.getByRole("link", {name:"Model settings"}).click();
  await single.locator("main .ra-rail").getByRole("link", {name:"Back to conversations", exact:true}).click();
  await single.getByRole("button", {name:"Model: Claude Haiku 4.5", exact:true}).waitFor(); await idle(single);
  assert.deepEqual(singleSettings.personal.values.models.chat, {provider:"anthropic", model:"claude-haiku-4-5"});
  // When the saved model is the only one, keep its name once and expose sizes directly.
  await single.setViewportSize({width:320, height:568});
  await single.reload();
  await single.locator("main .ra-model").click();
  await singleMenu.getByRole("radiogroup", {name:"Context window"}).waitFor();
  await checkPopover(singleMenu);
  assert.equal(await singleMenu.getByRole("searchbox").count(), 0);
  assert.equal(await singleMenu.getByRole("listbox").count(), 0);
  await singleMenu.getByText("One model available").waitFor();
  await single.close();

  // Touch generates a click after the finger lifts. Do not move a suggestion under that click.
  const touch = await browser.newContext({storageState:await ctx.storageState(), isMobile:true, hasTouch:true});
  const phone = await touch.newPage();
  await phone.route("**/api/ra/settings", route => route.fulfill({json:singleSettings}));
  for (const [width,height] of [[320,568],[390,844]]) {
    await phone.setViewportSize({width,height});
    await phone.goto(origin + "/workbench/#assistant");
    const draft = phone.getByLabel("Message",{exact:true});
    for (const text of ["Review the benchmark.", "One\nTwo\nThree\nFour\nFive"]) {
      await draft.fill(text);
      await checkComposer(phone);
      assert.equal(await phone.locator("main .ra-current-provider:visible, main .ra-current-model:visible, main .ra-current-effort:visible").count(), 3);
      await phone.locator("main .ra-model").tap();
      const panel = phone.getByRole("region",{name:"Choose a model"});
      await checkPopover(panel);
      await draft.tap({position:{x:110,y:12}});
      await panel.waitFor({state:"detached"});
      assert.equal(await draft.inputValue(), text, "Returning to the message must never apply a suggestion");
      assert.ok(await draft.evaluate(el => el === document.activeElement));
    }
  }
  await touch.close();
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
  await page.route("**/api/ra/sources?kind=local", async route => {
    if (failing) return route.fulfill({ status: 503, json: { error: "down" } });
    await held;
    await route.continue();
  });
  await page.reload();
  await idle(page); await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).click();
  await menu.getByText("Status unavailable for local servers.").waitFor();
  await checkComposer(main);
  await checkSonnet("High");
  // The choices made in the other tab are this account's recent ones in this workspace.
  assert.deepEqual(await listGroups.evaluateAll(nodes => nodes.map(el => el.getAttribute("aria-label"))), ["Recent", "Anthropic"]);
  await menu.getByRole("option", { name: /Claude Haiku 4\.5/ }).waitFor();       // hosted is complete without sources
  assert.equal(await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).getAttribute("aria-selected"), "true");
  assert.equal(await provider("OpenAI").count(), 0);
  await menu.locator(".ra-model-off > summary").click();
  assert.match(await off.innerText(), /OpenAI/, "a provider that cannot be chosen stays listed with its reason");
  await menu.locator(".ra-model-off > summary").click();
  failing = false;
  await menu.getByRole("button", { name: "Check again" }).click();
  await menu.getByText("Checking local servers…").waitFor();
  const checkingReads = sourcesSeen.length;
  await page.keyboard.press("Escape");
  await modelButton.click();
  await menu.getByText("Checking local servers…").waitFor();
  assert.equal(sourcesSeen.length, checkingReads, "reopening shares the pending source check");
  // The row reached with the keyboard stays the active one when the sources answer and rows are added.
  const activeRow = () => page.evaluate(() => document.getElementById(document.querySelector('main [aria-label="Search models"]').getAttribute("aria-activedescendant") ?? "")?.textContent);
  await page.keyboard.press("ArrowDown");
  const reached = await activeRow();
  assert.ok(reached && !/Sonnet 4\.6/.test(reached), "the arrow left the current choice");
  release();
  await localProvider.waitFor();
  assert.equal(await activeRow(), reached, "new providers keep the keyboard position");
  // One list: a heading per provider once there is more than one.
  assert.deepEqual(await listGroups.evaluateAll(nodes => nodes.map(el => el.getAttribute("aria-label"))),
    ["Recent", "Anthropic", "Local · OpenAI-compatible"]);
  assert.deepEqual(await menu.locator(".ra-model-head").evaluateAll(nodes => nodes.map(el => el.textContent)), ["Recent", "Anthropic", "Local"]);
  await menu.getByRole("link", { name: "Assistant settings" }).waitFor();   // an editor reaches setup from the menu
  const revisionBefore = (await settingsNow()).personal.revision;
  assert.deepEqual(await localProvider.locator(".ra-model-under").allInnerTexts(), ["127.0.0.1:8000", "127.0.0.1:11434", "127.0.0.1:1234"]);
  assert.equal(await localProvider.getByRole("option", { name: /Claude/ }).count(), 0);
  await modelButton.click();
  assert.equal((await settingsNow()).personal.revision, revisionBefore, "browsing the list never writes preferences");
  await modelButton.click();
  await page.unroute("**/api/ra/sources?kind=local");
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
  await search.fill("anthropic");
  assert.equal(await listGroups.count(), 1);
  assert.equal(await menu.locator(".ra-model-head").count(), 0, "a single group needs no heading");
  assert.ok(await menu.getByRole("option").count() >= 2);
  await search.fill("haiku");
  assert.equal(await menu.getByRole("option").count(), 1);
  assert.equal(await menu.getByRole("radiogroup", { name: "Effort" }).getByRole("radio", { checked: true }).innerText(), "Default · High",
    "the effort belongs to the saved model, not to the filtered row");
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
  // A static gauge: a solid track with the share printed beside it, nothing that reads as loading.
  assert.equal(await contextButton.locator(".ra-context-share").innerText(), "0%");
  assert.equal(await contextButton.locator("circle").first().getAttribute("stroke-dasharray"), null);
  try {
    assert.ok(await modelButton.isDisabled());
    await contextButton.click();
    assert.ok(await contextPanel.getByRole("button", { name: "Model and context settings" }).isDisabled(),
      "The usage panel cannot start a second change while the first one is saving");
    await page.keyboard.press("Escape");
    const draft = main.getByLabel("Message");
    await draft.fill("Keep this draft on the selected model");
    assert.ok(await main.getByRole("button", { name: "Send", exact: true }).isDisabled());
    await draft.press("Enter");
    assert.equal(await draft.inputValue(), "Keep this draft on the selected model");
    await draft.fill("");
  } finally { finishSave(); }
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor(); await idle(page);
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
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor(); await idle(page);
  // Settings shows the same choice.
  await main.locator(".ra-rail").getByRole("link", { name: "Assistant settings", exact: true }).click();
  assert.equal(await main.getByLabel("Full-page conversations model", { exact: true }).getAttribute("value"), "claude-haiku-4-5");
  await main.locator(".ra-rail").getByRole("link", { name: "Back to conversations", exact: true }).click();
  // An open menu holds the draft. Dismissal returns it intact to the editor.
  const composerDraft = main.getByLabel("Message");
  await composerDraft.fill("Still editing");
  const draftBox = await composerDraft.boundingBox();
  await modelButton.click();
  await checkPopover(menu);
  assert.deepEqual(await composerDraft.boundingBox(), draftBox, "Opening model choices keeps the draft in place");
  assert.ok(await main.getByRole("button", {name:"Send", exact:true}).isDisabled());
  await composerDraft.click();
  assert.equal(await menu.count(), 0);
  assert.equal(await composerDraft.inputValue(), "Still editing");
  assert.ok(await composerDraft.evaluate(el => el === document.activeElement));
  assert.equal(await modelButton.getAttribute("aria-expanded"), "false");
  await modelButton.click();
  await modelButton.click();
  assert.equal(await menu.count(), 0);
  await composerDraft.fill("");
  // A click on a model saves it at once and closes the menu.
  const oldRevision = (await settingsNow()).personal.revision;
  await modelButton.click();
  await menu.getByRole("option", {name:/Claude Sonnet 4\.6/}).click();
  await menu.waitFor({ state: "hidden" });
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor(); await idle(page);
  await page.waitForFunction(() => !document.querySelector("main .ra-model")?.hasAttribute("aria-busy"));
  assert.equal((await settingsNow()).personal.revision, oldRevision + 1);
  // Recent choices come first, newest first, and step aside for a search.
  await modelButton.click();
  const recent = provider("Recent");
  assert.deepEqual(await recent.getByRole("option").evaluateAll(nodes => nodes.map(el => el.querySelector("span").firstChild.textContent)),
    ["Claude Sonnet 4.6", "Claude Haiku 4.5"]);
  assert.equal(await menu.getByRole("option", {name:/Claude Sonnet 4\.6/}).count(), 1, "a recent model is listed once");
  await search.fill("son");
  assert.equal(await recent.count(), 0);
  await search.fill("");
  // Effort and context belong to the saved model. Each applies at once and keeps the menu open.
  const effort = menu.getByRole("radiogroup", { name: "Effort" });
  assert.deepEqual(await effort.getByRole("radio").allInnerTexts(), ["Default · High", "Low", "Medium", "High", "Max"]);
  const budget = menu.getByRole("radiogroup", { name: "Context window", exact: true });
  const selectedBudget = budget.getByRole("radio", {checked:true});
  assert.equal(await selectedBudget.inputValue(), "");
  await budget.getByRole("radio", {name:"Auto · 1M", checked:true}).waitFor();
  const budgets = await budget.getByRole("radio").evaluateAll(nodes =>
    nodes.map(input => ({value:input.value, label:input.parentElement.innerText.trim()})));
  await checkPopover(menu);
  assert.ok(budgets.some(b => b.label === "128K"));
  assert.ok(budgets.some(b => b.label === "1M" && Number(b.value) === 1_000_000));
  assert.ok(budgets.every(b => !b.value || Number(b.value) <= 1_000_000));
  await page.setViewportSize({ width: 320, height: 568 });
  await menu.getByLabel("Search models").click();
  await checkPopover(menu);
  const currentModel = menu.getByRole("option", {selected:true});
  assert.ok(await currentModel.evaluate(el => {
    const box = el.getBoundingClientRect(), list = el.closest(".ra-model-list").getBoundingClientRect();
    return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
  }), "The current model stays visible on a phone");
  const maxEffort = effort.getByRole("radio", { name: "Max", exact: true });
  const beforeBudget = await menu.locator(".ra-model-foot").boundingBox();
  // Each change is one save. Wait for it to settle before the next one.
  const saveBy = async act => {
    await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === "/api/ra/settings" && r.request().method() === "POST" && r.ok()), act()]);
    await page.waitForFunction(() => !document.querySelector("main .ra-model")?.hasAttribute("aria-busy"));
  };
  await saveBy(() => budget.getByRole("radio", {name:"128K", exact:true}).check());
  assert.equal((await menu.locator(".ra-model-foot").boundingBox()).height, beforeBudget.height,
    "A shorter token count keeps the footer in place");
  await saveBy(() => maxEffort.click());
  assert.ok(await menu.isVisible(), "effort and context keep the menu open");
  await search.fill("haiku");
  assert.equal(await maxEffort.getAttribute("aria-checked"), "true", "a filter leaves the saved effort alone");
  await search.fill("");
  await page.keyboard.press("Escape");
  await idle(page); await main.getByRole("button", { name: "Model: Claude Sonnet 4.6 · Max", exact: true }).click();
  assert.equal(await maxEffort.getAttribute("aria-checked"), "true");
  assert.equal(await selectedBudget.inputValue(), "128000");
  assert.deepEqual((await settingsNow()).personal.values.models.chat,
    { provider: "anthropic", model: "claude-sonnet-4-6", effort: "max", context_window: 128000 });
  const sameRevision = (await settingsNow()).personal.revision;
  await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await menu.waitFor({ state: "hidden" });
  assert.equal((await settingsNow()).personal.revision, sameRevision, "reselecting the model keeps its effort and avoids a write");
  // The composer steps the effort with Ctrl or Cmd + Shift + E.
  await saveBy(() => composerDraft.press(process.platform === "darwin" ? "Meta+Shift+E" : "Control+Shift+E"));
  assert.equal((await settingsNow()).personal.values.models.chat.effort, undefined, "the step after Max is the default");
  await saveBy(() => composerDraft.press(process.platform === "darwin" ? "Meta+Shift+E" : "Control+Shift+E"));
  assert.equal((await settingsNow()).personal.values.models.chat.effort, "low");
  await page.setViewportSize({ width: 1440, height: 960 });
  await contextButton.click();
  await checkPopover(contextPanel);
  assert.equal(await contextPanel.getAttribute("data-limit"), "128000", "A personal context budget sets the meter's limit");
  assert.equal(await contextPanel.getAttribute("data-used"), "0", "A new conversation starts empty");
  await contextPanel.getByRole("button", { name: "Model and context settings" }).click();
  await contextPanel.waitFor({ state: "hidden" });
  await checkPopover(menu);
  assert.equal(await selectedBudget.inputValue(), "128000");
  // Quick changes while a save runs are kept: the latest one is saved next.
  let releaseSave, holding = true;
  const heldSave = new Promise(resolve => { releaseSave = resolve; });
  const holdSave = async route => {
    if (holding && route.request().method() === "POST") { holding = false; await heldSave; }
    await route.fallback();
  };
  await page.route("**/api/ra/settings", holdSave);
  await maxEffort.click();
  await effort.getByRole("radio", { name: "Default · High", exact: true }).click();
  await budget.getByRole("radio", {name:/^Auto/}).click();
  assert.equal(await effort.getByRole("radio", { name: "Default · High", exact: true }).getAttribute("aria-checked"), "true",
    "the latest effort shows while an earlier one saves");
  releaseSave();
  await idle(page);
  await page.unroute("**/api/ra/settings", holdSave);
  assert.deepEqual((await settingsNow()).personal.values.models.chat, { provider: "anthropic", model: "claude-sonnet-4-6" },
    "the last of several quick changes is saved");
  await page.keyboard.press("Escape");
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor(); await idle(page);
  assert.deepEqual((await settingsNow()).personal.values.models.chat, { provider: "anthropic", model: "claude-sonnet-4-6" });
  // Personal settings changed elsewhere after this page read them: one reload, one retry, both changes kept.
  const stale = await settingsNow();
  await raWrite("settings", { changes: { account: { values: { ...stale.personal.values, max_output_tokens: 4096 }, revision: stale.personal.revision } } });
  const statuses = [];
  const watch = r => { if (new URL(r.url()).pathname === "/api/ra/settings" && r.request().method() === "POST") statuses.push(r.status()); };
  page.on("response", watch);
  await modelButton.click();
  await menu.getByRole("option", { name: /Claude Haiku 4\.5/ }).click();
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor(); await idle(page);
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
  await idle(page); await main.getByRole("button", { name: "Model: Claude Sonnet 4.6 · Max", exact: true }).click();
  await menu.getByRole("option", { name: /Claude Haiku 4\.5/ }).click();
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor(); await idle(page);
  // Any other refusal: the server's sentence as a toast, the previous choice kept.
  await page.route("**/api/ra/settings", route => route.request().method() === "POST"
    ? route.fulfill({ status: 400, json: { error: "Choose a model enabled in the workspace's assistant settings." } }) : route.continue());
  await modelButton.click();
  await menu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await page.locator(".toast").getByText("Choose a model enabled in the workspace's assistant settings.").waitFor();
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor(); await idle(page);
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
    await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor(); await idle(page);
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
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor(); await idle(page);
  await main.getByLabel("Message").fill("");
  // The same model ID on three endpoints; the second is not the workspace default.
  await modelButton.click();
  await localProvider.getByRole("option", { name: /lab-local/ }).nth(1).click();
  await idle(page); await main.getByRole("button", { name: "Model: lab-local", exact: true }).click();
  assert.deepEqual((await settingsNow()).personal.values.models.chat, { provider: "local", model: "lab-local", endpoint: "http://127.0.0.1:11434/v1" });
  assert.deepEqual(await menu.getByRole("option", { name: /lab-local/ }).evaluateAll(n => n.filter(e => e.getAttribute("aria-selected") === "true")
    .map(e => e.querySelector(".ra-model-under").textContent)), ["127.0.0.1:11434"]);
  const switchDefault = async base_url => {
    const { workspace } = await settingsNow();
    workspace.values.providers.local.base_url = base_url;
    await raWrite("settings", { changes: { workspace: { values: workspace.values, revision: workspace.revision } } });
    await page.reload();
    await idle(page); await main.getByRole("button", { name: "Model: lab-local", exact: true }).click();
  };
  await switchDefault("http://127.0.0.1:11434/v1");
  const pinned = menu.getByRole("option", { name: /11434/ });
  assert.equal(await pinned.getAttribute("aria-selected"), "true", "the explicit endpoint remains selected after a workspace change");
  await pinned.click();
  await menu.waitFor({ state: "hidden" });
  await switchDefault(team.providers.local.base_url);
  await Promise.all([   // the label does not change, so wait for the save
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/ra/settings" && r.request().method() === "POST" && r.ok()),
    menu.getByRole("option", { name: /lab-local.*8000/ }).click()]);
  assert.deepEqual((await settingsNow()).personal.values.models.chat, { provider: "local", model: "lab-local" });
  // A model ID typed in Settings that no server lists.
  const typed = await settingsNow();
  await raWrite("settings", { changes: { account: { values: { ...typed.personal.values, models: { ...typed.personal.values.models, chat: { provider: "local", model: "typed-by-hand" } } }, revision: typed.personal.revision } } });
  await page.evaluate(() => window.dispatchEvent(new Event("dozo-ra-settings")));
  await idle(page); await main.getByRole("button", { name: "Model: typed-by-hand", exact: true }).click();
  const custom = menu.getByRole("option", { name: /typed-by-hand/ });
  assert.equal(await custom.getAttribute("aria-selected"), "true");
  await custom.getByText("custom", { exact: true }).waitFor();
  assert.equal(await menu.getByRole("option", { name: /lab-local|typed-by-hand/ }).count(), 4);
  const localDraft = main.getByLabel("Message");
  let releaseCheck;
  const heldCheck = new Promise(resolve => { releaseCheck = resolve; });
  await page.route("**/api/ra/sources?kind=local", async route => {
    await heldCheck;
    await route.fulfill({status:503, json:{error:"Status unavailable."}});
  }, {times:1});
  await menu.getByRole("button", {name:"Check again"}).click();
  try {
    await menu.getByText("Checking local servers…").waitFor();
    assert.ok(await custom.isDisabled());
    assert.equal(await modelButton.getAttribute("aria-label"), "Model: typed-by-hand", "a status check keeps the saved name");
    await page.keyboard.press("Escape");
    await localDraft.fill("Wait for a fresh answer");
    await localDraft.press("Enter");
    assert.equal(await localDraft.inputValue(), "Wait for a fresh answer");
    await modelButton.click();
  } finally { releaseCheck(); }
  await menu.getByText("Status refresh failed for local servers.").waitFor();
  await custom.waitFor();
  assert.ok(await custom.isDisabled());
  assert.ok(await menu.getByRole("option", {name:/Claude Haiku/}).isEnabled());
  const unchecked = (await settingsNow()).personal.revision;
  await custom.click({ force: true });
  assert.ok(await menu.isVisible(), "a row that cannot be used is not chosen");
  assert.equal((await settingsNow()).personal.revision, unchecked);
  await page.route("**/api/ra/sources?kind=local", route => route.fulfill({status:403, json:{error:"Access denied."}}), {times:1});
  await menu.getByRole("button", {name:"Check again"}).click();
  await menu.getByText("Status unavailable for local servers.").waitFor();
  assert.equal(await custom.count(), 0, "a denied source read clears retained server details");
  assert.equal(await localProvider.count(), 0);
  await page.keyboard.press("Escape");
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
  await modelButton.click();
  await notice.filter({hasText:/Local model list unavailable/}).waitFor();
  await page.keyboard.press("Escape");
  await localDraft.fill("Try the saved model");
  assert.ok(await main.getByRole("button", {name:"Send", exact:true}).isEnabled());
  await localDraft.fill("");
  await modelButton.click();
  await menu.getByRole("button", {name:"Check again"}).click();
  await custom.waitFor();
  await menu.getByRole("option", { name: /Claude Haiku 4\.5/ }).click();
  await main.getByRole("button", { name: "Model: Claude Haiku 4.5", exact: true }).waitFor(); await idle(page);

  const message = main.getByLabel("Message");
  assert.equal(await main.getByRole("button", { name: "Send", exact: true }).getAttribute("title"), "Type a message.");
  // A draft stays with its conversation through a reload, in this tab only.
  await message.fill("Draft kept through a reload");
  await page.reload();
  assert.equal(await message.inputValue(), "Draft kept through a reload");
  // A refused message comes back ahead of what was typed while it was sent.
  let refuse;
  const refusal = new Promise(resolve => { refuse = resolve; });
  const refuseCreate = async route => {
    if (route.request().method() !== "POST") return route.continue();
    await refusal;
    await route.fulfill({ status: 503, json: { error: "The assistant is busy. Try again." } });
  };
  await page.route("**/api/ra/sessions", refuseCreate);
  await message.press("Enter");
  assert.equal(await message.inputValue(), "");
  await message.fill("and one more thing");
  refuse();
  await page.locator(".toast").getByText("The assistant is busy. Try again.").waitFor();
  assert.equal(await message.inputValue(), "Draft kept through a reload\n\nand one more thing");
  await page.unroute("**/api/ra/sessions", refuseCreate);
  await message.fill("");
  await page.reload();
  assert.equal(await message.inputValue(), "", "an emptied draft stays empty");
  let create;
  const creating = new Promise(resolve => { create = resolve; });
  const holdCreate = async route => { if (route.request().method() === "POST") await creating; await route.continue(); };
  await page.route("**/api/ra/sessions", holdCreate);
  await message.fill("Compare pi0.5 on LIBERO and tell me what to run next");
  await message.press("Enter");
  await message.fill("A follow-up typed meanwhile");
  create();
  await main.getByRole("heading", { name: "π0.5 on LIBERO" }).waitFor();
  await page.unroute("**/api/ra/sessions", holdCreate);
  assert.equal(await message.inputValue(), "A follow-up typed meanwhile", "text typed while a conversation is created stays in its field");
  await message.fill("");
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
  const history = main.locator(".ra-scroll");
  await history.evaluate(el => { el.scrollTop = el.scrollHeight; });
  const historyBox = await history.boundingBox();
  await modelButton.click();
  await checkPopover(menu);
  assert.deepEqual(await history.boundingBox(), historyBox, "The picker leaves the transcript size and position intact");
  const pickerBox = await menu.boundingBox();
  assert.ok(pickerBox.y + pickerBox.height <= (await main.locator(".ra-message-field").boundingBox()).y,
    "When space permits, model choices open above the whole field");
  assert.ok(await history.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop <= 2),
    "Opening the picker preserves the end of the transcript");
  await page.keyboard.press("Escape");
  await history.evaluate(el => { el.scrollTop = 0; });
  await modelButton.click();
  await checkPopover(menu);
  assert.equal(await history.evaluate(el => el.scrollTop), 0, "Reading earlier turns does not jump to the bottom");
  await page.keyboard.press("Escape");
  const seriesKey = chartCard.locator(".ra-legend button[aria-pressed]").first();
  await seriesKey.click();
  assert.equal(await seriesKey.getAttribute("aria-pressed"), "false");
  await seriesKey.click();
  assert.equal(await seriesKey.getAttribute("aria-pressed"), "true");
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
  await main.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor(); await idle(page);
  await message.fill("Please refresh the arena");
  const approval = transcript.locator(".ra-approval.waiting");
  // A new card ignores a stray click for a moment, then takes free focus on its safe answer.
  const decisions = [];
  const seeDecision = request => { if (new URL(request.url()).pathname.endsWith("/approvals")) decisions.push(request.method()); };
  page.on("request", seeDecision);
  // Click in the insertion microtask, before the timer can run even on a slow test host.
  await transcript.evaluate(root => {
    const observer = new MutationObserver(() => {
      const button = root.querySelector(".ra-approval.waiting .approve");
      if (!button) return;
      observer.disconnect();
      document.activeElement?.blur();
      button.click();
      root.dataset.earlyClick = "done";
    });
    observer.observe(root, { childList: true, subtree: true });
  });
  await message.press("Enter");
  await approval.waitFor();
  assert.equal(await transcript.getAttribute("data-early-click"), "done");
  await page.waitForFunction(() => document.activeElement?.matches("main .ra-approval.waiting button") &&
    document.activeElement.textContent === "Deny");
  page.off("request", seeDecision);
  assert.deepEqual(decisions, [], "a click in the card's first moment is ignored");
  await message.fill("Hold this");
  assert.equal(await main.locator(".ra-send-why").count(), 0);
  await message.press("Enter");
  assert.equal(await main.locator(".ra-send-why").innerText(), "Answer the approval above first.");
  // A change during a turn says when it applies.
  await modelButton.click();
  await menu.getByText("Applies from your next message.").waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(await turnModel(), { provider: "anthropic", model: "claude-sonnet-4-6" }, "the choice applies to the next message");
  await main.locator(".ra-head .ra-mark.st-approval").waitFor();
  assert.match(await approval.innerText(), /Refresh arena results\?/);
  assert.equal(await firstSuite(), "Long", "new events preserve the operator's sort on a previous reply");
  await approval.getByRole("button", { name: "Deny" }).click();
  assert.ok(await message.evaluate(el => el === document.activeElement), "focus returns to the message after an answer");
  await transcript.getByText("The refresh was not started.").waitFor();
  await transcript.locator(".ra-approval.denied").waitFor();
  const refused = transcript.locator(".ra-activity.bad");
  assert.equal(await refused.count(), 1);
  assert.notEqual(await refused.getAttribute("open"), null, "a denied tool opens its line");
  assert.match(await refused.locator(":scope > summary").innerText(), /Refresh arena results · 1 step/);
  await page.waitForFunction(() => document.querySelectorAll("main .ra-usage").length === 2);   // one line per finished turn
  assert.equal(await transcript.locator(".ra-tool.muted").count(), 1, "the denied tool never ran");
  assert.equal(await main.locator(".ra-send-why").count(), 0, "the reason leaves when the turn ends");
  assert.equal(await message.inputValue(), "Hold this");
  await message.fill("");

  // A saved Local choice is usable during a stalled subscription check and after its timeout.
  await modelButton.click();
  await menu.getByRole("option", {name:/lab-local/}).first().click();
  await main.getByRole("button", {name:"Model: lab-local", exact:true}).waitFor(); await idle(page);
  const withPlan = await settingsNow();
  withPlan.workspace.values.providers["claude-code"].enabled = true;
  withPlan.plans["claude-code"].allowed = true;
  await page.route("**/api/ra/settings", route => route.fulfill({json:withPlan}), {times:1});
  const beforeDiscovery = sourcesSeen.length;
  await page.route("**/api/ra/sources?kind=plans", () => {}, {times:1});
  await page.reload();
  await main.getByText("The refresh was not started.").waitFor();
  assert.equal(await main.locator(".ra-approval.denied").count(), 1, "a conversation reopens from the server");

  await idle(page); await main.getByRole("button", {name:"Model: lab-local", exact:true}).click();
  await menu.getByText("Checking plans…").waitFor();
  assert.deepEqual(sourcesSeen.slice(beforeDiscovery).map(url => new URL(url).searchParams.get("kind")).sort(), ["local", "plans"]);
  await page.keyboard.press("Escape");
  await message.fill("Local route available");
  const canUseLocal = async () => {
    assert.ok(await main.getByRole("button", {name:"Send", exact:true}).isEnabled());
    assert.equal(await transcript.locator(".ra-fork").count(), 2);
  };
  await canUseLocal();
  await modelButton.click();
  await menu.getByText("Status unavailable for plans.").waitFor();
  await page.keyboard.press("Escape");
  await canUseLocal();
  await Promise.all([page.waitForResponse("**/api/ra/sources?kind=plans"), modelButton.click()]);
  await menu.getByText(/Checking plans…|Status unavailable for plans/).waitFor({ state: "hidden" });
  assert.equal(await provider("Claude Code").count(), 0, "an unavailable plan is hidden");
  await menu.getByRole("option", {name:/Claude Sonnet 4\.6/}).click();
  await main.getByRole("button", {name:"Model: Claude Sonnet 4.6", exact:true}).waitFor(); await idle(page);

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
  // Once the chart engine has loaded, a newly mounted chart draws at once instead of showing a loading line.
  await page.evaluate(() => {
    window.chartLoadingSeen = 0;
    new MutationObserver(() => {
      if ([...document.querySelectorAll('[role="status"]')].some(el => el.textContent === "Loading chart…")) window.chartLoadingSeen++;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await expand.click();
  await panel.getByRole("heading", { name: "Interval width by episodes · 90% success" }).waitFor();
  assert.equal(await page.evaluate(() => window.chartLoadingSeen), 0, "the expanded chart draws without a loading line");
  await panel.getByRole("button", { name: "CSV", exact: true }).waitFor();
  await panel.locator(".ra-chart").waitFor({ state: "visible" });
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
        // The transcript sums every call. The meter reads only the last call under the running turn's model.
        const turn = data.events.findLast(e => e.type === "turn" && e.state === "running");
        turn.model = {provider:"anthropic", model:"claude-sonnet-4-6"};
        const replies = data.events.filter(e => e.seq > turn.seq && e.type === "assistant");
        for (const reply of replies) delete reply.usage;
        replies[0].usage = {input:99500, output:26, usd:null};
        replies.at(-1).usage = {input:249500, output:500, usd:null};
      }
    }
    await route.fulfill({ response, json: data });
  });
  await page.reload();
  const cut = transcript.locator(".ra-activity").last();
  await cut.waitFor();
  await transcript.locator(".ra-usage").filter({hasText:/349\.0k in · 526 out/}).waitFor();
  await contextButton.click();
  await checkPopover(contextPanel);
  assert.equal(await menu.count(), 0);
  assert.equal(await contextPanel.getAttribute("data-used"), "250000");
  assert.equal(await contextPanel.getAttribute("data-limit"), "1000000");
  assert.match(await contextButton.getAttribute("aria-label"), /\b25%/);
  assert.equal(await contextButton.locator(".ra-context-share").innerText(), "25%");
  await contextPanel.getByText("25%", {exact:true}).waitFor();
  await contextPanel.getByText(/Last model call/).waitFor();
  assert.deepEqual(await contextPanel.locator("dd").allInnerTexts(), ["249,500", "500", "750,000"]);
  await page.keyboard.press("Escape");
  await contextPanel.waitFor({state:"hidden"});
  assert.ok(await contextButton.evaluate(el => el === document.activeElement));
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

  // A slow create or fork must finish the submitted turn without taking over a different chat.
  const firstMessage = "Check the run after I switch conversations. ".repeat(3).trim();
  const sessionsPath = "/api/ra/sessions";
  const createPost = request => request.method() === "POST" && new URL(request.url()).pathname === sessionsPath;
  async function switchDuringSubmission(branch) {
    let release;
    const pause = new Promise(resolve => { release = resolve; });
    const match = branch ? "**/api/ra/sessions/*/fork" : "**/api/ra/sessions";
    const delay = async route => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      await pause;
      await route.fulfill({ response });
    };
    await page.route(match, delay);
    try {
      const started = page.waitForRequest(branch ? match : createPost);
      if (branch) await transcript.getByRole("button", { name: "Branch", exact: true }).click();
      else {
        await message.fill(firstMessage);
        await message.press("Enter");
      }
      await started;
      await rail.locator(".ra-session", { hasText: "Compare pi0.5 on LIBERO" }).click();
      await transcript.getByText("Lab note saved.").waitFor();
      const selected = page.url();
      const sent = page.waitForResponse("**/api/ra/sessions/*/turns");
      release();
      const response = await sent;
      assert.equal(response.status(), 202, await response.text());
      assert.deepEqual(response.request().postDataJSON(), { text: firstMessage, place: "chat", context: null });
      const { id } = await response.json();
      const entry = rail.locator(`.ra-session[href="?c=${id}#assistant"]`);
      await entry.waitFor();
      assert.equal(page.url(), selected, "a late submission must not replace the selected conversation");
      await entry.click();
      await transcript.getByText("Hello. Ask me about benchmarks, runs or models.").waitFor();
      assert.deepEqual(await transcript.locator(".ra-bubble").allTextContents(), [firstMessage]);
    } finally {
      release();
      await page.unroute(match, delay);
    }
  }
  await rail.getByRole("button", { name: "New conversation" }).click();
  await switchDuringSubmission(false);
  await switchDuringSubmission(true);

  // A session change invalidates the second write even if the account and workspace names still match.
  await rail.getByRole("button", { name: "New conversation" }).click();
  const halt = route => route.request().method() === "POST" ? undefined : route.continue();
  await page.route("**/api/ra/sessions", halt);
  const pendingCreate = page.waitForRequest(createPost);
  await message.fill("Interrupted before sending");
  await message.press("Enter");
  await pendingCreate;
  await page.evaluate(() => window.dispatchEvent(new Event("dozo:session-changed")));
  await page.getByText("Your session changed. Check the conversation before sending again.").waitFor();
  assert.equal(await message.inputValue(), "Interrupted before sending");
  await page.unroute("**/api/ra/sessions", halt);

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
  const resizeWindow = win.getByRole("button", { name: "Resize window" });
  await resizeWindow.press(await win.evaluate(el => el.classList.contains("right")) ? "ArrowLeft" : "ArrowRight");
  await resizeWindow.press("ArrowDown");
  const resizedWindow = await win.boundingBox();
  assert.ok(resizedWindow.width > regular.width && resizedWindow.height < regular.height);
  await maximize.click();
  assert.ok(await resizeWindow.isHidden());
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
  assert.deepEqual(await win.boundingBox(), resizedWindow);
  await resizeWindow.dblclick();
  assert.equal((await win.boundingBox()).width, regular.width);
  await win.getByRole("button", { name: /^Model: / }).waitFor();
  assert.ok(windowSeen.includes("/api/ra/settings") && !windowSeen.includes("/api/ra/sources"), "the window verifies the provider before opening the menu");
  assert.equal(await win.locator(".ra-window-head small").innerText(), "Model arena", "the header no longer names the model");
  const winModel = win.locator(".ra-composer .ra-model");
  assert.match(await winModel.getAttribute("aria-label"), /^Model: /);
  const chatBefore = (await settingsNow()).personal.values.models.chat;
  await checkComposer(win);
  const winContext = win.locator(".ra-context-trigger");
  const winUsage = win.getByRole("region", {name:"Context usage", exact:true});
  await winContext.press("Enter");
  await checkPopover(winUsage);
  assert.equal(await winUsage.getAttribute("data-used"), "0", "An unsent draft uses no context");
  assert.ok(!windowSeen.includes("/api/ra/sources"), "Reading usage does not discover local models");
  await page.keyboard.press("Escape");
  await winUsage.waitFor({state:"hidden"});
  assert.ok(await winContext.evaluate(el => el === document.activeElement));
  assert.equal(await windowDraft.inputValue(), draft);
  await winModel.click();
  const windowMenu = win.getByRole("region", { name: "Choose a model" });
  await windowMenu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).waitFor();
  assert.equal(await windowMenu.getByRole("listbox").getByRole("group", {name:"OpenAI", exact:true}).count(), 0);
  assert.ok(windowSeen.includes("/api/ra/settings") && windowSeen.includes("/api/ra/sources"));
  await checkPopover(windowMenu);
  const windowBudget = windowMenu.getByRole("radiogroup", {name:"Context window"});
  await windowBudget.getByRole("radio", {checked:true}).focus();
  // A context size applies at once and the menu stays open. Step there and back.
  const windowSave = async key => {
    await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === "/api/ra/settings" && r.request().method() === "POST" && r.ok()),
      page.keyboard.press(key)]);
    await page.waitForFunction(() => !document.querySelector(".ra-window .ra-model")?.hasAttribute("aria-busy"));
  };
  await windowSave("ArrowRight");
  assert.equal(await win.locator(".dozo-select-menu,dialog").count(), 0);
  assert.ok(await windowMenu.isVisible(), "Context limits stay in the model popover");
  await windowSave("ArrowLeft");
  // Escape after the browser drops focus still belongs to the open controls.
  await page.evaluate(() => {
    document.activeElement.blur();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key:"Escape", bubbles:true, cancelable:true }));
  });
  await windowMenu.waitFor({state:"hidden"});
  assert.ok(await win.isVisible(), "Escape collapses model choices and keeps the assistant open");
  await winModel.click();
  await windowMenu.getByLabel("Search models").press("Shift+Tab");
  assert.ok(await winModel.evaluate(el => el === document.activeElement));
  const inside = await windowMenu.boundingBox();
  assert.ok(inside.y >= 0 && inside.x >= 0 && inside.x + inside.width <= 1440 && inside.y + inside.height <= 960);
  await page.keyboard.press("Escape");
  await windowMenu.waitFor({ state: "hidden" });
  assert.ok(await win.isVisible(), "Escape closes the menu, not the window");
  assert.equal(await win.getByLabel("Message").inputValue(), draft);
  assert.ok(await winModel.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await windowMenu.getByRole("option", { name: /Claude Sonnet 4\.6/ }).click();
  await win.getByRole("button", { name: "Model: Claude Sonnet 4.6", exact: true }).waitFor(); await idle(page);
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
  // A delayed page can show a loading row, an empty state and then real records.
  const sample = await main.evaluateHandle(root => {
    const table = document.createElement("table");
    table.setAttribute("aria-label", "Trial runs");
    table.innerHTML = "<thead><tr><th>Name</th><th>Time</th></tr></thead><tbody><tr><td colspan='2'>No runs yet</td></tr></tbody>";
    root.prepend(table);
    return table;
  });
  await win.locator(".ra-sent").getByText("Trial runs · 0 rows × 2 columns").waitFor();
  await sample.evaluate(table => { table.tBodies[0].innerHTML = "<tr><td>Example</td><td>12</td></tr>"; });
  await win.locator(".ra-sent").getByText("Trial runs · 1 row × 2 columns").waitFor();
  await sample.evaluate(table => table.remove());
  await sample.dispose();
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
  await page.getByRole("navigation", { name:"Workspace", exact:true }).getByRole("link", { name:"Compare checkpoints", exact:true }).click();
  await launcher.waitFor();
  assert.equal(await win.isVisible(), false, "Leaving full chat keeps the floating assistant minimized");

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
  await main.locator(".ra-rail").getByRole("link", { name: "Back to conversations", exact: true }).click();
  await decideDraft(page, "Discard your unsaved assistant settings?", "Escape");
  assert.equal(new URL(page.url()).searchParams.get("view"), "settings", "a refused discard keeps the draft");
  assert.ok(await hideDrawer.isVisible());
  await main.locator(".ra-rail").getByRole("button", { name: "New conversation" }).click();
  await decideDraft(page, "Discard your unsaved assistant settings?");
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
  const settingsBudget = main.getByLabel("Full-page conversations context window", { exact: true });
  assert.equal(await settingsBudget.innerText(), "Auto · 1M");
  await choose(settingsBudget, "64000");
  await chatEffort.click();
  assert.equal(await page.getByRole("option", { name: "Extra high" }).count(), 0, "Sonnet 4.6 has no Extra high level");
  await page.getByRole("option", { name: "Default · High" }).waitFor();
  await page.getByRole("option", { name: "Max", exact: true }).click();
  await page.getByRole("region", { name: "Unsaved settings" }).getByRole("button", { name: "Save" }).click();
  await main.getByText("Settings saved.").waitFor();
  const saved = await (await page.request.get(origin + "/api/ra/settings")).json();
  assert.equal(saved.personal.values.models.chat.effort, "max");
  assert.equal(saved.personal.values.models.chat.context_window, 64000);
  assert.equal(saved.personal.values.models.window.context_window, undefined);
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
  const endpoints = main.locator(".ras-provider-note").filter({ hasText: "API endpoint" });
  assert.ok(await endpoints.count());
  assert.ok(await endpoints.evaluateAll(notes => notes.every(note => note.scrollWidth <= note.clientWidth + 1)),
    "Long API endpoints stay inside their provider cards");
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
    assert.ok(fab.y >= 0 && fab.y < 64 && await button.evaluate(el => !!el.closest(".workspace-bar")),
      "a saved left-side preference keeps the launcher in the workspace bar");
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
    // A run of tools stays open while it works and folds away when the answer starts. Live thinking shows its time.
    const live = await ctx.newPage();
    const at = snapshot.events.at(-1).at, first = snapshot.cursor + 1;
    const asked = { type: "user", seq: first, at, text: "Check both runs" };
    const step = { type: "tool", seq: first + 1, at, id: "live-step", name: "arena_results", label: "Arena results", args: {}, describe: "", state: "running" };
    let answer;
    const answered = new Promise(resolve => { answer = resolve; });
    await live.route("**/api/ra/sessions/" + conversation + "?**", async route => {
      if (new URL(route.request().url()).searchParams.get("after") === "0") return route.fulfill({json:{...snapshot,
        events:[...snapshot.events, asked, step], cursor:step.seq, state:"running", active_user_seq:first, revision:1,
        partial:{text:"", thinking:"Weighing both runs"}}});
      await answered;
      await route.fulfill({json:{...snapshot, events:[{ ...step, seq:first + 2, state:"done", summary:"2 rows", ms:40 },
        { type:"assistant", seq:first + 3, at, text:"Both runs finished." }], cursor:first + 3, state:"done", active_user_seq:null, revision:2, partial:null}});
    });
    await live.goto(savedConversationUrl);
    const line = live.locator("main .ra-activity").last();
    await line.locator(".ra-spin").waitFor();
    assert.notEqual(await line.getAttribute("open"), null, "a working run shows its steps");
    const seconds = () => live.locator("main .ra-thinking.live > span").innerText().then(text => Number(/Thinking… (\d+) s/.exec(text)[1]));
    const before = await seconds();
    await live.waitForFunction(n => Number(/(\d+) s/.exec(document.querySelector("main .ra-thinking.live > span").textContent)[1]) > n, before);
    answer();
    await live.locator("main").getByText("Both runs finished.").waitFor();
    await live.waitForFunction(el => !el.open, await line.elementHandle());
    assert.equal(await line.getAttribute("open"), null, "a settled run folds away");
    await live.close();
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
  await viewer.locator("main .ra-model-menu").getByText("No models available.").waitFor();
  assert.equal(await viewer.locator("main .ra-model-menu").getByRole("listbox").count(), 0);
  assert.equal(await viewer.locator("main").getByRole("link", { name: "Set up" }).count(), 0, "a viewer sees the reason only");
  assert.equal(await viewer.locator("main .ra-model-menu").getByRole("link").count(), 0);
  assert.match(await viewer.locator("main .ra-model-menu").getByRole("list", { name: "Not available" }).innerText(), /Turned off for this workspace/);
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
  await page.keyboard.press("Control+k");
  assert.ok(!(await page.getByRole("dialog", { name: "Search pages" }).isVisible()), "Page search must not cover the drawer");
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
  await checkComposer(main);
  await modelButton.click();
  await checkPopover(menu);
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
  console.log("Signed-in research assistant passed a scripted task with tools, tables, charts, metrics, plans, Markdown and code, a denied approval, reopening from the server, the window reading the current page, selected ready, streaming and completed reply figures, persisted personal appearance, saved settings with write-only keys, provider marks, plans opened by an administrator, independent FLock model choices, a read-only viewer, private conversations, the chat-first page, anchored model and context popovers, last-call token usage, the provider-filtered model menu with slow or failing sources, a revision conflict, local endpoints, folded tool activity, result cards, the side panel, chart colours and the narrow layouts.");
} finally {
  await browser.close();
}
