import assert from "node:assert/strict";

/** Exercise the actual modal. Only browser unloads are handled by Playwright's native dialog API. */
export async function decideDraft(page, name, action = "Keep editing") {
  const modal = page.getByRole("alertdialog", { name, exact: true });
  await modal.waitFor();
  const keep = modal.getByRole("button", { name: "Keep editing", exact: true });
  const discard = modal.getByRole("button", { name: "Discard changes", exact: true });
  assert.ok(await keep.isEnabled() && await discard.isEnabled());
  if (action === "Escape") {
    assert.ok(await keep.evaluate(button => button === document.activeElement), "Focus starts on the safe choice");
    await page.keyboard.press("Escape");
  } else {
    await modal.getByRole("button", { name: action, exact: true }).click();
  }
  await modal.waitFor({ state: "hidden" });
}
