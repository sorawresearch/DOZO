// Read-only measurements from the installed website. Never print or store session contents.
// Provide a private Playwright storage-state file issued through ordinary sign-in for the specified origin.
// DOZO_DETAILS=1 also follows one authorized saved record in each major catalog. DOZO_PUBLIC_ONLY=1 needs no account.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash, X509Certificate } from "node:crypto";
import https from "node:https";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright-core";
const output = process.env.DOZO_REPORT;
const state = process.env.DOZO_STORAGE_STATE;
if (!process.env.DOZO_ORIGIN?.startsWith("https://") || !process.env.DOZO_PUBLIC_CA || !output)
  throw Error("Supply an HTTPS DOZO_ORIGIN, DOZO_PUBLIC_CA, and DOZO_REPORT output path.");
const origin = new URL(process.env.DOZO_ORIGIN).origin;
const ca = readFileSync(process.env.DOZO_PUBLIC_CA);
const publicOnly = process.env.DOZO_PUBLIC_ONLY === "1";
if (!publicOnly && !state) throw Error("A signed-in storage state for this exact origin is required.");
const pin = await new Promise((resolve, reject) =>
  https
    .get(origin, { ca }, (res) => {
      resolve(
        createHash("sha256")
          .update(new X509Certificate(res.socket.getPeerCertificate().raw).publicKey.export({ type: "spki", format: "der" }))
          .digest("base64"),
      );
      res.resume();
    })
    .on("error", reject),
);
const browser = await chromium.launch({
  channel: "chrome",
  args: [
    "--no-proxy-server",
    "--ignore-certificate-errors-spki-list=" + pin,
    "--enable-unsafe-swiftshader",
    "--use-angle=swiftshader",
  ],
});
const cutoff = 256 * 1024;
const settleMs = 1200;
const hash = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);
const round = (value) => Math.round(value);
function resource(url) {
  const u = new URL(url);
  // Preserve aggregate traffic while keeping signed gateway paths and private record IDs out of reports.
  if (u.pathname === "/favicon.ico") return u.pathname;
  if (!/^\/(?:api|workbench|docs)\//.test(u.pathname)) return "/:other-" + hash(u.pathname);
  const redacted = u.pathname
    .replace(/[^/]{120,}/g, (segment) => ":opaque-" + hash(segment))
    .replace(/(?:ds-|vla-|train-|web-[\w-]+-|session-|scene-)[0-9a-f]{8,}/gi, (match) => ":id-" + hash(match))
    .replace(/[0-9a-f]{20,}/gi, (match) => ":id-" + hash(match));
  if (/\/(?:asset-thumbnail|thumbnail)$/.test(u.pathname)) {
    if (u.searchParams.get("poster") === "1") return redacted + "?poster=1";
    if (u.searchParams.get("tile") === "1") return redacted + "?tile=1";
  }
  const view = u.searchParams.get("view");
  return redacted + (view && /^[a-z]{1,18}$/.test(view) ? "?view=" + view : "");
}
// A landmark plus the absence of a route-owned loader distinguishes first UI from first usable content.
const entries = [
  ["spatial", "Spatial", "#spatial", '[aria-label="Devices on the spatial map"] [data-device]'],
  ["depth", "Depth camera", "#depth", '[aria-label="Camera calibration and connection"]'],
  ["simulation", "Simulation", "#simulation", '[aria-label="Selected run"]'],
  ["integrations", "Integrations", "#integrations", ".int-list, .empty-state, .empty"],
  ["runs", "Run history", "#runs", 'table[aria-label="Simulation records"] tbody tr, .empty-state'],
  ["studies", "Studies", "#studies", ".study-pipeline, .study-page .empty"],
  ["data", "Datasets", "#data", ".ds-dcard, .empty-state"],
  ["annotation", "Annotation", "#annotation", '[aria-label="Episodes"], .ds-stage, .empty-state, .ds-page h2'],
  ["augmentation", "Augmentation", "#augmentation", ".ds-page h2, .empty-state"],
  ["training", "Training", "#training", ".view-overview h2, .empty-state"],
  ["metrics", "Training", "?view=metrics#training", ".view-metrics h2, .empty-state"],
  ["foundation", "Training", "?view=foundation#training", ".training h2, .empty-state"],
  ["jobs", "Training", "?view=runs#training", ".training h2, .empty-state"],
  ["benchmarks", "Benchmarks", "#benchmarks", ".ev-page h2, .empty-state"],
  ["compare", "Compare", "#compare", ".ev-page h2, .empty-state"],
  ["arena", "Model arena", "#arena", ".mx-table tbody tr, .empty, .empty-state"],
  ["checkpoints", "Checkpoints", "#checkpoints", 'table[aria-label="Checkpoint registry"] tbody tr, .empty-state'],
  ["access", "Account & access", "#access", ".access-page tbody tr, .empty-state"],
  ["assistant", "Research assistant", "#assistant", "textarea, [contenteditable=true]"],
  ["operator-guide", "User guide", "?topic=start&lang=en#handbook", ".operator-guide article"],
  ["settings", "Settings", "#settings", ".settings-tabs"],
  ["scene-editor", "Scene editor", "?studio=scene#simulation", ".scene-studio h2"],
  [
    "online-asset-library",
    "Online asset library",
    "?studio=scene&assets=online#simulation",
    "div.online-list button[aria-pressed], div.online-list > p",
  ],
  ["scene-recordings", "Scene recordings", "?scope=scene#runs", ".run-history tbody tr, .empty-state, table"],
  ["hub-imports", "Integrations", "?tab=hub#integrations", ".int-list, .empty-state, .int-page h2"],
  ["hardware", "Integrations", "?tab=hardware#integrations", '[aria-label="External observations"]'],
  ["integration-guide", "Integrations", "?tab=contracts#integrations", ".int-guide"],
  ["assistant-settings", "Research assistant", "?view=settings#assistant", ".ras-section h2"],
  ["checkpoint-detail", "", "#checkpoints", "input, select, textarea"],
  ["published-login", "Sign in", "/workbench/#checkpoints", "input[type=password]"],
  ["published-guide", "", "/docs/en/start.html", "article, main"],
  ["published-guide-zh", "", "/docs/zh-CN/start.html", "article, main"],
];
const inspector = {
  "inference-inspector": ".int-list button.int-row",
  "checkpoint-inference": "button",
  "checkpoint-detail": 'table button[aria-label^="Manage "]',
};
const requiredCold = {
  "inference-inspector": "/api/integrations/adapters/",
  "checkpoint-detail": "/api/training/checkpoints",
  "checkpoint-inference": "/manifest",
  "dataset-detail": "/manifest",
  "saved-run": "/status",
  "arena-model": "/api/arena",
  "arena-board": "/api/arena",
  spatial: "/api/monitor",
  depth: "/api/monitor",
  simulation: "/api/runs/library?view=selector",
  integrations: "/api/integrations/adapters",
  runs: "/api/runs/library?view=history",
  studies: "/api/studies/catalog",
  data: "/api/data/versions",
  annotation: "/annotations",
  augmentation: "/augmentation",
  training: "/api/training/vla?view=registry",
  metrics: "/api/training/vla?view=registry",
  foundation: "/api/training/vla",
  jobs: "/api/training/jobs",
  benchmarks: "/api/training/vla?view=registry",
  compare: "/api/training/vla?view=registry",
  arena: "/api/arena",
  checkpoints: "/api/training/checkpoints",
  access: "/api/admin/directory",
  assistant: "/api/ra/sessions",
  "online-asset-library": "/api/scenes/discover",
  "scene-editor": "/api/scenes/catalog",
  "scene-recordings": "/api/scenes/runs",
  "hub-imports": "/api/hub/imports",
  hardware: "/api/hardware/observations",
  "assistant-settings": "/api/ra/settings",
};
const isPrimary = (path, rule) =>
  !rule
    ? false
    : rule.endsWith("/")
      ? path.startsWith(rule)
      : rule.startsWith("/api/")
        ? path === rule
        : path.endsWith(rule);
const report = {
  origin,
  observed_utc: new Date().toISOString(),
  chrome: browser.version(),
  semantics: {
    cold: "New browser context, verified session cookie, empty HTTP and in-page caches; direct navigation. First paint and ready in milliseconds.",
    warm: "Open another page, then click the original sidebar link when available. Use browser Back for nested views and standalone guides. Settings and inspectors reopen their dialog. Each row identifies the return method and whether the document survived. Unknown totals remain null.",
    ready:
      "Visible route landmark after route-owned placeholder clears. A cold data route waits for at least one route-owned response. Additional 1.2 s observation records later transfers; it is excluded from ready time.",
    transfer:
      "Chrome DevTools encodedDataLength including HTTP response headers. Zero-byte cached resources and 304 validators are not counted as repeat downloads. Heavy means at least 256 KiB transferred with no explicit media play or file download.",
    environment:
      "One headless desktop Chrome, system proxy disabled, 1440 × 900 viewport, software WebGL. The origin is independently checked with the supplied CA. Local NordVPN Threat Protection intercepts Chrome traffic on the observed Mac; its opaque same-origin URLs are counted separately. Results describe this connection and saved workspace.",
  },
  routes: [],
};
const save = () => writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
function tracker(page, cdp) {
  let phase = null,
    phaseStart = 0;
  const inflight = new Map();
  cdp.on("Network.requestWillBeSent", (e) => {
    if (!phase || !e.request.url.startsWith(origin + "/")) return;
    const row = {
      url: resource(e.request.url),
      key: hash(e.request.url),
      type: e.type,
      at: e.timestamp,
      startMs: round(performance.now() - phaseStart),
      method: e.request.method,
      bytes: 0,
      received: 0,
      done: false,
    };
    phase.push(row);
    inflight.set(e.requestId, row);
  });
  cdp.on("Network.responseReceived", (e) => {
    const r = inflight.get(e.requestId);
    if (!r) return;
    const h = e.response.headers;
    r.filteredOpaque = r.url.startsWith("/:other-") && e.response.securityDetails?.issuer === "NordVPN Threat Protection";
    Object.assign(r, {
      headersMs: round((e.timestamp - r.at) * 1000),
      status: e.response.status,
      cached: !!(r.cached || e.response.fromDiskCache || e.response.fromPrefetchCache || e.response.fromServiceWorker),
      mime: e.response.mimeType,
    });
    const contentRange = Object.entries(h).find(([n]) => n.toLowerCase() === "content-range")?.[1];
    if (contentRange) r.range = contentRange;
  });
  cdp.on("Network.requestWillBeSentExtraInfo", (e) => {
    const row = inflight.get(e.requestId);
    if (row) row.ifNoneMatch = Object.keys(e.headers).some((key) => key.toLowerCase() === "if-none-match");
  });
  cdp.on("Network.responseReceivedExtraInfo", (e) => {
    const r = inflight.get(e.requestId);
    if (r) r.wire = e.statusCode;
  });
  cdp.on("Network.requestServedFromCache", (e) => {
    const r = inflight.get(e.requestId);
    if (r) r.cached = true;
  });
  cdp.on("Network.dataReceived", (e) => {
    const r = inflight.get(e.requestId);
    if (r) r.received += e.encodedDataLength;
  });
  cdp.on("Network.loadingFinished", (e) => {
    const r = inflight.get(e.requestId);
    if (r) {
      r.done = true;
      r.totalMs = round((e.timestamp - r.at) * 1000);
      r.bytes = e.encodedDataLength;
    }
  });
  cdp.on("Network.loadingFailed", (e) => {
    const r = inflight.get(e.requestId);
    if (r) {
      r.done = true;
      r.cancelled = e.canceled === true;
      r.bytes = r.received;
    }
  });
  return {
    start() {
      phase = [];
      phaseStart = performance.now();
      return phase;
    },
    stop() {
      phase = null;
    },
  };
}
function summarize(rows) {
  const bytes = (r) => (r.cached || r.wire === 304 ? 0 : Math.max(r.bytes || 0, r.received || 0));
  const resourceRows = rows.map((r) => ({
    path: r.url,
    id: r.key,
    status: r.wire ?? r.status ?? null,
    wire_bytes: bytes(r),
    ...(r.ifNoneMatch ? { conditional_etag: true } : {}),
    ...(r.wire === 304 ? { validator_bytes_including_headers: r.bytes || 0, body_bytes: 0 } : {}),
    ...(r.range ? { range: r.range } : {}),
    ...(!r.done ? { open: true } : {}),
  }));
  const timings = rows
    .filter((r) => r.headersMs != null && !r.url.startsWith("/:other-"))
    .map((r) => ({
      path: r.url,
      type: r.type,
      start_ms: r.startMs,
      headers_ms: r.headersMs,
      finished_ms: r.totalMs ?? null,
      wire_bytes: bytes(r),
      status: r.wire ?? r.status,
    }));
  return {
    slowest_api: timings
      .filter((r) => r.path.startsWith("/api/") && r.type !== "EventSource")
      .sort((a, b) => b.headers_ms - a.headers_ms)
      .slice(0, 6),
    largest_dozo_transfers: timings.sort((a, b) => b.wire_bytes - a.wire_bytes).slice(0, 6),
    requests: rows.length,
    dozo_bytes: rows.filter((r) => !r.url.startsWith("/:other-")).reduce((n, r) => n + bytes(r), 0),
    client_filter_opaque: {
      requests: rows.filter((r) => r.filteredOpaque).length,
      wire_bytes: rows.filter((r) => r.filteredOpaque).reduce((n, r) => n + bytes(r), 0),
    },
    wire_bytes: rows.reduce((n, r) => n + bytes(r), 0),
    responses_304: rows.filter((r) => r.wire === 304).length,
    dozo_validator_wire_bytes: rows
      .filter((r) => r.wire === 304 && !r.url.startsWith("/:other-"))
      .reduce((total, r) => total + (r.bytes || 0), 0),
    heavy: resourceRows.filter((r) => r.wire_bytes >= cutoff && !r.path.startsWith("/:other-")),
    archive_media: resourceRows.filter((r) => /\/(trajectory|replay|samples|cloud\.ply)(?:$|\?)/.test(r.path)),
    material_requests: resourceRows
      .filter((r) => r.path === "/api/scenes/asset-material" || r.path === "/api/scenes/asset-mesh")
      .map(({ id, ...row }) => row),
    errors: resourceRows.filter((r) => r.status >= 400),
    open: resourceRows.filter((r) => r.open).map((r) => r.path),
    resourceRows,
  };
}
async function measure(page, t, entry, mode, act) {
  const [key, title, relative, landmark] = entry;
  const rows = t.start();
  const start = performance.now();
  let ui = null,
    ready = null,
    label = "timeout",
    observations = {};
  try {
    await act();
  } catch (error) {
    // A navigation can time out before Chrome even commits a document. Preserve the bytes actually observed.
    t.stop();
    const { resourceRows, ...wire } = summarize(rows);
    return {
      data: {
        ui_ms: null,
        ready_ms: null,
        first_paint_ms: null,
        state: "navigation-error",
        elapsed_ms: round(performance.now() - start),
        failure_kind: error.name,
        observations: {},
        ...wire,
      },
      requests: resourceRows,
    };
  }
  const until = start + 18000;
  do {
    const snapshot = await page.evaluate(
      ({ key, title, landmark }) => {
        const pub = key.startsWith("published-");
        const modal = [
          "settings",
          "inference-inspector",
          "checkpoint-detail",
          "checkpoint-inference",
          "online-asset-library",
        ].includes(key);
        const root = modal
          ? Array.from(document.querySelectorAll('dialog[open], [role="dialog"]:not(dialog)'))
              .filter((e) => e.getClientRects().length > 0)
              .at(-1)
          : pub
            ? document.body
            : document.querySelector("main.app-main");
        if (!root) return {};
        const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
        const gate = root.textContent.match(
          /Workcell access required|No workspace assigned|Sign in to continue|This page could not open/,
        );
        if (gate) return { gated: gate[0] };
        const heading =
          modal && !title
            ? root
            : pub || !title
              ? root.querySelector("h1,h2")
              : Array.from(root.querySelectorAll("h1,h2")).find((h) => h.textContent.trim() === title && visible(h));
        if (!heading) return {};
        const region = modal || pub ? root : root.firstElementChild;
        const busy = Array.from(
          region.querySelectorAll(".pending-page,.loading-state,[aria-busy=true],[role=status],p.label"),
        ).some(
          (x) =>
            visible(x) &&
            !(key === "online-asset-library" && x.closest(".online-card")) &&
            (x.matches(".pending-page,.loading-state,[aria-busy=true]") ||
              /^(Loading|Opening|Reading|Indexing workspace)\b/.test(x.innerText.trim())),
        );
        const body =
          Array.from(root.querySelectorAll(landmark)).some(visible) ||
          Array.from(region.querySelectorAll(".empty")).some(visible);
        const counts = {
          table_rows: region.querySelectorAll("tbody tr").length,
          dataset_cards: region.querySelectorAll(".ds-dcard").length,
          adapter_rows: region.querySelectorAll(".int-row").length,
          comparison_rows: region.querySelectorAll("[role=table] [role=row]").length,
          plotted_charts: region.querySelectorAll(".uplot").length,
        };
        const sensor = key === "spatial" || key === "depth";
        const devices = Array.from(root.querySelectorAll("[data-device]"))
          .filter(visible)
          .map((e) => ({ device: e.dataset.device, state: e.dataset.state || "connecting" }));
        const statuses =
          sensor &&
          (/Monitor unavailable|Offline|Stream unavailable|Camera offline|No signal/i.test(root.innerText) ||
            devices.some((e) => /offline|unavailable|no signal/i.test(e.state)))
            ? "offline-or-partial"
            : sensor && devices.some((e) => /controller only|unverified/i.test(e.state))
              ? "partial-hardware"
              : null;
        const empty =
          /No (?:matching adapters|jobs|datasets|dataset versions|training runs|checkpoints|matching checkpoints|observations|conversations|external devices|runs submitted|registered adapters|saved checkpoints)\b/i.test(
            region.innerText,
          );
        if (devices.length) counts.devices = devices;
        return {
          ui: true,
          ready: body && !busy && !(key === "spatial" && devices.some((d) => /connecting/i.test(d.state))),
          counts,
          state:
            statuses ||
            (empty &&
            (!Object.values(counts).some((n) => typeof n === "number" && n > 0) ||
              (region.querySelector(".empty") && !region.querySelector("tbody input, tbody button")))
              ? "empty"
              : "rendered"),
        };
      },
      { key, title, landmark },
    );
    const now = round(performance.now() - start);
    if (snapshot.gated) {
      label = "gated: " + snapshot.gated;
      ui ??= now;
      break;
    }
    if (snapshot.ui) ui ??= now;
    if (
      snapshot.ready &&
      (mode !== "cold" || !requiredCold[key] || rows.some((r) => isPrimary(r.url, requiredCold[key]) && r.status && r.done))
    ) {
      ready = now;
      label = snapshot.state;
      observations = snapshot.counts;
      break;
    }
    await page.waitForTimeout(28);
  } while (performance.now() < until);
  await page.waitForTimeout(settleMs);
  t.stop();
  const wire = summarize(rows),
    requests = wire.resourceRows;
  delete wire.resourceRows;
  if (key === "online-asset-library") {
    // The catalog can be used before the right-hand poster decodes. Keep the two milestones separate.
    const poster = await page
      .locator(".online-photo")
      .evaluate((photo) => {
        const image = photo.querySelector("img");
        return {
          state: photo.dataset.previewState,
          decoded: !!image?.complete && image.naturalWidth > 0,
          width: image?.naturalWidth || null,
          height: image?.naturalHeight || null,
          url: image?.currentSrc || null,
        };
      })
      .catch(() => null);
    if (poster) {
      const { url, ...dimensions } = poster;
      wire.publisher_poster = { ...dimensions, transfers: url ? requests.filter((row) => row.id === hash(url)) : [] };
    }
  }
  if (key === "published-login") {
    wire.expected_sign_in_challenges = wire.errors.filter((r) => r.path === "/api/auth/session" && r.status === 401).length;
    wire.errors = wire.errors.filter((r) => !(r.path === "/api/auth/session" && r.status === 401));
  }
  const required = requiredCold[key];
  const blocking = required ? requests.filter((r) => isPrimary(r.path, required) && r.status >= 400) : [];
  if (blocking.length) label = "service-error";
  const nav =
    mode === "cold"
      ? await page.evaluate(() => {
          const n = performance.getEntriesByType("navigation")[0],
            ms = (x) => Math.round(x);
          return n
            ? {
                ttfb_ms: ms(n.responseStart),
                document_end_ms: ms(n.responseEnd),
                dom_interactive_ms: ms(n.domInteractive),
                dom_ready_ms: ms(n.domContentLoadedEventEnd),
                fcp_ms: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0) || null,
              }
            : null;
        })
      : null;
  const fcp = nav?.fcp_ms;
  return {
    data: {
      ui_ms: ui,
      ready_ms: ready,
      first_paint_ms: fcp == null ? null : round(fcp),
      state: label,
      observations,
      ...(nav ? { document: nav } : {}),
      ...wire,
    },
    requests,
  };
}

async function discoverDetails() {
  const ctx = await browser.newContext({ storageState: state });
  try {
    const page = await ctx.newPage();
    for (const [base, options] of [
      ["#data", [["dataset-detail", '.ds-dcard a[href*="version="]', '[aria-label="Dataset details"] .stat-grid']]],
      ["#runs", [["saved-run", "a.history-run", ".run-detail h2"]]],
      [
        "#arena",
        [
          ["arena-model", ".mx-name a", ".arp-card, .arp-head"],
          ["arena-board", ".mx-featured", ".ab-page h2, .ab-table, .ar-page h2"],
        ],
      ],
    ]) {
      await page.goto(origin + "/workbench/" + base, { waitUntil: "domcontentloaded" });
      for (const [id, selector, landmark] of options) {
        const anchor = page.locator(selector).first();
        if (
          !(await anchor.waitFor({ timeout: 6000 }).then(
            () => true,
            () => false,
          ))
        ) {
          report.unavailable_detail_examples ??= [];
          report.unavailable_detail_examples.push(id);
          continue;
        }
        const url = new URL(await anchor.getAttribute("href"), page.url());
        if (url.origin !== origin || url.pathname !== "/workbench/") throw Error("Unexpected record location.");
        entries.push([id, "", url.search + url.hash, landmark]);
      }
    }
    const available = await page.evaluate(async () => {
      const load = async (url) => {
        const response = await fetch(url);
        if (!response.ok) throw Error("Could not read the active workspace registry.");
        return response.json();
      };
      const [adapters, training] = await Promise.all([
        load("/api/integrations/adapters"),
        load("/api/training/jobs?view=registry"),
      ]);
      const eligible = new Set(training.recipes.filter((r) => r.inference_available).map((r) => r.id));
      return {
        adapters: adapters.entries.filter((r) => !r.archived).length,
        jobs: training.jobs.length,
        checkpoint: training.jobs.find((r) => r.state === "completed" && r.has_checkpoint && eligible.has(r.recipe))?.id,
      };
    });
    report.discovery_counts = { active_adapters: available.adapters, registered_numerical_jobs: available.jobs };
    if (available.adapters) entries.push(["inference-inspector", "", "#integrations", "textarea"]);
    else {
      report.unavailable_detail_examples ??= [];
      report.unavailable_detail_examples.push("No active adapter registered in this workspace.");
    }
    if (available.checkpoint)
      entries.push([
        "checkpoint-inference",
        "",
        "?view=runs&job=" + encodeURIComponent(available.checkpoint) + "#training",
        "input[type=number]",
      ]);
    else {
      report.unavailable_detail_examples ??= [];
      report.unavailable_detail_examples.push("No eligible numerical checkpoint for the inference form.");
    }
  } finally {
    await ctx.close();
  }
}
// Explicitly preview one named package twice. Searching and previewing never press Download to library.
async function checkAsset(pkg) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(pkg)) throw Error("Provide a public package name without a path.");
  const ctx = await browser.newContext({ storageState: state, viewport: { width: 1440, height: 900 } });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    const t = tracker(page, cdp);
    const headers = [];
    let phase = "entry";
    cdp.on("Network.responseReceived", ({ response }) => {
      const url = new URL(response.url);
      if (url.origin !== origin || !url.pathname.startsWith("/api/scenes/asset-")) return;
      const fields = Object.fromEntries(
        Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value]),
      );
      headers.push({
        phase,
        path: resource(response.url),
        source_package: url.searchParams.get("package") === pkg ? "selected" : "other",
        status: response.status,
        cache_control: fields["cache-control"] ?? null,
        etag_present: !!fields.etag,
        content_type: fields["content-type"] ?? null,
        content_length: fields["content-length"] ?? null,
      });
    });
    await page.goto(origin + "/workbench/?studio=scene&assets=online#simulation");
    const dialog = page.getByRole("dialog", { name: "Online asset library" });
    async function choose() {
      await dialog.getByRole("searchbox", { name: "Find packages" }).fill(pkg);
      await dialog.getByRole("button", { name: "Search packages" }).click();
      const row = dialog.getByRole("button", { name: pkg, exact: true });
      await row.waitFor({ timeout: 30000 });
      const current = (await row.getAttribute("aria-pressed")) === "true";
      const action = dialog.getByRole("button", { name: "Preview in 3D" });
      if (current) await action.waitFor({ timeout: 30000 });
      const requests = t.start();
      const start = performance.now();
      if (current) await action.click();
      else await row.click(); // Choosing a different package activates its interactive 3D view.
      const canvas = dialog.locator(".online-photo[data-preview-state=ready] canvas");
      const settled = await Promise.race([
        canvas.waitFor({ timeout: 180000 }).then(
          () => "rendered",
          () => "timeout",
        ),
        dialog
          .locator(".online-photo[data-preview-state=error]")
          .waitFor({ timeout: 180000 })
          .then(
            () => "preview-error",
            () => "timeout",
          ),
      ]);
      const ms = round(performance.now() - start);
      await page.waitForTimeout(150);
      t.stop();
      const completed = summarize(requests).material_requests;
      return {
        state: settled,
        ready_ms: settled === "rendered" ? ms : null,
        observed_ms: ms,
        canvas_visible: settled === "rendered",
        material_requests: completed,
        total_material_wire_bytes: completed.reduce((bytes, r) => bytes + r.wire_bytes, 0),
        material_notice: (await dialog.locator(".asset-material-note").count()) > 0,
      };
    }
    phase = "first";
    const first = await choose();
    if (!first.canvas_visible) return { package: pkg, first, reopened: null, response_cache_headers: headers };
    phase = "reopen";
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Browse asset sources" }).click();
    return { package: pkg, first, reopened: await choose(), response_cache_headers: headers };
  } finally {
    await ctx.close();
  }
}
const only = process.env.DOZO_ROUTES?.split(",");
function unattempted() {
  const { resourceRows, ...wire } = summarize([]);
  return { ui_ms: null, ready_ms: null, first_paint_ms: null, state: "not-attempted", observations: {}, ...wire };
}
async function run(entry) {
  const [key, , relative] = entry,
    pub = key.startsWith("published-");
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: pub ? undefined : state });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(11000);
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    const t = tracker(page, cdp);
    const url = origin + (relative.startsWith("/") ? relative : "/workbench/" + relative);
    const openInspector = async () => {
      if (key === "checkpoint-inference") await page.getByRole("button", { name: "Run inference", exact: true }).click();
      else await page.locator(inspector[key]).first().click();
    };
    const cold = await measure(page, t, entry, "cold", async () => {
      await page.goto(url, { waitUntil: "commit" });
      if (inspector[key]) await openInspector();
    });
    if (cold.data.state === "navigation-error") {
      return {
        page: key,
        return_method: null,
        same_document_on_return: null,
        cold: cold.data,
        warm: unattempted(),
        repeated_heavy: [],
      };
    }
    const originalDocument = await page.evaluate(() => performance.timeOrigin);
    if (!pub && (await page.getByRole("form", { name: "Sign in" }).isVisible()))
      throw Error("A signed-in production session for this origin is required.");
    let back,
      returnMethod = "browser back";
    if (pub) {
      await page.goto(origin + "/docs/en/workspace.html", { waitUntil: "domcontentloaded" });
      back = () => page.goBack({ waitUntil: "commit" });
    } else if (key === "online-asset-library") {
      await page.keyboard.press("Escape");
      returnMethod = "reopen online library";
      back = () => page.getByRole("button", { name: "Browse asset sources" }).click();
    } else if (inspector[key]) {
      await page.keyboard.press("Escape");
      returnMethod = "reopen inspector";
      back = openInspector;
    } else if (key === "settings") {
      await page.keyboard.press("Escape");
      returnMethod = "settings button";
      back = () =>
        page
          .locator('button[title="Settings"]')
          .first()
          .evaluate((el) => el.click());
    } else {
      const via = key === "checkpoints" ? "Datasets" : "Checkpoints";
      const nav = page.locator("a.nav-link[title='" + via + "']").first();
      await nav.evaluate((el) => el.click());
      await page.getByRole("heading", { name: via, exact: true }).first().waitFor();
      await page.waitForFunction(() => !document.querySelector(".app-main .pending-page"), null, { timeout: 8000 });
      const label =
        { training: "Overview", metrics: "Metrics", foundation: "Foundation models", jobs: "Manage runs" }[key] ?? entry[1];
      const original = page.locator("a.nav-link[title='" + label + "']").first();
      if ((!relative.includes("?") || ["metrics", "foundation", "jobs"].includes(key)) && (await original.count())) {
        returnMethod = "sidebar link";
        back = () => original.evaluate((el) => el.click());
      } else back = () => page.goBack({ waitUntil: "commit" });
    }
    const warm = await measure(page, t, entry, "warm", back);
    const first = new Map(cold.requests.filter((r) => r.wire_bytes >= cutoff).map((r) => [r.id, r]));
    const duplicates = warm.requests
      .filter((r) => r.wire_bytes >= cutoff && !r.path.startsWith("/:other-") && first.has(r.id))
      .map((r) => ({ path: r.path, cold_bytes: first.get(r.id).wire_bytes, warm_bytes: r.wire_bytes }));
    return {
      page: key,
      return_method: returnMethod,
      same_document_on_return: originalDocument === (await page.evaluate(() => performance.timeOrigin)),
      cold: cold.data,
      warm: warm.data,
      repeated_heavy: duplicates,
    };
  } finally {
    await ctx.close();
  }
}
try {
  if (!publicOnly && process.env.DOZO_DETAILS === "1") await discoverDetails();
  const selected = entries.filter(
    (e) =>
      (!only || only.includes(e[0])) &&
      (!publicOnly || e[0].startsWith("published-")) &&
      (publicOnly || e[0] !== "published-login"),
  );
  let index = 0;
  const concurrency = Math.min(3, Math.max(1, Number(process.env.DOZO_CONCURRENCY || 1)));
  report.concurrent_routes = concurrency;
  async function worker() {
    for (;;) {
      const item = selected[index++];
      if (!item) return;
      try {
        const result = await run(item);
        report.routes.push(result);
        console.log(result.page, result.cold.ready_ms, result.warm.ready_ms, result.cold.state, result.warm.state);
      } catch (e) {
        report.routes.push({ page: item[0], probe_error: e.name + ": " + String(e.message).split("\n")[0].slice(0, 150) });
        console.log(item[0], "probe error");
      }
      save();
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (process.env.DOZO_PREVIEW_PACKAGE) {
    try {
      report.deliberate_asset_preview = await checkAsset(process.env.DOZO_PREVIEW_PACKAGE);
      if (!report.deliberate_asset_preview.reopened?.canvas_visible) process.exitCode = 1;
    } catch (error) {
      report.deliberate_asset_preview = {
        package: process.env.DOZO_PREVIEW_PACKAGE,
        probe_error: error.name + ": " + error.message.split("\n")[0],
      };
      process.exitCode = 1;
    }
    save();
  }
  if (
    report.routes.some(
      (r) =>
        r.probe_error ||
        r.cold?.ready_ms == null ||
        r.warm?.ready_ms == null ||
        r.cold?.state === "service-error" ||
        r.warm?.state === "service-error",
    )
  )
    process.exitCode = 1;
} finally {
  await browser.close();
}
