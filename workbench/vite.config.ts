import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// DOZO_DEV_API forwards /api to a running host, for example https://research.example.org:8765 with
// DOZO_DEV_ROLE=research. The forward is read-only unless DOZO_DEV_WRITE=1, so working on the
// UI cannot start a run or change records on the lab machines by accident.
const api = process.env.DOZO_DEV_API;

// The workbench's own CSS is written in px at the base scale and served in rem, so the whole interface follows
// the root font size (theme.css). Hairlines of 1px or less stay in px so they remain crisp.
const rem = (value: string) =>
  value.replace(/(-?\d*\.?\d+)px\b/g, (px, n: string) => (Math.abs(+n) <= 1 ? px : +(+n / 16).toFixed(4) + "rem"));
const own = (node: { source?: { input: { file?: string } } }) => !!node.source?.input.file?.includes("/workbench/src/");
const scaled = {
  postcssPlugin: "dozo-scaled-px",
  Declaration(decl: { value: string; source?: { input: { file?: string } } }) {
    if (own(decl)) decl.value = rem(decl.value);
  },
  // A container query's rem follows the root font size; a media query's does not, so viewport breakpoints stay in px.
  AtRule: {
    container(rule: { params: string; source?: { input: { file?: string } } }) {
      if (own(rule)) rule.params = rem(rule.params);
    },
  },
};

// The development server presents the same public projection as the installed workbench.
export default defineConfig({
  build: {
    license: { fileName: "assets/third-party-licenses.md" },
    // Each small shared chunk costs a new TLS connection on the installed HTTP/1.0 gateway.
    // Each page loads when it opens and the rest download while the browser is idle (main.tsx).
    // Chart, video, search and 3D engines load inside their panels.
    rolldownOptions: {
      output: {
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            { name: "react", test: /\/node_modules\/(?:react|react-dom|scheduler)\// },
            { name: "session", test: /\/src\/(?:auth|site)\.ts$/ },
          ],
        },
      },
    },
  },
  css: { postcss: { plugins: [scaled] } },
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
