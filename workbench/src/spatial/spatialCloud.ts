import { BufferAttribute, BufferGeometry, DynamicDrawUsage, type Points, type TypedArrayConstructor } from "three";

// Each D455 PLY is a complete measurement. Grow GPU storage only when the next
// sample no longer fits, then upload the measured prefix on subsequent frames.
export function updateCloudBuffers(points: Points, sample: BufferGeometry) {
  const position = sample.getAttribute("position") as BufferAttribute;
  const color = sample.getAttribute("color") as BufferAttribute | undefined;
  const old = points.geometry;
  const previous = old.getAttribute("position");
  const previousColor = old.getAttribute("color");
  if (!previous || position.count > previous.count || position.array.constructor !== previous.array.constructor ||
      color?.array.constructor !== previousColor?.array.constructor) {
    const capacity = Math.max(1, 2 ** Math.ceil(Math.log2(Math.max(1, position.count))));
    const next = new BufferGeometry();
    for (const [name, source] of [["position", position], ["color", color]] as const) {
      if (!source) continue;
      const ArrayType = source.array.constructor as TypedArrayConstructor;
      next.setAttribute(name, new BufferAttribute(new ArrayType(capacity * source.itemSize), source.itemSize, source.normalized)
        .setUsage(DynamicDrawUsage));
    }
    points.geometry = next;
    old.dispose();
  }
  for (const [name, source] of [["position", position], ["color", color]] as const) {
    if (!source) continue;
    const target = points.geometry.getAttribute(name) as BufferAttribute;
    target.array.set(source.array);
    target.clearUpdateRanges();
    target.addUpdateRange(0, source.array.length);
    target.needsUpdate = true;
  }
  points.geometry.setDrawRange(0, position.count);
}

// The camera has at most one in-flight sample. Dropping the worker on unmount
// also releases its one retained input and any outstanding decode.
export function cloudDecoder() {
  let worker: Worker | undefined;
  let rejectPending: ((error: Error) => void) | undefined;
  function close() {
    worker?.terminate();
    worker = undefined;
    rejectPending?.(new DOMException("Cloud decoding stopped.", "AbortError"));
    rejectPending = undefined;
  }
  return {
    read(buffer: ArrayBuffer, applied: number | null) {
      worker ??= new Worker(new URL("./spatialCloudWorker.ts", import.meta.url), {type: "module"});
      const reader = worker;
      return new Promise<import("./spatialCloudWorker").CloudSample>((resolve, reject) => {
        rejectPending = reject;
        reader.onmessage = ({data}) => {
          rejectPending = undefined;
          if (data.error) reject(new Error(data.error));
          else resolve(data);
        };
        reader.onerror = close;
        reader.postMessage({buffer, applied}, [buffer]);
      });
    },
    close,
  };
}
