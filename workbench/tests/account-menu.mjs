// Account destinations live in the avatar's menu on a desktop and at the end of Menu on a phone.
export async function accountItem(page, name) {
  const desktop = (page.viewportSize()?.width ?? 1280) >= 720;
  const scope = desktop ? page.locator("#user-menu") : page.getByRole("dialog", { name: "All pages", exact: true });
  if (!await scope.isVisible()) {
    await (desktop ? page.getByRole("button", { name: /^User menu/ }) : page.getByRole("button", { name: "Menu", exact: true })).click();
  }
  const role = name === "Settings" || name === "Sign out" ? "button" : "link";
  return scope.getByRole(role, { name: name === "Sign out" ? /^Sign out/ : name, exact: name !== "Sign out" });
}

export async function openAccountItem(page, name) {
  await (await accountItem(page, name)).click();
}
