// Only these documents have an interactive return path through the gateway.
export const isWorkbenchPath = (path: string) => ["/", "/workbench", "/workbench/", "/workbench/index.html"].includes(path);
export const isProtectedDocument = (path: string) => path === "/index.html" || path === "/mujoco.html";

export function loginDestination(value: string | null, inheritedHash = ""): string {
  if (value) {
    try {
      const dest = new URL(value, location.origin);
      if (dest.origin === location.origin && !dest.username && !dest.password) {
        const suffix = dest.search + (dest.hash || inheritedHash);
        if (isProtectedDocument(dest.pathname)) return dest.pathname + suffix;
        if (isWorkbenchPath(dest.pathname)) {
          return "/workbench/" + suffix;
        }
      }
    } catch { /* Open the default workbench for an invalid bookmark. */ }
  }
  return "/workbench/";
}
