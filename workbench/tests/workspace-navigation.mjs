import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

export async function checkWorkspaceNavigation(context, hosts) {
  const page = await context.newPage();
  const workspace = hosts.research + "/workbench/?studio=scene#simulation";
  const dialog = page.getByRole("dialog",{name:"Settings",exact:true});
  const close = () => dialog.getByRole("button", {name:"Close",exact:true}).last().click();
  const open = () => page.getByRole("button",{name:"Settings",exact:true}).click();
  await page.goto(workspace);
  const name = page.getByLabel("Scene name", {exact:true});
  await name.waitFor();
  const baseline = await page.evaluate(() => {
    history.replaceState({...history.state, testWorkspace:"spatial-navigation"},"",location.href);
    window.scrollTo(0, 360);
    return {url:location.href,scroll:scrollY,entries:history.length};
  });
  assert.ok(baseline.scroll > 0, "Exercise a genuinely scrolled workspace");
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
  await dialog.getByRole("button",{name:"Research defaults"}).click();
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
  await dialog.getByRole("button",{name:"Preferences"}).click();
  await dialog.getByRole("switch").first().click();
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
  await spatial.evaluate(() => {
    const layout=JSON.parse(localStorage.getItem("dozo.layout.4"));
    layout.find(panel=>panel.i!=="scene").y=24;
    localStorage.setItem("dozo.layout.4",JSON.stringify(layout));
  });
  await spatial.reload();
  await spatial.waitForFunction(() => {
    const el=document.querySelector(".flight-instruments.scroll-windows");
    return el && getComputedStyle(el).overflowY==="auto" && el.scrollHeight > el.clientHeight;
  });
  await spatial.close();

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
