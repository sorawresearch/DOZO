// Chromium may skip its disk cache for large responses. Revalidate retained GLB
// bytes with the gateway before giving them to a new gallery or scene reader.
type CachedPreview = { bytes: ArrayBuffer; etag: string };
const finished = new Map<string, CachedPreview>();
let total = 0, budget = 0;
type Transfer = { controller: AbortController; readers: number; result: Promise<ArrayBuffer> };
const pending = new Map<string, Transfer>();

function clearPreviewCache() {
  for (const transfer of pending.values()) transfer.controller.abort();
  pending.clear();
  finished.clear();
  total = 0;
}
if (typeof window !== "undefined") {
  window.addEventListener("dozo:session-changed", clearPreviewCache);
  window.addEventListener("pagehide", clearPreviewCache);
}

function trim() {
  for (const [key, entry] of finished) {
    if (total <= budget) break;
    finished.delete(key);
    total -= entry.bytes.byteLength;
  }
}

function setBudget(bytes: number) {
  budget = Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
  trim();
}

export function discardPreviewBytes(url: string, bytes: ArrayBuffer) {
  if (finished.get(url)?.bytes === bytes) {
    finished.delete(url);
    total -= bytes.byteLength;
  }
}

async function read(url: string, signal: AbortSignal) {
  const saved = finished.get(url);
  const response = await fetch(url, {
    signal, cache: "no-store", headers: saved ? { "If-None-Match": saved.etag } : undefined,
  });
  signal.throwIfAborted();
  if (response.status === 304 && saved && response.headers.get("ETag") === saved.etag) {
    if (finished.get(url) === saved) {
      finished.delete(url);
      finished.set(url, saved);
    }
    return saved.bytes;
  }
  if (!response.ok) {
    if (saved && [401, 403, 404, 410].includes(response.status)) discardPreviewBytes(url, saved.bytes);
    const info = await response.json().catch(() => null);
    throw Object.assign(new Error(info?.error || "The model preview could not be loaded."), { httpStatus: response.status });
  }
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  if (saved) discardPreviewBytes(url, saved.bytes);
  const cache = response.headers.get("Cache-Control") || "";
  const etag = response.headers.get("ETag");
  if (response.status === 200 && bytes.byteLength && bytes.byteLength <= budget
      && etag && /\bprivate\b/i.test(cache) && /\bmust-revalidate\b/i.test(cache) && !/\bno-store\b/i.test(cache)) {
    // The URL includes the repository revision, USD entry point and conversion profile.
    finished.set(url, { bytes, etag });
    total += bytes.byteLength;
    trim();
  }
  return bytes;
}

export async function previewBytes(url: string, signal: AbortSignal, limit: number) {
  signal.throwIfAborted();
  setBudget(limit);
  let transfer = pending.get(url);
  if (!transfer) {
    const controller = new AbortController();
    const started = { controller, readers: 0, result: read(url, controller.signal) };
    started.result = started.result.finally(() => {
      if (pending.get(url) === started) pending.delete(url);
    });
    transfer = started;
    pending.set(url, transfer);
  }
  transfer.readers++;
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([transfer.result, cancelled]);
  } finally {
    signal.removeEventListener("abort", stop);
    // Each view may leave independently while another still needs the same request.
    if (--transfer.readers === 0 && pending.get(url) === transfer) {
      pending.delete(url);
      transfer.controller.abort();
    }
  }
}
