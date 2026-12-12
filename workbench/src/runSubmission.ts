import { submissionScope } from "./auth";

const pending = new Map<string, string>();
const prefixes = { study: "study-run-", sweep: "study-sweep-", scene: "scene-run-", vla: "vla-", training: "train-", rsiLine: "rsi-line-" };

async function storageSlot(descriptor: string) {
  const bytes = new TextEncoder().encode(descriptor);
  if (crypto.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return "dozo.submit." + Array.from(digest, x => x.toString(16).padStart(2, "0")).join("");
  }
  // Plain HTTP lab origins lack SubtleCrypto. This lookup hash keeps parameters out of storage;
  // the server independently checks the full request fingerprint before it returns any existing run.
  let hash = 14695981039346656037n;
  for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n);
  return "dozo.submit.http." + bytes.length + "." + hash.toString(16);
}

/** An intent survives reload until its endpoint acknowledges a valid native run ID. */
export async function submitRun<T>(kind: keyof typeof prefixes, revisions: unknown, body: object, send: (key: string) => Promise<T>): Promise<T> {
  const scope = submissionScope();
  const descriptor = JSON.stringify([scope, kind, revisions, body], (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  const slot = await storageSlot(descriptor);
  if (submissionScope().some((value, i) => value !== scope[i]))
    throw Error("The active account or workspace changed. Review the submission and try again.");
  let key = pending.get(slot);
  if (!key) {
    try { key = sessionStorage.getItem(slot) ?? undefined; } catch { /* Storage disabled. */ }
  }
  if (!key) key = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, "0")).join("");
  pending.set(slot, key);
  try { sessionStorage.setItem(slot, key); } catch { /* Memory retains the intent. */ }

  const result = await send(key);
  const id = (result as {id?: unknown} | null)?.id;
  const prefix = prefixes[kind];
  if (typeof id !== "string" || !id.startsWith(prefix) || !/^[a-f0-9]{32}$/.test(id.slice(prefix.length))) {
    throw new Error("The server did not confirm a run ID. Retry to recover this submission.");
  }
  if (pending.get(slot) === key) pending.delete(slot);
  try { if (sessionStorage.getItem(slot) === key) sessionStorage.removeItem(slot); } catch { /* Storage disabled. */ }
  return result;
}
