import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// DOZO_DEV_API forwards /api to a running host, for example https://research.example.org:8765 with
// DOZO_DEV_ROLE=research. The forward is read-only unless DOZO_DEV_WRITE=1, so working on the
// UI cannot start a run or change records on the lab machines by accident.
const api = process.env.DOZO_DEV_API;

// The development server presents the same public projection as the installed workbench.
export default defineConfig({
  build: { license: { fileName: "assets/third-party-licenses.md" } },
  server: api ? { proxy: { "/api": { target: api, changeOrigin: true } } } : undefined,
  plugins: [{
    name: "dozo-site-settings",
    configureServer(server) {
      const script = fileURLToPath(new URL("../web/site_config.py", import.meta.url));
      server.middlewares.use("/workbench/site.js", (_req, res) => {
        const role = process.env.DOZO_DEV_ROLE || "workcell";
        const settings = execFileSync("python3", [script, "--public", role], { encoding: "utf8" });
        res.setHeader("Content-Type", "text/javascript");
        res.setHeader("Cache-Control", "no-store");
        res.end("window.dozoSite=" + settings + ";");
      });
      if (api && process.env.DOZO_DEV_WRITE !== "1")
        server.middlewares.use("/api", (req, res, next) => {
          if (req.method === "GET" || req.method === "HEAD") return next();
          res.statusCode = 403;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "The development proxy is read-only. Set DOZO_DEV_WRITE=1 to send changes." }));
        });
    },
  }],
});
