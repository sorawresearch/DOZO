// Run the exact TypeScript module against controlled transfers; no browser disk cache participates.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { transformWithOxc } from "vite";

export async function checkPreviewBytes() {
  const source = await readFile(new URL("../src/studio/previewBytes.ts", import.meta.url), "utf8");
  const {code:js} = await transformWithOxc(source,"previewBytes.ts");
  const browser = new EventTarget();
  globalThis.window = browser;
  const { previewBytes, discardPreviewBytes } = await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"))
    .finally(() => { delete globalThis.window; });
  const actualFetch = globalThis.fetch;
  const calls = new Map(), holds = new Map(), validated = new Map();
  const options = {headers:{"Cache-Control":"private, no-cache, must-revalidate", ETag:'"pinned"'}};
  let forbidden = false;
  globalThis.fetch = async (url, {signal, headers}) => {
    if (forbidden) return new Response(null,{status:403});
    if (headers?.["If-None-Match"] === options.headers.ETag) {
      validated.set(url,(validated.get(url)||0)+1);
      return new Response(null,{status:304,...options});
    }
    calls.set(url, (calls.get(url) || 0) + 1);
    if (url.startsWith("slow")) await new Promise((release,reject) => {
      holds.set(url, {release,signal});
      signal.addEventListener("abort",()=>reject(signal.reason),{once:true});
    });
    if (url === "no-store") return new Response("1234",{headers:{"Cache-Control":"no-store"}});
    return new Response("1234",options);
  };
  const get = (url,limit = 8) => previewBytes(url,new AbortController().signal,limit);
  try {
    const first = await get("a");
    await get("b");
    assert.equal(await get("a"),first);
    assert.equal(validated.get("a"),1, "Reusing resident bytes requires a fresh authorization");
    await get("c");
    await get("b");
    assert.equal(calls.get("b"),2,"evict the least recent entry");
    await get("no-store"); await get("no-store");
    assert.equal(calls.get("no-store"),2);
    await get("oversize",3); await get("oversize",3);
    assert.equal(calls.get("oversize"),2);
    const a = new AbortController(), b = new AbortController();
    const cancelled = previewBytes("slow",a.signal,8);
    const current = previewBytes("slow",b.signal,8);
    a.abort();
    await assert.rejects(cancelled,{name:"AbortError"});
    assert.equal(holds.get("slow").signal.aborted,false);
    holds.get("slow").release();
    const loaded = await current;
    assert.equal(calls.get("slow"),1);
    assert.equal(await get("slow"),loaded);
    discardPreviewBytes("slow",loaded);
    const replacement = get("slow");
    holds.get("slow").release();
    await replacement;
    assert.equal(calls.get("slow"),2,"a failed parse can invalidate the exact resident bytes");
    const only = new AbortController(), orphan = previewBytes("slow-last",only.signal,8);
    only.abort();
    await assert.rejects(orphan,{name:"AbortError"});
    assert.equal(holds.get("slow-last").signal.aborted,true);
    await get("private");
    const previousReader = get("slow-private");
    browser.dispatchEvent(new Event("dozo:session-changed"));
    await assert.rejects(previousReader,{name:"AbortError"});
    assert.equal(holds.get("slow-private").signal.aborted, true);
    await get("private");
    assert.equal(calls.get("private"), 2, "Old workspace bytes must not satisfy the new workspace");
    forbidden = true;
    await assert.rejects(get("private"), /could not be loaded/);
    forbidden = false;
    await get("private");
    assert.equal(calls.get("private"), 3, "Revoked access discards resident bytes");
  } finally {
    globalThis.fetch = actualFetch;
  }
}
