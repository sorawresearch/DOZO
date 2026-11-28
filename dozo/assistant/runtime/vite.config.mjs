// Bundle the RA worker into one file for the Simulation Computer, which runs it with Node only.
import { defineConfig } from "vite";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export default defineConfig({
  publicDir: false,
  plugins: [{
    name: "pi-license",
    writeBundle({ dir }) {
      const license = readFileSync(new URL("./pi-LICENSE", import.meta.url), "utf8");
      appendFileSync(resolve(dir, "ra-worker-licenses.md"), "\n## Pi agent and provider SDKs\n\n" + license);
    },
  }],
  build: {
    ssr: "ra-worker.mjs",
    outDir: "dist",
    emptyOutDir: true,
    emitAssets: true,
    license: { fileName: "ra-worker-licenses.md" },
    target: "node22.19",
    minify: false,
    rollupOptions: { output: { entryFileNames: "ra-worker.mjs", codeSplitting: false } },
  },
  ssr: { noExternal: true, target: "node" },
  logLevel: "warn",
});
