import { choose } from "./controls.mjs";
// Run via PYTHONPATH=. python3 workbench/tests/studies_fixture.py. The harness registers the coin-flip study.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";

const { origin } = JSON.parse(process.argv[2]);
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const run = page.getByRole("region", { name: "Study run" });
  const phase = (id) => page.locator(`.study-pipeline [data-phase="${id}"]`);
  const form = (title) => page.getByRole("form", { name: "Run " + title });
  const finished = (state) => page.locator(`[aria-label="Study run"][data-state="${state}"]`);

  await page.goto(origin + "/workbench/#studies");
  await page.getByRole("heading", { name: "Studies", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Two-arm coin flip" }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Workspace" })
    .getByRole("link", { name: "Studies", exact: true }).getAttribute("aria-current"), "page");
  await page.getByText("No run of this study has been started in this workspace.").waitFor();
  assert.equal(await phase("pilot").getByText("Not run").count(), 1);
  // A phase stays locked until its required phase has a completed run in this workspace.
  assert.ok(await button("Run phase", phase("confirm")).isDisabled());

  await button("Run phase", phase("pilot")).click();
  const pilot = form("Pilot");
  const flips = pilot.getByRole("textbox", { name: /^flips/ });
  assert.equal(await flips.inputValue(), "40");
  await flips.fill("0");
  await pilot.getByText("Enter a value from 1 to 100000 flips.").waitFor();
  assert.ok(await button("Start run", pilot).isDisabled());
  await flips.fill("2.5");
  await pilot.getByText("Enter a whole number.").waitFor();
  await flips.fill("30");
  await button("Start run", pilot).click();
  await finished("completed").waitFor();
  const first = await run.getAttribute("data-run");
  assert.match(first, /^study-run-[0-9a-f]{32}$/);
  assert.equal(new URL(page.url()).searchParams.get("run"), first);
  await run.getByText(/The biased coin landed heads \d+ of 30 times\./).waitFor();
  const summary = run.getByRole("group", { name: "Summary metrics" });
  const difference = summary.getByRole("article", { name: "Head-rate difference" });
  await difference.waitFor();
  assert.match(await difference.innerText(), /-?\d[\s\S]* to -?\d[\s\S]*n = 30/);
  await run.getByText("Headline").waitFor();
  await run.getByRole("img", { name: "Running head rate: Head rate by Flips" }).waitFor();
  await run.getByRole("heading", { name: "Heads by arm" }).waitFor();
  await run.getByText("A fixture. It measures nothing about a robot.").waitFor();
  assert.equal(await run.locator(".study-facts dt", { hasText: /^seed$/ }).count(), 2);
  // A pinned file downloads with the digest shown in the run record.
  const detail = await (await page.request.get(origin + "/api/studies/runs/" + first)).json();
  const file = await page.request.get(origin + await run.getByRole("link", { name: "flips.json" }).getAttribute("href"));
  assert.equal(file.status(), 200);
  assert.equal(createHash("sha256").update(await file.body()).digest("hex"), detail.artifact_sha256["flips.json"]);
  assert.equal((await page.request.get(origin + "/api/studies/runs/" + first + "/files/job.json")).status(), 404);
  // A write without the action header or the catalog revision is refused.
  assert.equal((await page.request.post(origin + "/api/studies/runs", {
    headers: { Origin: origin, "Content-Type": "application/json" },
    data: { study_id: "coin-flip", phase: "pilot" } })).status(), 403);
  assert.equal((await page.request.post(origin + "/api/studies/runs", {
    headers: { Origin: origin, "Content-Type": "application/json", "X-Workcell-Action": "study" },
    data: { study_id: "coin-flip", phase: "pilot" } })).status(), 428);

  // The saved record reopens from its link after a reload and after leaving the page.
  await page.reload();
  await finished("completed").waitFor();
  assert.equal(await run.getAttribute("data-run"), first);
  await run.getByText(/The biased coin landed heads \d+ of 30 times\./).waitFor();
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Run history", exact: true }).click();
  await page.getByRole("heading", { name: "Run history", exact: true }).waitFor();
  await page.goBack();
  await finished("completed").waitFor();
  assert.equal(await run.getAttribute("data-run"), first);

  // The next phase builds on the latest completed pilot by default and records it as its parent.
  await button("Run phase", phase("confirm")).click();
  const confirm = form("Confirmation");
  const parent = confirm.getByRole("radiogroup", { name: "Pilot run to build on" });
  assert.ok((await parent.innerText()).includes(first.slice(-8)));
  assert.equal(await parent.getByRole("radio", { checked: true }).getAttribute("value"), first);
  assert.equal(await confirm.getByRole("textbox", { name: /^bias/ }).count(), 0);
  await button("Start run", confirm).click();
  await page.locator(`[aria-label="Study run"][data-state="completed"]:not([data-run="${first}"])`).waitFor();
  const second = await run.getAttribute("data-run");
  await run.getByRole("heading", { name: "Parent runs" }).waitFor();
  await button("Pilot · " + first.slice(-8), run).click();
  await page.locator(`[aria-label="Study run"][data-run="${first}"]`).waitFor();
  assert.equal(await page.getByRole("table", { name: "Study runs" }).locator("tbody tr").count(), 2);
  assert.equal(await page.locator(`tr[data-run="${first}"]`).getAttribute("aria-selected"), "true");

  // An unsent draft asks before it is discarded.
  await button("Run phase", phase("pilot")).click();
  await form("Pilot").getByRole("textbox", { name: /^seed/ }).fill("99");
  page.once("dialog", (dialog) => dialog.dismiss());
  await button("Close", form("Pilot")).click();
  assert.equal(await form("Pilot").getByRole("textbox", { name: /^seed/ }).inputValue(), "99");
  // One run per study is active at a time, and an active run can be cancelled.
  await choose(form("Pilot").getByRole("combobox", { name: "behavior" }), "slow");
  await button("Start run", form("Pilot")).click();
  await finished("running").waitFor();
  const slow = await run.getAttribute("data-run");
  assert.ok(![first, second].includes(slow));
  await run.getByRole("status", { name: "Waiting" }).waitFor();
  assert.ok(await button("Run phase", phase("pilot")).isDisabled());
  assert.equal((await page.request.post(origin + "/api/studies/runs", {
    headers: { Origin: origin, "Content-Type": "application/json", "X-Workcell-Action": "study",
               "X-Dozo-Study-Config": (await (await page.request.get(origin + "/api/studies/catalog")).json()).revision },
    data: { study_id: "coin-flip", phase: "pilot" } })).status(), 409);
  await button("Cancel run", run).click();
  await finished("cancelled").waitFor();
  await run.getByText("Cancelled by an operator.").first().waitFor();
  await run.getByText("Files are pinned when a run completes.").waitFor();

  // A failed recipe keeps its exit status and log.
  await button("Run phase", phase("pilot")).click();
  await choose(form("Pilot").getByRole("combobox", { name: "behavior" }), "exit_nonzero");
  await button("Start run", form("Pilot")).click();
  await finished("failed").waitFor();
  await run.getByText(/The recipe exited with an error\..*Exit status 3\./).waitFor();
  await run.getByText("Log", { exact: true }).click();
  await run.getByText(/the recipe failed on purpose/).waitFor();
  // The earlier completed record is unchanged by the later failures.
  await page.locator(`tr[data-run="${first}"]`).getByRole("button").click();
  await page.locator(`[aria-label="Study run"][data-run="${first}"][data-state="completed"]`).waitFor();
  await run.getByText(/The biased coin landed heads \d+ of 30 times\./).waitFor();
  assert.deepEqual(errors, []);
  console.log("Studies page: launch, reopen, parent phase, cancel and failure verified.");
} finally {
  await browser.close();
}
