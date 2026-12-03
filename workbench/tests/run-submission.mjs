// Exercise the shipped VLA submitter over an HTTP connection cut after its 202 headers.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const cacheDir = await mkdtemp(join(tmpdir(), "dozo-submit-"));
const received = [];
const jobs = new Map();
let mode = "truncated";
const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, cacheDir,
  server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error",
  optimizeDeps: { include: ["react", "react-dom/client"] },
  plugins: [{ name: "submission-gateway", configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      if (req.url !== "/api/training/vla/runs" || req.method !== "POST") return next();
      let body = "";
      for await (const chunk of req) body += chunk;
      const {request_id: key} = JSON.parse(body);
      assert.match(key, /^[a-f0-9]{32}$/);
      received.push(key);
      if (!jobs.has(key)) jobs.set(key, "vla-" + randomBytes(16).toString("hex"));
      res.setHeader("Content-Type", "application/json");
      if (mode === "truncated") {
        res.writeHead(202, {"Content-Length": 256});
        res.flushHeaders();
        res.write('{"id":');
        setTimeout(() => res.destroy(), 30);
        return;
      }
      res.writeHead(202);
      res.end(JSON.stringify(mode === "no-id" ? {} : mode === "wrong-id" ? {id: "train-" + "a".repeat(32)} : {id: jobs.get(key)}));
    });
  }}],
});

let browser;
try {
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({channel: "chrome"});
  for (const plainHttpCrypto of [false, true]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    if (plainHttpCrypto) await page.addInitScript(() => Object.defineProperty(crypto, "subtle", {value: undefined}));
    await page.route("**/submission-fixture", route => route.fulfill({contentType: "text/html", body: `
      <button id="submit" disabled>Run VLA</button><output></output>
      <script>window.dozoSite={ui:{request_timeout_ms:10000,action_timeout_ms:10000,library_poll_ms:60000}}</script>
      <script type="module">
        import {submitVlaRun} from "/src/research/VlaLaunch.tsx";
        const button=document.querySelector("button"), output=document.querySelector("output");
        button.disabled=false;
        button.onclick=async()=>{
          output.textContent="";
          try { output.textContent=(await submitVlaRun({kind:"finetune",recipe:"fixture"},{settings:"a",vla:"b"})).id; }
          catch { output.textContent="unacknowledged"; }
        };
      </script>`}));
    const initialCount = jobs.size;
    await page.goto(origin + "submission-fixture");
    async function launch(outcome) {
      mode = outcome;
      await page.click("#submit");
      await page.waitForFunction(() => Boolean(document.querySelector("output").textContent));
      return page.locator("output").textContent();
    }
    assert.equal(await launch("truncated"), "unacknowledged");
    const firstKey = received.at(-1);
    assert.equal(jobs.size, initialCount + 1);
    for (const outcome of ["no-id", "wrong-id"]) {
      await page.reload();
      assert.equal(await launch(outcome), "unacknowledged");
      assert.equal(received.at(-1), firstKey);
    }
    await page.reload();
    assert.equal(await launch("ack"), jobs.get(firstKey));
    assert.equal(received.at(-1), firstKey);
    assert.equal(jobs.size, initialCount + 1);
    await page.reload();
    const repeat = await launch("ack");
    assert.notEqual(received.at(-1), firstKey);
    assert.equal(repeat, jobs.get(received.at(-1)));
    assert.equal(jobs.size, initialCount + 2);
    await page.close();
  }
  console.log("VLA submission preserved its key across truncated and invalid 202 responses and reloads; an acknowledged repeat created a new job.");
} finally {
  await browser?.close();
  await vite.close();
  await rm(cacheDir, {recursive: true, force: true});
}
