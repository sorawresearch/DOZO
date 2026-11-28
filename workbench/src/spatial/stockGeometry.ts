// Browsers can discard private HTTP cache entries even when an installed gateway sends an ETag.
// Keep just the fixed vendor URDF/STL sources in the current tab. A new document must
// revalidate each source with the signed-in gateway before using its saved bytes.
const prefix = "dozo.stock-geometry.";
const unpacked = new Map<string,ArrayBuffer>();
let generation = 0;

function forgetMemory() { generation++; unpacked.clear(); }
export function clearStockGeometry() {
  forgetMemory();
  try {
    for (let i=sessionStorage.length-1;i>=0;i--) {
      const key=sessionStorage.key(i);
      if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
    }
  } catch { /* Storage may be inaccessible in a private browser. */ }
}
window.addEventListener("dozo:session-changed",clearStockGeometry);
window.addEventListener("pagehide",forgetMemory);

type Saved = {scope:string; tag:string; size:number; digest:string; bytes:string};
function readSaved(key:string, scope:string | null): Saved | null {
  if (!scope) return null;
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return item?.scope===scope && typeof item.tag==="string" && /^(?:W\/)?"[^"\r\n]*"$/.test(item.tag) && Number.isSafeInteger(item.size) &&
      item.size>0 && /^[a-f0-9]{64}$/.test(item.digest) && typeof item.bytes==="string" && item.bytes.length===4*Math.ceil(item.size/3) ? item : null;
  } catch { return null; }
}
async function fingerprint(buffer:ArrayBuffer) {
  const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",buffer));
  return Array.from(hash,n=>n.toString(16).padStart(2,"0")).join("");
}
async function decode(saved:Saved) {
  const binary=atob(saved.bytes);
  if (binary.length!==saved.size) throw Error("Invalid saved model size.");
  const bytes=new Uint8Array(binary.length);
  for (let i=0;i<bytes.length;i++) bytes[i]=binary.charCodeAt(i);
  if (await fingerprint(bytes.buffer)!==saved.digest) throw Error("Saved model content changed.");
  return bytes.buffer;
}
async function store(key:string,scope:string | null,tag:string | null,source:ArrayBuffer,starting:number) {
  if (!tag || !scope) return;
  try {
    const digest=await fingerprint(source);
    if (generation!==starting) return;
    const bytes=new Uint8Array(source), chunks:string[]=[];
    // Chunk the conversion to avoid the browser's argument-count limit on larger links.
    for (let i=0;i<bytes.length;i+=8192) chunks.push(String.fromCharCode(...bytes.subarray(i,i+8192)));
    sessionStorage.setItem(key,JSON.stringify({scope,tag,size:bytes.length,digest,bytes:btoa(chunks.join(""))}));
  } catch { /* Memory and authorized HTTP reads remain available when the tab quota is full. */ }
}

export async function readStockGeometry(path:string,scope:string | null,signal:AbortSignal) {
  signal.throwIfAborted();
  const url=new URL(path,location.href);
  if (url.origin!==location.origin || !/^\/workbench\/model\/[\w.-]+\.(?:urdf|stl)$/.test(url.pathname)) throw Error("Unexpected stock model path.");
  const key=prefix+url.pathname, memoryKey=JSON.stringify([scope,url.href]);
  const memory=unpacked.get(memoryKey);
  if (memory) return memory;
  const starting=generation;
  const saved=readSaved(key,scope);
  const read=(tag?:string)=>fetch(url.href,{signal,cache:"no-store",headers:tag?{"If-None-Match":tag}:undefined});
  let response=await read(saved?.tag);
  let bytes:ArrayBuffer | undefined;
  if (response.status===304 && saved) {
    try {
      if (response.headers.get("ETag")!==saved.tag) throw Error("The validator changed.");
      bytes=await decode(saved);
    } catch {
      signal.throwIfAborted();
      response=await read();
    }
  }
  if (!bytes) {
    if (!response.ok) {
      if ([401,403,404].includes(response.status)) clearStockGeometry();
      throw Object.assign(Error("HTTP "+response.status),{httpStatus:response.status});
    }
    bytes=await response.arrayBuffer();
    signal.throwIfAborted();
    if (generation===starting) await store(key,scope,response.headers.get("ETag"),bytes,starting);
  }
  signal.throwIfAborted();
  if (generation!==starting) throw new DOMException("Model access changed.","AbortError");
  unpacked.set(memoryKey,bytes);
  return bytes;
}
