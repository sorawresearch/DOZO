// Exercise the shipped VLA, sweep and RSI line submitters over an HTTP connection cut after its 202 headers.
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
const headers = [];
const jobs = new Map();
let mode = "truncated";
// Each endpoint's run ID prefix, and an ID another endpoint would acknowledge: a valid ID of the wrong kind.
const endpoints = {
  "/api/training/vla/runs": {prefix: "vla-", wrong: "train-" + "a".repeat(32)},
  "/api/studies/sweeps": {prefix: "study-sweep-", wrong: "study-run-" + "b".repeat(32)},
  "/api/rsi/lines": {prefix: "rsi-line-", wrong: "vla-" + "a".repeat(32)},
};
const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, cacheDir,
  server: { host: "127.0.0.1", port: 0, hmr: false }, logLevel: "error",
  optimizeDeps: { include: ["react", "react-dom/client"] },
  plugins: [{ name: "submission-gateway", configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      const endpoint = endpoints[req.url];
      if (!endpoint || req.method !== "POST") return next();
      let body = "";
      for await (const chunk of req) body += chunk;
      const {request_id: key} = JSON.parse(body);
      assert.match(key, /^[a-f0-9]{32}$/);
      received.push(key);
      headers.push(req.headers);
      if (!jobs.has(key)) jobs.set(key, endpoint.prefix + randomBytes(16).toString("hex"));
      res.setHeader("Content-Type", "application/json");
      if (mode === "truncated") {
        res.writeHead(202, {"Content-Length": 256});
        res.flushHeaders();
        res.write('{"id":');
        setTimeout(() => res.destroy(), 30);
        return;
      }
      res.writeHead(202);
      res.end(JSON.stringify(mode === "no-id" ? {} : mode === "wrong-id" ? {id: endpoint.wrong} : {id: jobs.get(key)}));
    });
  }}],
});

let browser;
try {
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({channel: "chrome"});
  for (const [kind, plainHttpCrypto] of [["vla", false], ["vla", true], ["sweep", false], ["sweep", true]]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    if (plainHttpCrypto) await page.addInitScript(() => Object.defineProperty(crypto, "subtle", {value: undefined}));
    await page.route("**/submission-fixture", route => route.fulfill({contentType: "text/html", body: `
      <button id="submit" disabled>Run VLA</button><output></output>
      <script>window.dozoSite={ui:{request_timeout_ms:10000,action_timeout_ms:10000,library_poll_ms:60000}}</script>
      <script type="module">
        import {submitVlaRun} from "/src/research/VlaLaunch.tsx";
        import {createSweep} from "/src/research/studies/api.ts";
        const button=document.querySelector("button"), output=document.querySelector("output");
        button.disabled=false;
        button.onclick=async()=>{
          output.textContent="";
          try {
            const result = "${kind}" === "sweep"
              ? await createSweep("study-config", {study_id:"coin-flip",phase:"pilot",vary:{seed:[1,2]}})
              : await submitVlaRun({kind:"finetune",recipe:"fixture"},{settings:"a",vla:"b"});
            output.textContent = result.id;
          }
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
    if (kind === "sweep") {
      assert.equal(headers.at(-1)["x-dozo-study-config"], "study-config");
      assert.match(jobs.get(firstKey), /^study-sweep-/);
    }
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

  // An RSI line uses the same submitter under its own prefix: a VLA ID does not acknowledge it.
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  await page.route("**/rsi-submission-fixture", route => route.fulfill({contentType: "text/html", body: `
    <button id="submit" disabled>Start line</button><output></output>
    <script>window.dozoSite={ui:{request_timeout_ms:10000,action_timeout_ms:10000,library_poll_ms:60000}}</script>
    <script type="module">
      import {createLine} from "/src/research/rsi/api.ts";
      const button=document.querySelector("button"), output=document.querySelector("output");
      button.disabled=false;
      button.onclick=async()=>{
        output.textContent="";
        try { output.textContent=(await createLine({plugin:"example",title:"Fixture",params:{},credit:"outcome",
          proposer:"single_rule",gate:"paired_fixed",gate_params:{gain_margin:0.05},approval:"editor",generations:2,
          seed:0,stream_key:0},"rsi-config-revision")).id; }
        catch { output.textContent="unacknowledged"; }
      };
    </script>`}));
  const before = jobs.size;
  await page.goto(origin + "rsi-submission-fixture");
  async function start(outcome) {
    mode = outcome;
    await page.click("#submit");
    await page.waitForFunction(() => Boolean(document.querySelector("output").textContent));
    return page.locator("output").textContent();
  }
  assert.equal(await start("truncated"), "unacknowledged");
  const lineKey = received.at(-1);
  assert.equal(headers.at(-1)["x-workcell-action"], "rsi");
  assert.equal(headers.at(-1)["x-dozo-rsi-config"], "rsi-config-revision");
  for (const outcome of ["no-id", "wrong-id"]) {
    await page.reload();
    assert.equal(await start(outcome), "unacknowledged");
    assert.equal(received.at(-1), lineKey);
  }
  await page.reload();
  const line = await start("ack");
  assert.match(line, /^rsi-line-[a-f0-9]{32}$/);
  assert.equal(line, jobs.get(lineKey));
  assert.equal(received.at(-1), lineKey);
  await page.reload();
  assert.equal(await start("ack"), jobs.get(received.at(-1)));
  assert.notEqual(received.at(-1), lineKey);
  assert.equal(jobs.size, before + 2);
  await page.close();
  console.log("VLA and sweep submissions preserved their keys across truncated and invalid responses and reloads. An acknowledged repeat created a new job.");
  console.log("RSI line submission kept its key until an rsi-line- ID acknowledged it; a VLA ID did not.");
} finally {
  await browser?.close();
  await vite.close();
  await rm(cacheDir, {recursive: true, force: true});
}
