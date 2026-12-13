// The workspace pages' own navigation, imported and run by settings.mjs under settings_fixture.py (a disposable
// research gateway with a signed-in administrator). Pins three things: the Settings dialog opens over the page
// without losing its URL, scroll position or history entry, and its unsaved preferences ask before reload or close;
// the Spatial instrument overlay fits every window width and keeps its viewport steady while readouts change; and
// the standalone simulation preview (web/preview.html) switches feeds with the keyboard.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

// Run the checks in `context` against `hosts.research` (the gateway origin). Each part opens and closes its own page.
export async function checkWorkspaceNavigation(context, hosts) {
  const page = await context.newPage();
  const workspace = hosts.research + "/workbench/?studio=scene#simulation";
  const dialog = page.getByRole("dialog",{name:"Settings",exact:true});
  const close = () => dialog.getByRole("button", {name:"Close",exact:true}).last().click();
  await page.goto(workspace);
  const name = page.getByLabel("Scene name", {exact:true});
  await name.waitFor();
  // The avatar sits in the top bar, so open its menu first; a click on Settings then must not move the scrolled page.
  await page.getByRole("button", {name:/^User menu/}).click();
  const open = () => page.locator("#user-menu").getByRole("button", {name:"Settings", exact:true}).dispatchEvent("click");
  // Mark the current history entry and scroll the page, so the checks below can tell whether either changed.
  const baseline = await page.evaluate(() => {
    history.replaceState({...history.state, testWorkspace:"spatial-navigation"},"",location.href);
    window.scrollTo(0, 360);
    return {url:location.href,scroll:scrollY,entries:history.length};
  });
  assert.ok(baseline.scroll > 0, "Exercise a genuinely scrolled workspace");
  // Settings opens as a dialog over the page; Back closes it and restores the same URL, scroll and history entry.
  // Forward and a reload reopen it, and closing it returns to the page URL.
  await open();
  await dialog.waitFor();
  await page.evaluate(() => history.back());
  await dialog.waitFor({state:"hidden"});
  assert.equal(page.url(),baseline.url);
  await page.waitForFunction(y => Math.abs(scrollY-y) < 2,baseline.scroll);
  assert.equal(await page.evaluate(() => history.state.testWorkspace),"spatial-navigation");
  assert.equal(await page.evaluate(() => history.length),baseline.entries+1);
  await page.goForward();
  await dialog.waitFor();
  await page.reload();
  await dialog.waitFor();
  await close();
  await dialog.waitFor({state:"hidden"});
  assert.equal(page.url(),baseline.url);
  // Legacy same-document links retain the active workspace and its query.
  await page.evaluate(() => {location.hash = "settings";});
  await dialog.waitFor();
  assert.equal(page.url(),baseline.url);
  // The shared select inside Settings is the themed listbox, keyboard-driven; Escape closes only the list.
  await dialog.getByRole("button",{name:"Site defaults"}).click();
  const recipe = dialog.getByRole("combobox",{name:/Default CPU recipe/});
  await recipe.focus();
  await recipe.press("ArrowDown");
  const options = dialog.getByRole("listbox");
  await options.waitFor();
  const menu = await options.evaluate(el => ({
    theme:getComputedStyle(el).backgroundColor,
    keyboard:el.contains(document.activeElement),
    native:el.tagName === "SELECT",
  }));
  assert.ok(menu.keyboard && !menu.native && menu.theme !== "rgba(0, 0, 0, 0)");
  await page.keyboard.press("Escape");
  await options.waitFor({state:"hidden"});
  assert.ok(await dialog.isVisible());
  // An unsaved preference (the time zone) makes a reload ask through the browser's unload prompt, and closing the
  // dialog asks to discard.
  await dialog.getByRole("button",{name:"Preferences"}).click();
  await dialog.getByRole("group",{name:"Time zone"}).getByRole("button",{pressed:false}).click();
  const unload = page.waitForEvent("dialog");
  await page.evaluate(() => {setTimeout(() => location.reload(), 0);});
  const prompt = await unload;
  assert.equal(prompt.type(),"beforeunload");
  await prompt.dismiss();
  await dialog.getByText("Unsaved changes",{exact:true}).waitFor();
  await close();
  await page.getByRole("alertdialog").getByRole("button",{name:"Discard changes"}).click();
  await dialog.waitFor({state:"hidden"});
  assert.equal(page.url(),baseline.url);
  await page.close();
  // A Settings deep link that carries a page query (view=metrics) closes onto the page that owns that view, Training.
  const direct = await context.newPage();
  await direct.goto(hosts.research + "/workbench/?view=metrics#settings");
  const deepSettings = direct.getByRole("dialog", {name:"Settings",exact:true});
  await deepSettings.getByRole("button",{name:"Close",exact:true}).last().click();
  await deepSettings.waitFor({state:"hidden"});
  assert.equal(new URL(direct.url()).search + new URL(direct.url()).hash, "?view=metrics#training");
  await direct.close();

  const spatial = await context.newPage();
  await spatial.goto(hosts.research + "/workbench/#spatial");
  // A desktop window under 1180 px steps the interface down to 15/16 (theme.css), so the 720 px instrument grid
  // needs a window of at least 893 px beside the 232 px sidebar.
  // At each width the instrument overlay fits without page or overlay scrollbars; at 890 px and below the panels
  // become a horizontally scrolling strip.
  for (const width of [1280, 900, 890, 768, 390]) {
    await spatial.setViewportSize({width, height:850});
    const overlay = spatial.locator(".flight-instruments");
    await overlay.waitFor();
    const strip = width <= 890;
    await overlay.locator(strip ? ".mobile-panels" : ".react-grid-layout").waitFor();
    await spatial.waitForFunction(strip => {
      const overlay = document.querySelector(".flight-instruments");
      const child = overlay?.firstElementChild;
      if (!child) return false;
      // CSS transitions on a resize settle within a few frames.
      return document.documentElement.scrollWidth === innerWidth &&
        overlay.scrollHeight <= overlay.clientHeight + 1 && overlay.scrollWidth <= overlay.clientWidth + 1 &&
        (strip ? getComputedStyle(child).display === "flex" && child.scrollWidth > child.clientWidth : true);
    },strip, {timeout:5000}).catch(async error => {
      const sizes = await overlay.evaluate(el => ({
        width: [el.clientWidth,el.scrollWidth],height:[el.clientHeight,el.scrollHeight],
        child:[el.firstElementChild?.clientWidth,el.firstElementChild?.scrollWidth],
      }));
      throw Error(`Spatial overlay at ${width}px: ${JSON.stringify(sizes)}`, {cause:error});
    });
  }
  await spatial.setViewportSize({width:1440,height:850});
  const overlay = spatial.locator(".flight-instruments");
  await overlay.locator(".react-grid-layout").waitFor();
  // Live readouts in the status bar wrap within a fixed height, so the 3D viewport never reflows as they change.
  const geometry = await spatial.locator(".spatial-statusbar .scene-foot").evaluate(async lane => {
    const statusbar = lane.closest(".spatial-statusbar");
    const badge = lane.firstElementChild;
    const initial = statusbar.offsetHeight;
    const text = document.createTextNode(" · " + "calibration coordinates ".repeat(15));
    badge.append(text);
    await new Promise(requestAnimationFrame);
    const expanded = statusbar.offsetHeight;
    text.remove();
    return [initial,expanded];
  });
  assert.equal(geometry[0],geometry[1],"Changing live readouts must not reflow the viewport");
  assert.equal(await overlay.evaluate(el=>getComputedStyle(el).overflowY),"hidden");
  // A saved layout taller than the window makes the overlay scroll instead of clipping panels.
  await spatial.evaluate(() => {
    const layout=JSON.parse(localStorage.getItem("dozo.layout.5"));
    layout.find(panel=>panel.i!=="scene").y=24;
    localStorage.setItem("dozo.layout.5",JSON.stringify(layout));
  });
  await spatial.reload();
  await spatial.waitForFunction(() => {
    const el=document.querySelector(".flight-instruments.scroll-windows");
    return el && getComputedStyle(el).overflowY==="auto" && el.scrollHeight > el.clientHeight;
  });
  await spatial.close();

  // The standalone simulation preview: a toggle group of feeds (no select), operable from the keyboard, that
  // records the chosen feed in the URL hash.
  const preview = await context.newPage();
  const previewUrl = hosts.research + "/index.html";
  await preview.route(previewUrl, r=>r.fulfill({contentType:"text/html",path:fileURLToPath(new URL("../../web/preview.html",import.meta.url))}));
  await preview.route("**/api/launch", r=>r.fulfill({json:{run:{state:"idle"},gpu:{message:"Fixture ready"}}}));
  await preview.goto(previewUrl);
  const feeds = preview.getByRole("group",{name:"Simulation feed",exact:true});
  const selected = feeds.getByRole("button",{pressed:true});
  await selected.waitFor();
  assert.equal(await preview.title(), "DOZO · Simulation");
  assert.match(await preview.locator("#subtitle").innerText(), /^(Isaac Sim|MuJoCo|RoboDojo cameras)/);
  assert.equal(await feeds.locator("select").count(),0);
  const previous = await selected.elementHandle();
  const next = feeds.getByRole("button",{pressed:false}).first();
  await next.focus(); await next.press("Enter");
  assert.equal(await previous.getAttribute("aria-pressed"),"false");
  await previous.dispose();
  assert.equal(await selected.count(),1);
  assert.ok(new URL(preview.url()).hash);
  await preview.close();
}
