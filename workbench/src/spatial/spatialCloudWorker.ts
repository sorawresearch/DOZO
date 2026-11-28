// Decode each measured cloud away from the UI thread. The main thread only uploads
// a new measurement; an identical republished capture confirms freshness.
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";

export type CloudSample = {
  id: number;
  position?: Float32Array<ArrayBuffer>;
  color?: Float32Array<ArrayBuffer>;
  error?: string;
};

const loader = new PLYLoader();
let previous: Uint8Array | null = null;
let id = 0;

function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

self.onmessage = ({data}: MessageEvent<{buffer: ArrayBuffer; applied: number | null}>) => {
  const bytes = new Uint8Array(data.buffer);
  if (previous && data.applied === id && sameBytes(bytes, previous)) {
    self.postMessage({id});
    return;
  }
  try {
    const source = loader.parse(data.buffer);
    const position = source.getAttribute("position").array as Float32Array<ArrayBuffer>;
    const color = source.getAttribute("color")?.array as Float32Array<ArrayBuffer> | undefined;
    previous = bytes;
    const sample: CloudSample = {id: ++id, position, color};
    self.postMessage(sample, {transfer: color ? [position.buffer, color.buffer] : [position.buffer]});
  } catch {
    self.postMessage({error: "Invalid depth point cloud."});
  }
};
