import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signInFixture } from "./gateway-login.mjs";

const translation = JSON.parse(readFileSync(new URL("../../docs/handbook/labels.zh-CN.json",import.meta.url)));
const catalog = JSON.parse(readFileSync(new URL("../handbook/catalog.json",import.meta.url)));
const workspaceHeadings = lang => Array.from(
  readFileSync(new URL("../../docs/handbook/workspace."+lang+".md",import.meta.url),"utf8").matchAll(/^## (.+)$/gm),
  match => match[1]
);
const notificationTitle = workspaceHeadings("zh-CN")[workspaceHeadings("en").indexOf("Follow notifications")];
assert.ok(notificationTitle);
const installationDetails = /\/Users\/[^/\s]+\/|\/dev\/serial\/by-id\/usb-[^\s<"]+|https?:\/\/(?:10\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const {research} = JSON.parse(process.argv[2]);
async function checkOpenVLASetup(page, topicUrl) {
  await page.goto(topicUrl("training"));
  const setup = page.locator("article").getByRole("link", {name:/OpenVLA/}).first();
  assert.equal(new URL(await setup.getAttribute("href"), page.url()).href, topicUrl("openvla-finetune"));
  await setup.click();
  await page.locator("article pre").filter({hasText:"openvla_prepare --config"}).waitFor();
}
const browser = await chromium.launch({channel:"chrome"});
try {
  const context = await browser.newContext({viewport:{width:1450,height:900}});
  const api=context.request;
  for (const lang of ["en","zh-CN"]) {
    assert.equal((await api.get(research+"/workbench/handbook/"+lang+"/search.json")).status(),401);
    for (const {slug} of catalog) {
      const response=await api.get(research+"/docs/"+lang+"/"+slug+".html");
      assert.equal(response.status(),200,slug);
      const source=await response.text();
      assert.doesNotMatch(source, installationDetails, lang + '/' + slug);
      assert.match(source,/<article><h1>/);
      assert.match(source, /rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;base64,/);
      assert.doesNotMatch(source, /(?:#handbook|&amp;#x26;)/);
      if (slug === "assistant") assert.ok(source.includes('href="../en/ra-mark.html"'));
      if (slug === "start") assert.ok(source.includes('href="../'+lang+'/assistant.html"'));
    }
    const index=await api.get(research+"/docs/"+lang+"/search.json");
    assert.equal(index.status(),200);
    assert.doesNotMatch(await index.text(), installationDetails, lang + '/search.json');
  }
  const articleUrl=research+"/docs/en/workspace.html";
  const first=await api.get(articleUrl);
  assert.equal((await api.get(articleUrl,{headers:{"If-None-Match":first.headers().etag}})).status(),304);
  assert.equal((await api.get(research+"/docs/other/settings.json")).status(),404);
  assert.equal((await api.get(research+"/api/ra/settings")).status(),401);
  const jsFree=await browser.newContext({javaScriptEnabled:false});
  const plain=await jsFree.newPage();
  await plain.goto(research + "/docs/en/ra-mark.html");
  await plain.getByRole("heading", {level:1}).waitFor();
  assert.ok(await plain.locator("svg").count() >= 50);
  assert.equal(await plain.locator("script[src], link[href^=http]").count(), 0);
  await plain.goto(articleUrl);
  await plain.getByRole("heading",{name:"Accounts and settings",exact:true}).waitFor();
  for (const lang of ["en", "zh-CN"]) {
    await checkOpenVLASetup(plain, topic => research+"/docs/"+lang+"/"+topic+".html");
  }
  await jsFree.close();

  const page=await context.newPage(),errors=[],reads=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",r=>reads.push(new URL(r.url()).pathname));
  for (const lang of ["en","zh-CN"]) {
    const url=research+"/docs/"+lang+"/world-transfer.html";
    await page.goto(url);
    const article=page.locator("article");
    await article.getByRole("heading",{level:1}).waitFor();
    assert.ok(await article.getByRole("heading",{level:2}).count() >= 4);
    if (process.env.DOZO_HANDBOOK_SCREENSHOTS)
      await page.screenshot({path:join(process.env.DOZO_HANDBOOK_SCREENSHOTS,"world-transfer-guide-"+lang+".png")});
    for (const topic of ["scene-studio","physical-station","assistant"]) {
      const link=article.locator('a[href="../'+lang+'/'+topic+'.html"]').first();
      await link.click();
      await page.waitForURL(research+"/docs/"+lang+"/"+topic+".html");
      await page.locator("article h1").waitFor();
      await page.goBack();
    }
  }
  await page.goto(articleUrl);
  await page.getByRole("heading",{name:"Accounts and settings",exact:true}).waitFor();
  assert.ok(!reads.some(u=>u.startsWith("/api/")||u.endsWith("search.json")));
  await page.goto(research+"/docs/en/start.html");
  assert.equal(await page.locator("article img").count(),2);
  await page.getByRole("navigation",{name:"On this page"}).getByRole("link").first().click();
  assert.ok(new URL(page.url()).hash.length>1);
  await page.getByRole("searchbox").fill("checkpoint");
  await page.locator("#results a").first().click();
  assert.match(page.url(),/\/docs\/en\/.+\.html/);
  await page.getByRole("link",{name:translation.language,exact:true}).click();
  await page.getByRole("searchbox").fill(translation.searchExample);
  await page.locator("#results a").first().click();
  assert.match(page.url(),/\/docs\/zh-CN\/.+\.html/);
  await page.reload();
  await page.locator("article h1").waitFor();
  await page.setViewportSize({width:390,height:840});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  async function checkNotificationSearch(results) {
    await page.getByRole("searchbox").fill("notifications");
    const heading = results.getByRole("link",{name:"Follow notifications",exact:true});
    await heading.waitFor();
    const excerpts = await results.getByRole("link").allTextContents();
    assert.ok(excerpts.some(text=>/bell/i.test(text) && /notifications/i.test(text)), JSON.stringify(excerpts));
    for (const text of excerpts) {
      assert.doesNotMatch(text,/\*\*|`|---+\s*\|/);
      assert.ok(text.length <= 112, text);
    }
    await heading.click();
  }
  async function checkAnchor(title) {
    await page.getByRole("heading",{name:title,exact:true}).waitFor();
    await page.waitForFunction(name=>{
      const heading = document.querySelector("article :target");
      if (heading?.textContent !== name) return false;
      const rect = heading.getBoundingClientRect();
      return rect.top >= document.querySelector("header").getBoundingClientRect().bottom && rect.bottom <= innerHeight;
    },title,{timeout:5000});
  }
  for (const width of [390,1450]) {
    await page.setViewportSize({width,height:width===390?840:900});
    await page.goto(research+"/docs/en/start.html");
    await checkNotificationSearch(page.locator("#results"));
    await checkAnchor("Follow notifications");
    await page.getByRole("link",{name:translation.language,exact:true}).click();
    await checkAnchor(notificationTitle);
    await page.getByRole("link",{name:"English",exact:true}).click();
    await checkAnchor("Follow notifications");
  }
  await signInFixture(context,research);
  for (const lang of ["en", "zh-CN"]) {
    await checkOpenVLASetup(page, topic => research+"/workbench/?lang="+lang+"&topic="+topic+"#handbook");
    for (const slug of ["world-transfer", "world-learning"]) {
      const response = await api.get(research + "/workbench/handbook/" + lang + "/" + slug + ".json");
      assert.equal(response.status(), 200);
      assert.match((await response.json()).html, /DOZO_ROOT|\/opt\/dozo/);
    }
  }
  await page.goto(research+"/workbench/?lang=en&topic=workspace#handbook");
  await page.getByRole("region",{name:"User guide",exact:true}).locator("article").waitFor();
  await checkNotificationSearch(page.locator(".guide-index"));
  await page.locator(".guide-bar a[lang='zh-CN']").click();
  await page.locator(".guide-content").getByRole("heading",{name:notificationTitle,exact:true}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("section"),notificationTitle);
  await page.goto(research+"/workbench/#arena");
  await page.getByRole("link",{name:"User guide",exact:true}).first().click();
  await page.waitForURL("**/docs/en/arena-overview.html");
  assert.deepEqual(errors,[]);
  console.log("Public bilingual documentation, signed-in operator edition, ETags, static content without JavaScript, search, anchors and phone layout passed.");
} finally {await browser.close();}
