// The two archives deliberately record different CPU values. All writes are confined to a disposable gateway.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { signInFixture } from "./gateway-login.mjs";

const { research: origin } = JSON.parse(process.argv[2]);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const browser = await chromium.launch({ channel: "chrome", args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
try {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1050 } });
  await signInFixture(context, origin);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const post = async (path, action, data) => {
    const response = await context.request.post(origin + path, {
      headers: { Origin: origin, "X-Workcell-Action": action }, data,
    });
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const inventory = "/api/admin/hardware";
  const id = "pressure-probe";
  await post(inventory, "access", { action: "save_model", id: "pressure-model", revision: null,
    name: "Pressure probe model", manufacturer: "Fixture", category: "Sensor" });
  await post(inventory, "access", { action: "save_device", id, name: "Fixture pressure probe", model_id: "pressure-model",
    revision: null, observation: "external:pressure-probe", identifier: "", interface: "USB", role: "Bench pressure" });
  const admission = "/api/workcell/admission";
  const policy = await (await context.request.get(origin + admission)).json();
  await post(admission, "device-admission", { revision: policy.revision, changes: {
    workcell: true, camera: true, arm_A: true, arm_B: true, ["instance:" + id]: true,
  } });
  await post("/api/hardware/observations/" + id, "hardware-observations", {
    source: "external:pressure-probe", sampled_at: Date.now() / 1000, ttl_s: 120, frame: "bench",
    measurements: { pressure: { value: 7.25, unit: "kPa" }, direction: { value: [1, 2, 3], unit: "1" } },
  });
  const select = async (label, value) => {
    const trigger = page.getByRole("combobox", { name: label, exact: true });
    await trigger.click();
    await page.locator('[role="option"][data-value="' + value + '"]').click();
    assert.equal(await trigger.getAttribute("value"), value);
  };
  const options = async label => {
    const trigger = page.getByRole("combobox", { name: label, exact: true });
    await trigger.click();
    const choices = await page.getByRole("option").evaluateAll(nodes => nodes.map(node => node.dataset.value));
    await page.keyboard.press("Escape");
    return choices;
  };
  const legend = (chart, label) => page.locator('[data-chart="' + chart + '"] .chart-readouts > div')
    .filter({ has: page.getByRole("button", { name: label, exact: true }) }).locator("dd").first();
  const expectValue = async (chart, name, initial) => {
    const result = legend(chart, name);
    await result.filter({ hasText: new RegExp("^" + String(initial).replace(".", "\\.")) }).waitFor();
  };
  await page.goto(origin + "/workbench/#spatial");
  await page.getByRole("button", { name: "Panels", exact: true }).click();
  const panelFilter = "Panel monitoring device";
  const panelDevices = await options(panelFilter);
  for (const key of ["research", "workcell", "camera", "arm_A", "arm_B", "instance-" + id]) {
    assert.ok(panelDevices.includes(key), "Panel device selector must offer " + key);
  }
  await select(panelFilter, "research");
  const menu = page.getByRole("region", { name: "Workspace panels" });
  const hostToggle = menu.getByRole("button", { name: "Simulation Computer utilization", exact: true });
  if (await hostToggle.getAttribute("aria-pressed") !== "true") await hostToggle.click();
  await menu.getByRole("button", { name: "Close panel menu" }).click();
  await expectValue("rtx-utilization", "CPU", 61);
  await expectValue("utilization", "CPU", 27);
  // A footer control can swap sources when both panels are already open.
  const footer = name => page.locator('[data-panel="plot-' + name + '"]');
  await footer("utilization").getByRole("combobox", { name: "Chart monitoring device" }).click();
  await page.locator('[role="option"][data-value="research"]').click();
  assert.equal(await footer("utilization").count(), 1);
  assert.equal(await footer("rtx-utilization").count(), 1);
  await expectValue("rtx-utilization", "CPU", 61);
  await expectValue("utilization", "CPU", 27);
  // The history buttons of simultaneous host panels also retain the correct source.
  for (const [chart, path, cpu] of [["utilization", "/api/telemetry", 27], ["rtx-utilization", "/api/sim/telemetry", 61]]) {
    const [history] = await Promise.all([
      page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === path && url.searchParams.has("before");
      }, { timeout: 15000 }),
      footer(chart).getByRole("button", { name: /Browse .* history/ }).click(),
    ]);
    assert.equal(history.status(), 200, path);
    const data = await history.json();
    assert.ok(data.samples.some(row => (row.cpu_percent ?? row.system?.cpu_percent) === cpu));
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  }

  await page.goto(origin + "/workbench/?panel=instruments");
  await page.getByRole("tab", { name: "Trends" }).click();
  const deviceFilter = "Instrument monitoring device";
  await select(deviceFilter, "camera");
  const cameraMetrics = await options("Instrument metric");
  assert.ok(cameraMetrics.includes("camera") && cameraMetrics.includes("depth") && !cameraMetrics.includes("rtx-utilization"));
  await select("Instrument metric", "camera");
  await expectValue("camera", "Capture", 29);
  for (const [arm, volts] of [["arm_A", 12.13], ["arm_B", 10.31]]) {
    await select(deviceFilter, arm);
    const metric = arm + "-voltage";
    assert.ok((await options("Instrument metric")).includes(metric));
    await select("Instrument metric", metric);
    await page.locator('[data-chart="' + metric + '"] dd').filter({ hasText: String(volts) }).waitFor();
  }
  await select(deviceFilter, "instance-" + id);
  const sensor = page.locator('[data-device-reading="' + id + '"]');
  await sensor.getByText(/7\.25/).waitFor();
  assert.match(await sensor.innerText(), /kPa/);
  assert.match(await sensor.innerText(), /direction/i);
  await page.reload();
  await sensor.getByText(/7\.25/).waitFor();
  assert.equal(await page.getByRole("combobox", { name: deviceFilter }).getAttribute("value"), "instance-" + id);
  const updated = await (await context.request.get(origin + admission)).json();
  await post(admission, "device-admission", { revision: updated.revision, changes: { workcell: false } });
  await page.reload();
  await sensor.getByText("Not monitored", { exact: true }).waitFor();
  await select(deviceFilter, "research");
  await expectValue("rtx-utilization", "CPU", 61);
  assert.deepEqual(errors, []);
  console.log("Spatial monitoring passed: independent 3090/Jetson panels and historical sources, camera and A/B measurements, registered sensor values and reload.");
} finally {
  await browser.close();
}
