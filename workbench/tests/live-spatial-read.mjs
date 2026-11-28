// A read-only check against an installed gateway. Use an authorized browser storage state.
// No monitor, training or hardware response is synthesized. One table read is delayed
// inside the test browser after the gateway sends its headers, until the app's own deadline.
// --tables-all covers multiple independent catalogs and session recovery. --nav-only
// measures camera and network behavior. --expect-view-retention checks the fixed release.
import assert from "node:assert/strict";
import {createHash, X509Certificate} from "node:crypto";
import {readFile} from "node:fs/promises";
import {connect} from "node:tls";
import {chromium} from "playwright-core";

const [origin, stateFile, caFile] = process.argv.slice(2);
if (!origin || !stateFile || !caFile) throw Error("Usage: node live-spatial-read.mjs HTTPS_ORIGIN PRIVATE_STORAGE_STATE CA_CERTIFICATE");
const url = new URL(origin);
assert.equal(url.protocol,"https:");
const ca = await readFile(caFile);
const publicKey = await new Promise((resolve,reject) => {
  const socket = connect({host:url.hostname, port:Number(url.port||443), ca, rejectUnauthorized:true}, () => {
    const key = new X509Certificate(socket.getPeerCertificate().raw).publicKey;
    resolve(createHash("sha256").update(key.export({type:"spki", format:"der"})).digest("base64"));
    socket.end();
  });
  socket.on("error",reject);
});
const browser = await chromium.launch({channel:"chrome",args:["--enable-unsafe-swiftshader","--use-angle=swiftshader",
  "--ignore-certificate-errors-spki-list=" + publicKey]});
const result = {at:new Date().toISOString(),origin:url.origin,browser:browser.version(),workcell:{},tableTimeout:{},errors:[]};
try {
  const context = await browser.newContext({storageState:stateFile, viewport:{width:1440,height:960}});
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const monitor = [], assets = [], transfers = new Map();
  let phase = "open";
  const network=await context.newCDPSession(page);
  await network.send("Network.enable");
  network.on("Network.requestWillBeSent", e=>{
    const address=new URL(e.request.url);
    if (address.origin !== url.origin) return;
    const kind = address.pathname.startsWith("/workbench/model/") ? "mesh" : address.pathname==="/api/cloud.ply" ? "cloud" : "";
    if (kind) transfers.set(e.requestId,{phase,kind,cached:false,bytes:null,decodedBodyBytes:0,status:null,wireStatus:null});
  });
  network.on("Network.requestServedFromCache",e=>{const r=transfers.get(e.requestId); if (r) r.cached=true;});
  network.on("Network.responseReceived",e=>{
    const r=transfers.get(e.requestId);
    if (r) {r.cached ||= !!e.response.fromDiskCache; r.status=e.response.status;}
  });
  network.on("Network.responseReceivedExtraInfo",e=>{const r=transfers.get(e.requestId); if (r) r.wireStatus=e.statusCode;});
  network.on("Network.dataReceived",e=>{const r=transfers.get(e.requestId); if (r) r.decodedBodyBytes+=e.dataLength;});
  network.on("Network.loadingFinished",e=>{const r=transfers.get(e.requestId); if (r) r.bytes=e.encodedDataLength;});
  const nav = title => page.locator("a.nav-link[title='"+title+"']").first().click();
  page.on("response", async response => {
    const {pathname,origin:source} = new URL(response.url());
    if (source !== url.origin) return;
    if (/^\/workbench\/model\/|^\/api\/cloud\.ply$/.test(pathname)) assets.push(pathname);
    if (pathname !== "/api/monitor") return;
    const observation = {status:response.status(),at:Date.now()};
    if (response.ok()) {
      const data = await response.json().catch(()=>null);
      if (data) Object.assign(observation,{stamp:data.updated_unix_s,cloud:data.scene?.cloud_stamp,
        depthOnline:data.camera?.online, arms:[data.arms?.arm_A?.online,data.arms?.arm_B?.online]});
    }
    monitor.push(observation);
  });
  page.on("pageerror",e=>result.errors.push(e.name));
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.delayedTable = {path:null,remaining:0,reads:[],successAfter:false};
    window.fetch = async (input,init) => {
      const path = new URL(input instanceof Request ? input.url : input,location.href).pathname;
      const gate = window.delayedTable;
      const res = await original(input,init);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (path !== gate.path || !signal || !(res.ok || res.status === 304)) return res;
      if (!gate.remaining) {
        if (gate.reads.length && gate.reads.every(r => r.reason)) gate.successAfter = true;
        return res;
      }
      gate.remaining--;
      const start = performance.now();
      const read = {http:res.status,ms:null,reason:null};
      gate.reads.push(read);
      return new Promise((_,reject) => {
        function stop() {
          read.ms = Math.round(performance.now()-start);
          read.reason = signal.reason?.name ?? "Abort";
          res.body?.cancel().catch(()=>{});
          reject(signal.reason);
        }
        if (signal.aborted) stop(); else signal.addEventListener("abort",stop,{once:true});
      });
    };
  });
  const entryTimings = {};
  let navigationStart=performance.now();
  await page.goto(url.origin+"/workbench/#spatial");
  const canvas = page.getByLabel("Interactive workcell scene");
  await canvas.waitFor();
  entryTimings.open={canvasMs:Math.round(performance.now()-navigationStart)};
  result.entryAsset=await page.evaluate(()=>[...document.scripts].find(s=>s.src && s.type==="module")?.src.split("/").at(-1));
  result.method="Real gateway data. Table replies are delayed only in this browser after successful headers.";
  const measure = () => canvas.evaluate(node => ({
    eye:node.dataset.eye, look:node.dataset.look, same:node===window.measuredCanvas,
    devices:Object.fromEntries([...document.querySelectorAll(".scene-marker[data-device]")].map(el=>[el.dataset.device,el.dataset.state]))
  }));
  await canvas.evaluate(node => {window.measuredCanvas=node;});
  async function awaitMeshes() {
    const end=Date.now()+15000;
    for (;;) {
      const files=[...transfers.values()].filter(r=>r.phase===phase && r.kind==="mesh");
      const state=await canvas.evaluate(el=>{
        const markers=[...document.querySelectorAll(".scene-marker[data-device^=arm]")];
        return {visible:el.dataset.visibleArms,last:el.dataset.lastPoseArms,
          offline:markers.length===2 && markers.every(d=>["Offline","Monitor unavailable"].includes(d.dataset.state))};
      });
      if (files.every(r=>r.bytes!=null) && (state.visible || state.last || state.offline)) return;
      if (Date.now()>=end) throw Error("Arm geometry remained incomplete before navigation.");
      await page.waitForTimeout(150);
    }
  }
  await awaitMeshes();
  entryTimings.open.deviceAndMeshMs=Math.round(performance.now()-navigationStart);
  const before = await measure();
  async function moveView() {
    await page.getByRole("button",{name:"Step forward"}).click();
    // Choose an exposed patch of the real canvas between the floating instruments.
    const point = await canvas.evaluate(el=>{
      const rect=el.getBoundingClientRect();
      for (const fx of [.51,.60,.67,.4,.5,.73]) for (const fy of [.46,.54,.38,.31,.62]) {
        const x=Math.round(rect.x+rect.width*fx),y=Math.round(rect.y+rect.height*fy);
        if ([0,14,36].every(dx=>document.elementFromPoint(x+dx,y+dx/4)===el)) return {x,y};
      }
      return null;
    });
    assert.ok(point,"The free-view canvas is unreachable");
    await page.mouse.move(point.x,point.y);
    await page.mouse.down(); await page.mouse.move(point.x+36,point.y+9,{steps:4}); await page.mouse.up();
    return measure();
  }
  const moved = await moveView();
  assert.notEqual(moved.eye,before.eye);
  assert.notEqual(moved.look,before.look);
  if (!process.argv.includes("--nav-only")) {
    const markerStart=monitor.length, assetStart=assets.length, started=Date.now();
    const samples=[];
    while (monitor.length < markerStart+3 && Date.now()-started < 105000) {
      await page.waitForTimeout(300);
      const sample=await measure();
      assert.ok(sample.same && sample.eye===moved.eye && sample.look===moved.look,"A monitor refresh moved the operator's camera or replaced the WebGL canvas.");
      samples.push(sample);
    }
    assert.ok(monitor.length >= markerStart+3,"Three production monitor observations did not arrive within 105 seconds");
    const observed=monitor.slice(markerStart), fetched=assets.slice(assetStart);
    const countAssets=items=>({cloud:items.filter(x=>x==="/api/cloud.ply").length, meshes:items.filter(x=>x.includes("/model/")).length});
    result.workcell={movedPosition:before.eye!==moved.eye, movedLook:before.look!==moved.look, end:await measure(),
      observations:observed.length, status:observed.map(r=>r.status), distinctMonitorStamps:new Set(observed.map(r=>r.stamp).filter(v=>v!=null)).size,
      distinctCloudStamps:new Set(observed.map(r=>r.cloud).filter(v=>v!=null)).size, durationMs:Date.now()-started,
      checks:samples.length, assetRequestsDuringObservation:countAssets(fetched), initialAssetRequests:countAssets(assets.slice(0,assetStart))};
    const candidates = [
      ["Checkpoints","/api/training/checkpoints","table.ev-ck-table","tbody tr:has(input[type=checkbox])"],
      ["Datasets","/api/data/versions",'section[aria-label="Datasets"]',"article.ds-dcard"],
      ["Run history","/api/runs/library","table.history-table","tbody tr:has(td:nth-child(2))"],
      ["Model arena","/api/arena","table.mx-table","tbody tr:has(td:nth-child(2))"]
    ];
    const allTables = process.argv.includes("--tables-all");
    const summaries = [];
    result.tableTimeouts = summaries;
    for (const [title,path,selector,rowSelector] of candidates) {
      console.error("Checking browser timeout and recovery on "+title);
      await nav(title);
      const table=page.locator(selector), rows=table.locator(rowSelector);
      try {await rows.first().waitFor({timeout:12000});} catch {continue;}
      let filtered = false;
      if (allTables && title === "Run history") {
        const runLink = await rows.first().locator("a.history-run").getAttribute("href");
        const runId = new URL(runLink,url.origin).searchParams.get("run");
        assert.ok(runId);
        const filteredResponse = page.waitForResponse(r=>new URL(r.url()).searchParams.get("q")===runId && r.ok());
        await page.getByRole("searchbox",{name:"Search runs"}).fill(runId);
        await filteredResponse;
        await rows.first().waitFor();
        await page.waitForFunction(()=>document.querySelectorAll(".history-table tbody tr:has(a.history-run)").length===1);
        filtered=true;
      }
      const rowsBefore=await rows.count();
      const tableText = async () => {
        const parts=await rows.evaluateAll(list=>list.map(el=>[el.textContent,[...el.querySelectorAll("a[href]")].map(a=>a.getAttribute("href"))]));
        return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
      };
      const savedDigest = await tableText();
      const yBefore = (await table.boundingBox()).y;
      await table.evaluate(el=>{window.measuredTable=el;});
      await page.evaluate(path=>{window.delayedTable={path,remaining:2,reads:[],successAfter:false};},path);
      const deadline = await page.evaluate(()=>window.dozoSite.ui.request_timeout_ms);
      await page.waitForFunction(()=>window.delayedTable.reads.some(r=>r.reason),null,{timeout:90000});
      assert.ok(await table.evaluate(el=>el===window.measuredTable),"The first timeout replaced the table");
      assert.equal(await rows.count(),rowsBefore);
      await page.waitForFunction(()=>window.delayedTable.reads.length===2 && window.delayedTable.reads.every(r=>r.reason==="TimeoutError"),
        null,{timeout:Math.max(20000,deadline*3)});
      const notice=page.getByRole("status",{name:"Data connection"});
      await notice.waitFor({timeout:Math.max(20000,deadline*3)});
      const label = ({"Checkpoints":"Checkpoint registry","Datasets":"Datasets","Run history":"Run history","Model arena":"Model Arena"})[title];
      assert.ok((await notice.innerText()).includes(label),"The connection notice must identify the interrupted resource");
      assert.ok(await table.evaluate(el=>el===window.measuredTable),"Repeated timeouts replaced the table");
      assert.equal(await rows.count(),rowsBefore);
      assert.equal(await tableText(),savedDigest,"A timeout changed displayed table values");
      const shift = Math.abs((await table.boundingBox()).y-yBefore);
      assert.ok(shift <= 1,"The outage notice moved the table");
      const positioned=await notice.evaluate(el=>getComputedStyle(el.parentElement).position);
      await page.waitForFunction(()=>window.delayedTable.successAfter,null,{timeout:45000});
      await notice.waitFor({state:"hidden"});
      assert.equal(await rows.count(),rowsBefore);
      const summary = {page:title,filtered,rowsBefore,rowsAfter:await rows.count(),configuredTimeoutMs:deadline,
        clientDelays:await page.evaluate(()=>window.delayedTable.reads),valuesPreservedDuringOutage:true,tableShiftPx:shift,noticePosition:positioned,recovery:true};
      assert.ok(summary.clientDelays.every(r=>r.reason==="TimeoutError"));
      summaries.push(summary);
      console.error("Verified "+title+" retained "+rowsBefore+" displayed records through two timeouts.");
      if (!result.tableTimeout.page) result.tableTimeout=summary;
      if (allTables && summaries.length===1) {
        await page.evaluate(()=>{
          window.delayedTable={path:"/api/auth/session",remaining:1,reads:[],successAfter:false};
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await page.waitForFunction(()=>window.delayedTable.reads[0]?.reason==="TimeoutError",null,{timeout:deadline+12000});
        assert.ok(await table.evaluate(el=>el===window.measuredTable));
        assert.equal(await tableText(),savedDigest);
        await page.evaluate(()=>document.dispatchEvent(new Event("visibilitychange")));
        await page.waitForFunction(()=>window.delayedTable.successAfter,null,{timeout:deadline+12000});
        result.sessionTimeout={page:title,rows:await rows.count(),dataAndTableRetained:true,
          interruption:await page.evaluate(()=>window.delayedTable.reads[0]),recovery:true};
      }
      if (!allTables) break;
    }
    assert.ok(summaries.length >= (allTables ? 3 : 1),"The authorized workspace contained insufficient populated views.");
  }
  async function settled() {
    await canvas.waitFor();
    entryTimings[phase]={canvasMs:Math.round(performance.now()-navigationStart)};
    await page.waitForFunction(()=>{
      const state=document.querySelector(".scene-marker[data-device=camera]")?.dataset.state;
      return state && state !== "Connecting…";
    });
    await awaitMeshes();
    entryTimings[phase].deviceAndMeshMs=Math.round(performance.now()-navigationStart);
    await page.waitForTimeout(1600);
    return measure();
  }
  await nav("Checkpoints");
  await canvas.waitFor({state:"detached"});
  phase="return";
  navigationStart=performance.now();
  await nav("Spatial");
  const returned = await settled();
  const beforeReload = await moveView();
  phase="reload";
  navigationStart=performance.now();
  await page.reload();
  const reloaded=await settled();
  result.navigation = {
    loadMs:entryTimings,
    returnedPose:returned.eye===moved.eye && returned.look===moved.look,
    reloadedPose:reloaded.eye===beforeReload.eye && reloaded.look===beforeReload.look,
    poses:{original:before,adjusted:moved,returned,beforeReload,reloaded},
    network:Object.fromEntries(["open","return","reload"].map(step=>[step,Object.fromEntries(["cloud","mesh"].map(kind=>{
      const rows=[...transfers.values()].filter(r=>r.kind===kind && r.phase===step);
      return [kind,{requests:rows.length,cached:rows.filter(r=>r.cached).length,revalidated304:rows.filter(r=>r.wireStatus===304).length,responseBodyBytes:rows.reduce((a,r)=>a+r.decodedBodyBytes,0),bytesCompleted:rows.reduce((a,r)=>a+(r.bytes??0),0),
        incomplete:rows.filter(r=>r.bytes==null).length}];
    }))]))
  };
  if (process.argv.includes("--expect-view-retention")) {
    assert.ok(result.navigation.returnedPose && result.navigation.reloadedPose, "Reload or navigation reset the manually adjusted camera");
  }
  if (process.argv.includes("--expect-stock-validation")) {
    const {open,return:back,reload}=result.navigation.network;
    assert.equal(open.mesh.requests,8,"A warm-cache acceptance run needs both stock arms loaded from the eight initial vendor files.");
    assert.equal(back.mesh.requests,0);
    assert.equal(reload.mesh.revalidated304,open.mesh.requests);
    assert.equal(reload.mesh.responseBodyBytes,0);
  }
  assert.deepEqual(result.errors,[]);
  console.log(JSON.stringify(result,null,2));
} catch (error) {
  console.log(JSON.stringify(result,null,2));
  throw error;
} finally {await browser.close();}
