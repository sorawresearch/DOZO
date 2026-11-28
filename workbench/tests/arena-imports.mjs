// Drive source selection, explicit mapping, scoped re-opening and revisioned refresh through the signed-in UI.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const origin = process.argv[2];
const browser = await chromium.launch({channel:"chrome"});
try {
  const context = await browser.newContext();
  await signInFixture(context, origin);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e=>errors.push(e.message));
  const open = (id="") => page.goto(origin+"/workbench/?view=imports"+(id?"&board="+id:"")+"#arena");
  const dialog = page.locator("main");
  const action = (name) => dialog.getByRole("button",{name,exact:true});
  const clickFor = async (button, method) => {
    const pending = page.waitForResponse(r=>r.url().endsWith("/api/arena/imports/"+method) && r.request().method()==="POST");
    await action(button).click();
    return pending;
  };
  const choose = async (control, value) => {
    await dialog.getByRole("combobox", {name:control,exact:true}).click();
    await page.locator('[role="option"][data-value="'+value+'"]').click();
  };
  await open();
  await dialog.getByRole("checkbox", {name:"Full model list"}).check();
  await action("Upload CSV, JSON or PDF").click();
  await dialog.getByLabel("Publisher citation URL").fill("https://benchmark.example.org/report");
  const csv = Buffer.from("\uFEFFmodel,score,Pick task\nCustom A,0.25,0\nPolicy alias,0.75,0.8\nUnavailable,--,0.6\n");
  await dialog.getByLabel("Leaderboard file").setInputFiles({name:"evaluation.csv",mimeType:"text/csv",buffer:csv});
  assert.equal((await clickFor("Read source","jobs")).status(),202);
  await dialog.getByText("every score is a number or marked missing").waitFor();
  await dialog.getByLabel("Leaderboard name").fill("Local source");
  await dialog.getByLabel("Evaluation protocol").fill("Independent held-out manipulation tasks");
  await dialog.getByLabel("Reported unit").fill("fraction");
  await choose("Map Policy alias","pi05");
  const created = await clickFor("Add leaderboard","save");
  assert.equal(created.status(),200);
  const upload = await created.json();
  assert.deepEqual(upload.rows.map(r=>[r.rank,r.name,r.value,r.model]), [[1,"Policy alias",0.75,"pi05"],[2,"Custom A",0.25,null]]);
  await open(upload.id);
  await dialog.getByRole("heading",{name:"Local source"}).waitFor();
  await dialog.getByRole("columnheader", {name:"Pick task"}).waitFor();
  assert.match(await dialog.getByRole("row").filter({hasText:"Policy alias"}).innerText(), /0.8/);
  await dialog.getByText("1 entry without a reported score").click();
  await dialog.locator("details").getByText("Unavailable",{exact:true}).waitFor();
  assert.match(await dialog.getByRole("row").filter({hasText:"Unavailable"}).innerText(), /0.6/);
  const path = await dialog.getByRole("link",{name:"Download source snapshot"}).getAttribute("href");
  const source = await context.request.get(origin+path);
  assert.equal(source.status(),200);
  assert.match(source.headers()["content-disposition"],/^attachment/);
  assert.deepEqual(await source.body(),csv);
  assert.equal(await action("Refresh leaderboard").count(),0);

  const matrixPage=await context.newPage();
  await matrixPage.goto(origin+"/workbench/#arena");
  await matrixPage.getByRole("button",{name:/^Columns · /}).click();
  const settings=matrixPage.getByRole("dialog",{name:"Columns"});
  await settings.getByRole("checkbox",{name:"Local source",exact:true}).check();
  await settings.getByRole("button",{name:"Save columns"}).click();
  await settings.waitFor({state:"hidden"});
  const matrix=matrixPage.getByRole("table",{name:"Benchmark matrix"});
  const mapped=matrix.getByRole("row").filter({has:matrixPage.getByRole("link",{name:"π0.5",exact:true})});
  await mapped.getByRole("link",{name:/Local source .*0.75 fraction · Workspace rank #1 of 2/}).waitFor();
  const externals=matrix.getByRole("rowgroup").filter({has:matrixPage.getByRole("rowheader",{name:"Local source · imported"})});
  const unmatched=externals.getByRole("link",{name:/Custom A · Local source .*0.25 fraction · Workspace rank #2 of 2/});
  await unmatched.click();
  const evidence=matrixPage.locator("main");
  await evidence.getByRole("heading",{name:"Local source"}).waitFor();
  assert.equal(await evidence.getByRole("link",{name:"Download source snapshot"}).getAttribute("href"),path);
  await matrixPage.close();

  const reader = await browser.newContext();
  const login = await reader.request.post(origin+"/api/auth/login",{headers:{Origin:origin},
    data:{user:"reader",password:process.env.DOZO_TEST_ACCOUNT_PASSWORD}});
  assert.equal(login.status(),200);
  const other = await reader.newPage();
  await other.goto(origin+"/workbench/?view=imports&board="+upload.id+"#arena");
  const readDialog=other.locator("main");
  await readDialog.getByText("This leaderboard is unavailable in the selected workspace.").waitFor();
  await other.goto(origin+"/workbench/?view=imports#arena");
  await readDialog.getByText(/Importing needs workspace edit access/).waitFor();
  assert.equal(await readDialog.getByRole("button",{name:"Read source"}).count(),0);
  assert.equal((await reader.request.get(origin+path)).status(),404);
  assert.equal((await reader.request.post(origin+"/api/arena/imports/remove",{headers:{Origin:origin,"X-Workcell-Action":"arena"},data:{id:upload.id,revision:upload.revision}})).status(),403);
  await reader.close();

  await dialog.getByRole("link",{name:"Import another"}).click();
  await dialog.getByLabel("Leaderboard, paper or export URL").fill("https://benchmark.example.org/published.csv");
  assert.equal((await clickFor("Read source","jobs")).status(),202);
  await dialog.getByLabel("Leaderboard name").fill("Remote source");
  await dialog.getByLabel("Evaluation protocol").fill("Frozen policies under a common evaluation protocol");
  await dialog.getByLabel("Metric",{exact:true}).fill("Task success");
  await dialog.getByLabel("Reported unit").fill("%");
  const initial = await (await clickFor("Add leaderboard","save")).json();
  const initialPath = await dialog.getByRole("link",{name:"Download source snapshot"}).getAttribute("href");
  assert.equal(initial.rows[0].name,"Source A");
  const refresh = await clickFor("Refresh leaderboard","refresh");
  assert.equal(refresh.status(),200);
  const updated = await refresh.json();
  assert.notEqual(updated.sha256,initial.sha256);
  assert.deepEqual(updated.rows[0],{name:"Source B",value:55,model:null,rank:1});
  const oldSource=await context.request.get(origin+initialPath);
  assert.match(await oldSource.text(),/Source B,35/);
  assert.equal((await clickFor("Refresh leaderboard","refresh")).status(),400);
  await dialog.getByText(/Latest refresh failed. Showing the last saved source/).waitFor();
  await open(initial.id);
  await dialog.getByText(/Latest refresh failed. Showing the last saved source/).waitFor();
  assert.equal(await dialog.getByRole("row").nth(1).getByRole("cell").nth(1).textContent(),"Source B");
  await action("Remove leaderboard").click();
  await action("Keep leaderboard").click();
  await action("Remove leaderboard").click();
  assert.equal((await clickFor("Confirm removal","remove")).status(),200);
  assert.equal((await context.request.get(origin+initialPath)).status(),404);
  // A machine publisher has no browser session. The operator reviews it through the actual inbox.
  await open();
  await dialog.getByText("External agent submissions", {exact: true}).click();
  await dialog.getByText("Submission credentials", {exact: true}).click();
  await dialog.getByLabel("Credential name").fill("Browser evaluation fixture");
  await action("Issue credential").click();
  const secret = await dialog.getByLabel("Copy once and store securely").inputValue();
  const authorization = { Authorization: "Bearer " + secret };
  const remote = await fetch(origin + "/api/v1/arena/artifacts", {
    method: "POST", headers: { ...authorization, "Content-Type": "text/csv" }, body: "model,score\nfixture,25\n",
  });
  assert.equal(remote.status, 201);
  const {sha256} = await remote.json();
  const submitted = await fetch(origin + "/api/v1/arena/submissions", {method: "POST",
    headers: {...authorization, "Content-Type":"application/json", "Idempotency-Key":"chrome-source-test"},
    body: JSON.stringify({schema_version:1,kind:"published_claim",artifact_sha256:sha256,model_id:"pi05",
      checkpoint_revision:"fixture variant",benchmark_id:"libero",suite_id:"spatial",
      source_url:"https://benchmark.example.org/browser-paper",protocol:"Simulated publisher fixture",locator:"Fixture row",value:25})});
  assert.equal(submitted.status,202);
  const receipt = await submitted.json();
  await action("Refresh inbox").click();
  await dialog.locator("summary").filter({hasText:/pending review/}).click();
  await dialog.getByLabel("Review note").fill("Fixture source and row checked.");
  await action("Accept result").click();
  await dialog.getByRole("link", {name:"Open leaderboard"}).click();
  await dialog.getByText(/Reviewed publisher claims/).waitFor();
  const accepted = await fetch(origin + "/api/v1/arena/submissions/" + receipt.id, {headers: authorization});
  assert.equal((await accepted.json()).state,"accepted");
  await page.reload();
  await dialog.getByText(/Reviewed publisher claims/).waitFor();
  assert.equal(await dialog.getByRole("link",{name:"Reviewed evidence"}).count(),1);
  await dialog.getByText("External agent submissions", {exact:true}).click();
  await dialog.getByText("Submission credentials", {exact:true}).click();
  await action("Revoke").click();
  await dialog.getByText("Revoked", {exact:true}).waitFor();
  assert.equal((await fetch(origin+"/api/v1/arena/protocols",{headers:authorization})).status,401);
  assert.deepEqual(errors,[]);
  console.log("Signed-in leaderboard import passed the Source, Read, Match and Add steps for a file and a remote source, explicit model mapping, missing values, durable scores, workspace isolation, archive bytes, successful and failed refresh, and confirmed removal.");
} finally {
  await browser.close();
}
