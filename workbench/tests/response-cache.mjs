// Exercise the production module with a controlled transport, including overlapping
// requests and JSON that a browser can decode but should not retain.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

globalThis.location = new URL("http://127.0.0.1:8765/workbench/");
globalThis.window = new EventTarget();
window.dozoSite = {
  ui: {catalog_poll_ms:60000, request_timeout_ms: 10000, report_concurrency:2, catalog_preview_ms:30000, response_cache_entries: 2, response_cache_bytes: 20, response_cache_item_bytes: 15},
};
const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false, appType: "custom", server: {middlewareMode: true, hmr: false},
});
const realFetch = globalThis.fetch;
const calls = [];
globalThis.fetch = (url, options) => new Promise(resolve => calls.push({url, options, resolve}));
function jsonResponse(value, headers = {}) {
  const body = JSON.stringify(value);
  return new Response(body, {headers: {ETag: '"v1"', "Content-Length": String(Buffer.byteLength(body)), ...headers}});
}
const validator = () => calls.at(-1).options.headers?.["If-None-Match"];
const rejected = (promise, type) => assert.rejects(promise, {name: type});
try {
  const {readSnapshot, clearResponseCache, previewCatalog, watchMonitorReads} = await server.ssrLoadModule("/src/responseCache.ts");
  const path = "/api/training/vla";
  const first = new AbortController();
  const other = new AbortController();
  const a = readSnapshot(path, first.signal);
  const b = readSnapshot(location.origin + path + "#page", other.signal);
  assert.equal(calls.length, 1, "absolute and relative forms share one request");
  first.abort();
  await rejected(a, "AbortError");
  assert.equal(calls[0].options.signal.aborted, false, "the second reader still needs its response");
  calls.at(-1).resolve(jsonResponse({run: 1}));
  assert.deepEqual(await b, {run: 1});
  const allowed = readSnapshot(path);
  assert.equal(validator(), '"v1"');
  calls.at(-1).resolve(new Response(null, {status: 304}));
  assert.deepEqual(await allowed, {run: 1});

  const denied = readSnapshot(path);
  calls.at(-1).resolve(new Response('{"error":"Access denied"}', {status: 403}));
  await assert.rejects(denied, {httpStatus: 403});
  const retried = readSnapshot(path);
  assert.equal(validator(), undefined, "an access denial discards previously allowed data");
  calls.at(-1).resolve(jsonResponse([1]));
  await retried;

  const departing = new AbortController();
  const previous = readSnapshot(path, departing.signal);
  const abandoned = calls.at(-1);
  departing.abort();
  await rejected(previous, "AbortError");
  assert.equal(abandoned.options.signal.aborted, true);
  const remount = readSnapshot(path);
  assert.notEqual(calls.at(-1), abandoned, "a new reader gets a new active transport");
  abandoned.resolve(jsonResponse([9]));
  calls.at(-1).resolve(jsonResponse([2]));
  assert.deepEqual(await remount, [2]);

  const oldSession = readSnapshot(path);
  const old = calls.at(-1);
  window.dispatchEvent(new Event("dozo:session-changed"));
  assert.equal(old.options.signal.aborted, true);
  // A delayed response from the previous workspace cannot populate the new cache.
  const currentSession = readSnapshot(path);
  assert.equal(validator(), undefined);
  old.resolve(jsonResponse(["prior"]));
  await rejected(oldSession, "AbortError");
  calls.at(-1).resolve(jsonResponse(["current"]));
  assert.deepEqual(await currentSession, ["current"]);

  async function store(key, response, expected) {
    const record = readSnapshot(key);
    assert.equal(validator(), expected);
    calls.at(-1).resolve(response);
    return record;
  }

  clearResponseCache();
  {
    // A malformed response from an installed publisher cannot replace the last
    // verified observation. Notify once for the shared HTTP read, including 304s.
    window.dozoSite.ui.response_cache_item_bytes = 2048;
    window.dozoSite.ui.response_cache_bytes = 2048;
    const monitorEvents = [];
    const stopMonitor = watchMonitorReads(read => monitorEvents.push(read));
    const monitor = "/api/monitor";
    const samplePacket = {updated_unix_s:1234, camera:{online:true}, arms:{arm_A:{online:true},arm_B:{online:false}}};
    const one = readSnapshot(monitor), two = readSnapshot(monitor);
    calls.at(-1).resolve(jsonResponse(samplePacket));
    assert.deepEqual(await one, await two);
    assert.equal(monitorEvents.length, 1);
    for (const invalid of [new Response("{"), jsonResponse({...samplePacket, camera:{}}), jsonResponse({...samplePacket, arms:{}})]) {
      const next = readSnapshot(monitor);
      calls.at(-1).resolve(invalid);
      await assert.rejects(next, /incomplete monitor reading/);
    }
    const unchanged = await store(monitor, new Response(null, {status:304}), '"v1"');
    assert.deepEqual(unchanged, samplePacket);
    const revoked = readSnapshot(monitor);
    calls.at(-1).resolve(new Response(null, {status:403}));
    await assert.rejects(revoked, {httpStatus:403});
    const controller = new AbortController();
    const cancelled = readSnapshot(monitor, controller.signal);
    assert.equal(validator(), undefined);
    controller.abort();
    calls.at(-1).resolve(jsonResponse(samplePacket));
    await rejected(cancelled, "AbortError");
    assert.deepEqual(monitorEvents.map(read=>read.outcome), ["sample","temporary","temporary","temporary","sample","unavailable"]);
    assert.ok(monitorEvents.every(read=>Number.isFinite(read.startedAt)));
    stopMonitor();
    window.dozoSite.ui.response_cache_item_bytes = 15;
    window.dozoSite.ui.response_cache_bytes = 20;
    clearResponseCache();
  }
  const packets = ["big value over limit", "unmeasured", "compressed"];
  for (const value of packets) {
    const key = path + "?packet=" + value;
    const response = value.startsWith("big") ? jsonResponse(value)
      : new Response(JSON.stringify(value), {headers: value === "compressed"
        ? {ETag: '"v1"', "Content-Encoding": "gzip", "Content-Length": "10"}
        : {ETag: '"v1"'}});
    assert.equal(await store(key, response, undefined), value);
    await store(key, jsonResponse(1), undefined);
  }

  clearResponseCache();
  // The browser exposes decoded text with the compressed wire length.
  const gzip = value => jsonResponse(value, { "Content-Encoding": "gzip", "Content-Length": "4" });
  await store("/api/arena", gzip("small"), undefined);
  assert.equal(previewCatalog("/api/arena").data, "small");
  await store("/api/arena", gzip("small"), '"v1"');
  await store("/api/studies/catalog", gzip("é".repeat(8)), undefined);
  assert.equal(previewCatalog("/api/studies/catalog"), null, "decoded UTF-8 exceeds the byte limit");
  clearResponseCache();
  const manifest = "/api/data/versions/v1/manifest";
  const versions = "/api/data/versions";
  window.dozoSite.ui.response_cache_item_bytes = window.dozoSite.ui.response_cache_bytes = 128;
  await store(manifest, jsonResponse(1), undefined);
  assert.equal(previewCatalog(manifest), null, "a bookmark alone cannot authorize the preview");
  await store(versions, jsonResponse({versions: [{id:"v1"}]}), undefined);
  assert.equal(previewCatalog(manifest).data, 1);
  assert.equal(previewCatalog("/api/data/versions/v1/annotations"), null);
  await store(versions, jsonResponse({versions: []}), '"v1"');
  assert.equal(previewCatalog(manifest), null, "a removed version loses its preview");
  window.dozoSite.ui.response_cache_item_bytes = 15;
  window.dozoSite.ui.response_cache_bytes = 20;
  clearResponseCache();
  const keys = ["a", "b", "c"].map(id => path + "?id=" + id);
  const sample = "12345678"; // 10 bytes of JSON.
  await store(keys[0], jsonResponse(sample), undefined);
  await store(keys[1], jsonResponse(sample), undefined);
  const late = readSnapshot(keys[0]);
  const delayed = calls.at(-1);
  await store(keys[2], jsonResponse(sample + "!"), undefined); // Evicts a and b by size.
  delayed.resolve(new Response(null, {status: 304}));
  assert.equal(await late, sample);
  await store(keys[0], jsonResponse(1), undefined); // A late 304 must not resurrect an evicted entry.
  await store(keys[1], jsonResponse(1), undefined); // Exceeds the entry count.
  await store(keys[2], jsonResponse(1), undefined);

  window.dispatchEvent(new Event("pagehide"));
  await store(keys[2], jsonResponse(1), undefined);
  clearResponseCache();
  const registry = path + "?view=registry";
  await store(registry, jsonResponse(1), undefined);
  assert.equal(previewCatalog(registry).data, 1);
  assert.equal(previewCatalog(path), null, "full live readiness must be checked by the authority");
  const {readInterval, withoutReadiness, relatedWrite, sameReading} = await server.ssrLoadModule("/src/catalogReads.ts");
  assert.equal(readInterval(registry,{runs:[{state:"completed"}]},2500),60000);
  assert.equal(readInterval(registry,{runs:[{state:"running"}]},2500),2500);
  assert.equal(readInterval("/api/monitor",{},650),650);
  assert.equal(relatedWrite(registry,"/api/ra/settings"),false);
  assert.equal(relatedWrite(registry,"/api/admin/directory"),true);
  const unrelated = new Event("dozo:catalog-write");
  unrelated.detail = "/api/ra/settings";
  window.dispatchEvent(unrelated);
  assert.equal(previewCatalog(registry).data,1,"assistant preferences do not invalidate checkpoint navigation");
  const record = {runs:[{id:"historical"}],recipes:[{readiness:{ready:true}}],execution:{devices:[1]},readiness:{ready:true},operator:true};
  const unavailable = withoutReadiness(path,record);
  assert.equal(unavailable.runs,record.runs);
  assert.equal(unavailable.operator,false);
  assert.equal(unavailable.readiness.ready,false);
  assert.equal(unavailable.recipes[0].readiness.ready,false);
  assert.equal(unavailable.execution,undefined);
  assert.equal(withoutReadiness(registry,record), record);
  const failure = readSnapshot(registry);
  calls.at(-1).resolve(new Response("Unavailable", {status:503}));
  await assert.rejects(failure);
  assert.equal(previewCatalog(registry).data, 1);
  const resolving = readSnapshot(registry);
  const beforeMutation = calls.at(-1);
  window.dispatchEvent(new Event("dozo:catalog-write"));
  assert.equal(previewCatalog(registry), null);
  beforeMutation.resolve(jsonResponse(2));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.notEqual(calls.at(-1), beforeMutation);
  assert.equal(validator(), undefined);
  calls.at(-1).resolve(jsonResponse(3));
  assert.equal(await resolving, 3, "a pre-write read cannot overwrite the updated record");
  assert.equal(beforeMutation.options.signal, calls.at(-1).options.signal,
    "a write must not restart the timeout for an ongoing read");
  const stalled = readSnapshot(registry);
  const stream = new ReadableStream({start() { /* The server never finishes this body. */ }});
  calls.at(-1).resolve(new Response(stream, {status:403}));
  await assert.rejects(stalled, {httpStatus:403});
  assert.equal(previewCatalog(registry), null, "denial headers revoke the preview without waiting for a body");
  await store(registry, jsonResponse(4), undefined);
  const corrupted = readSnapshot(registry);
  calls.at(-1).resolve(new Response("{"));
  await assert.rejects(corrupted, SyntaxError);
  assert.equal(previewCatalog(registry), null, "invalid JSON cannot preserve an older authorized snapshot");
  await store(registry, jsonResponse(5), undefined);
  const broken = readSnapshot(registry);
  let body;
  calls.at(-1).resolve(new Response(new ReadableStream({start(controller) { body = controller; }})));
  body.enqueue(new TextEncoder().encode('{"partial":'));
  body.error(new Error("Connection reset while reading bytes"));
  await assert.rejects(broken, TypeError);
  assert.equal(previewCatalog(registry).data, 5, "a partial network body keeps the last complete snapshot");
  await store(registry, jsonResponse(5), '"v1"');

  const changed = () => window.dispatchEvent(new Event("dozo:catalog-write"));
  const nextTurn = () => new Promise(resolve => setTimeout(resolve, 0));
  for (const status of [403, 404, 503]) {
    const pending = readSnapshot(registry);
    const previous = calls.at(-1);
    changed();
    previous.resolve(new Response(null, {status}));
    await nextTurn();
    assert.notEqual(calls.at(-1), previous, `pre-write ${status} needs the new generation`);
    assert.equal(validator(), undefined);
    assert.equal(previewCatalog(registry), null);
    assert.equal(previous.options.signal, calls.at(-1).options.signal);
    calls.at(-1).resolve(jsonResponse(5));
    assert.equal(await pending, 5);
  }

  const invalidSession = readSnapshot(registry);
  const unauthorized = calls.at(-1);
  changed();
  unauthorized.resolve(new Response(null, {status:401}));
  await assert.rejects(invalidSession, {httpStatus:401});
  assert.equal(calls.at(-1), unauthorized, "a signed-out session must not start a catch-up read");
  assert.equal(previewCatalog(registry), null);
  await store(registry, jsonResponse(5), undefined);

  const revoked = readSnapshot(registry);
  changed();
  calls.at(-1).resolve(new Response(null, {status:503}));
  await nextTurn();
  calls.at(-1).resolve(new Response(null, {status:403}));
  await assert.rejects(revoked, {httpStatus:403});
  assert.equal(previewCatalog(registry), null, "an authoritative access denial removes the preview");
  await store(registry, jsonResponse(5), undefined);

  const evolving = readSnapshot(registry);
  const firstGeneration = calls.at(-1);
  // The write can arrive after headers, but before the error payload is delivered.
  let slow;
  firstGeneration.resolve(new Response(new ReadableStream({start(controller) {slow = controller;}}), {status:503}));
  await nextTurn();
  changed();
  slow.close();
  await nextTurn();
  const catchUp = calls.at(-1);
  assert.notEqual(catchUp, firstGeneration);
  changed();
  catchUp.resolve(jsonResponse(0));
  await assert.rejects(evolving, TypeError);
  assert.equal(calls.at(-1), catchUp, "sustained writes cannot start an immediate request loop");
  assert.equal(previewCatalog(registry), null);
  await store(registry, jsonResponse(5), undefined);
  const oldNow = Date.now;
  try {
    Date.now = () => oldNow() + window.dozoSite.ui.catalog_preview_ms + 1;
    assert.equal(previewCatalog(registry), null, "expired catalog previews cannot seed another view");
  } finally { Date.now = oldNow; }
  window.dispatchEvent(new Event("dozo:session-changed"));
  assert.equal(previewCatalog(registry), null);
  const reportPath = n => "/api/training/vla/runs/vla-" + n.toString(16).padStart(32,"0");
  const initialCount = calls.length;
  const firstReport = readSnapshot(reportPath(1));
  const secondReport = readSnapshot(reportPath(2));
  const leavePage = new AbortController();
  const skippedReport = readSnapshot(reportPath(3), leavePage.signal);
  const lastReport = readSnapshot(reportPath(4));
  assert.equal(calls.length, initialCount + 2);
  leavePage.abort();
  await rejected(skippedReport, "AbortError");
  const stillNavigable = readSnapshot(registry);
  assert.ok(calls.at(-1).url.endsWith(registry));
  calls.at(-1).resolve(jsonResponse(1));
  await stillNavigable;
  calls[initialCount].resolve(jsonResponse(1));
  calls[initialCount + 1].resolve(jsonResponse(2));
  await Promise.all([firstReport, secondReport]);
  assert.ok(calls.at(-1).url.endsWith(reportPath(4)));
  assert.equal(calls.length, initialCount + 4, "leaving the view cancels unsent report reads");
  calls.at(-1).resolve(jsonResponse(4));
  assert.equal(await lastReport, 4);
  assert.ok(sameReading({values:[0, false, null], label:"Experiment"}, {label:"Experiment", values:[0, false, null]}));
  assert.equal(sameReading({values:[1]}, {values:[0]}), false);
  assert.equal(sameReading({values:[1]}, {values:[]}), false);
  assert.equal(sameReading([], {}), false);
  const priorRun = {id:"previous"};
  const heldLaunch = withoutReadiness("/api/launch", {run:priorRun, operator:true, can_record_workcell:true, gpu:{ready:true}});
  assert.strictEqual(heldLaunch.run, priorRun);
  assert.equal(heldLaunch.gpu.ready || heldLaunch.operator || heldLaunch.can_record_workcell, false);
  const {readStockGeometry} = await server.ssrLoadModule("/src/spatial/stockGeometry.ts");
  const items = new Map();
  let quota = false;
  Object.defineProperty(globalThis,"sessionStorage",{configurable:true,value:{
    get length(){return items.size;}, key(i){return [...items.keys()][i];},
    getItem(k){return items.get(k)??null;}, removeItem(k){items.delete(k);},
    setItem(k,v){if (quota) throw Error("quota"); items.set(k,v);},
  }});
  const geometry = "/workbench/model/link1.stl", signal = new AbortController().signal;
  let stockBody = "first geometry", stockTag = '"first"', deny = false, offline = false, wrong304=false;
  const fileRequests = [];
  globalThis.fetch = async (_url,options)=>{
    if (offline) throw new TypeError("Offline");
    const tag=options.headers?.["If-None-Match"];
    fileRequests.push(tag);
    return deny ? new Response(null,{status:403}) : tag===stockTag ? new Response(null,{status:304,headers:{ETag:wrong304 ? '"changed"' : stockTag}}) :
      new Response(stockBody,{headers:{ETag:stockTag}});
  };
  const getFile = async scope=>new TextDecoder().decode(await readStockGeometry(geometry,scope,signal));
  const reloadTab = ()=>window.dispatchEvent(new Event("pagehide"));
  assert.equal(await getFile("member/workspaceA/session1"),stockBody);
  assert.equal(await getFile("member/workspaceA/session1"),stockBody);
  assert.equal(fileRequests.length,1);
  reloadTab();
  assert.equal(await getFile("member/workspaceA/session1"),stockBody);
  assert.equal(fileRequests.at(-1),stockTag,"F5 must present the saved ETag before decoding cached bytes");
  reloadTab();
  const [storedKey,storedValue]=[...items][0];
  const damaged=JSON.parse(storedValue);
  damaged.bytes=btoa("wrong geometry");
  assert.equal(atob(damaged.bytes).length,damaged.size);
  items.set(storedKey,JSON.stringify(damaged));
  assert.equal(await getFile("member/workspaceA/session1"),stockBody);
  assert.deepEqual(fileRequests.slice(-2),[stockTag,undefined],"Corrupt local bytes must be replaced even when the gateway confirms its ETag");
  reloadTab();wrong304=true;
  assert.equal(await getFile("member/workspaceA/session1"),stockBody);
  assert.deepEqual(fileRequests.slice(-2),[stockTag,undefined],"The validator on a 304 must match the one we requested");
  wrong304=false;reloadTab();
  offline=true;
  await assert.rejects(getFile("member/workspaceA/session1"),/Offline/);
  offline=false; stockBody="new geometry"; stockTag='"replacement"';
  assert.equal(await getFile("member/workspaceA/session1"),stockBody);
  assert.equal(fileRequests.at(-1),'"first"');
  reloadTab();
  assert.equal(await getFile("member/workspaceB/session1"),stockBody);
  assert.equal(fileRequests.at(-1),undefined,"A second workspace must perform its own authorized read");
  reloadTab();
  assert.equal(await getFile("other/workspaceB/session2"),stockBody);
  assert.equal(fileRequests.at(-1),undefined);
  reloadTab(); deny=true;
  await assert.rejects(getFile("other/workspaceB/session2"),/403/);
  assert.equal(items.size,0);
  deny=false; quota=true;
  assert.equal(await getFile("other/workspaceB/session2"),stockBody);
  assert.equal(items.size,0,"Storage failure should not hide the authorized mesh");
  window.dispatchEvent(new Event("dozo:session-changed"));
  assert.equal(await getFile("other/workspaceB/session2"),stockBody);
  assert.equal(fileRequests.at(-1),undefined);
  console.log("Response cache passed sharing, cancellation, ETag, session isolation and memory limit checks.");
} finally {
  globalThis.fetch = realFetch;
  await server.close();
}
