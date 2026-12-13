import assert from "node:assert/strict";

// Exercise the visible control in its own frame and portal (including open dialogs).
async function openOptions(trigger) {
  const handle = await trigger.elementHandle();
  const frame = await handle.ownerFrame();
  await handle.dispose();
  await trigger.click();
  const list = frame.locator('.dozo-select-menu[role="listbox"]');
  await list.waitFor();
  assert.ok(await list.evaluate(el => {
    const opener = el.ownerDocument.querySelector('[role="combobox"][aria-expanded="true"]');
    const layer = opener?.closest("dialog[open]") ?? el.ownerDocument.fullscreenElement ?? el.ownerDocument.body;
    return opener?.classList.contains("dozo-select") && el.classList.contains("dozo-select-menu") &&
      layer.contains(el) && getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)";
  }), "The themed options must open in the active dialog, fullscreen element or document");
  return list;
}

export async function choose(trigger, value) {
  const list = await openOptions(trigger);
  if (typeof value === "object") {
    await list.getByRole("option", { name: value.label, exact: true }).click();
  } else {
    const options = list.getByRole("option");
    const index = await options.evaluateAll((items, key) =>
      items.findIndex((item) => item.dataset.value === key), String(value));
    if (index === -1) throw Error("No selectable option for " + value);
    await options.nth(index).click();
  }
  await list.waitFor({ state: "hidden" });
}

export async function choices(trigger) {
  const list = await openOptions(trigger);
  const values = await list.getByRole("option").evaluateAll((items) => items.map((item) => ({
    value: item.dataset.value, label: item.textContent, disabled: item.hasAttribute("data-disabled"),
  })));
  await list.press("Escape");
  await list.waitFor({ state: "hidden" });
  return values;
}

export const selectedValue = (trigger) => trigger.getAttribute("value");

/** Answer the launch status with a chosen GPU state and keep the rest of the fixture's reply. */
export async function reportGpu(page, gpu = () => ({ ready: true, message: "GPU ready" }), capabilities = {}) {
  await page.route("**/api/launch", async (r) => {
    if (r.request().method() !== "GET") return r.fallback();
    // Read a full body and return one without a validator, so a cached copy never hides a GPU change.
    const { "if-none-match": _, ...headers } = r.request().headers();
    const response = await r.fetch({ headers });
    const { etag: __, ...kept } = response.headers();
    await r.fulfill({ status: 200, headers: kept, json: { ...(await response.json()), ...capabilities, gpu: gpu() } });
  });
}
