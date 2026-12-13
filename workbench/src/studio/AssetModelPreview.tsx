import { useEffect, useRef, useState } from "react";
import { temporaryReadFailure } from "../catalogReads";
import { Icon } from "../ui";
import type { createPreviewRenderer } from "./previewRenderer";

import type { AppearanceNotice } from "./modelAppearance";

type Renderer = ReturnType<typeof createPreviewRenderer>;
type Result = { url: string; error?: string; notice?: AppearanceNotice; loadingMaterials?: boolean };

export function AssetModelPreview({ meshUrl, materialUrl, geometryFirst, thumbnail, poster, pending, label, selectionDelay, cacheBudget }: {
  meshUrl?: string | null;
  materialUrl?: string | null;
  geometryFirst?: boolean;
  thumbnail?: string | null;
  poster?: string | null;
  pending: boolean;
  label: string;
  selectionDelay: number;
  cacheBudget: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const renderer = useRef<Renderer | null>(null);
  const renderedUrl = useRef<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [attempt, retry] = useState(0);
  const [failedPoster, setFailedPoster] = useState("");
  const [failedOriginal, setFailedOriginal] = useState("");
  const [original, showOriginal] = useState("");
  const photo = Boolean(thumbnail && original === thumbnail);
  const image = photo && thumbnail !== failedOriginal ? thumbnail : poster !== failedPoster ? poster : null;
  const selectedUrl = materialUrl || meshUrl;
  const current = result?.url === selectedUrl ? result : null;
  const status = !selectedUrl ? "image" : current?.error ? "error" : current ? "ready" : "loading";

  // Release the WebGL context when the library closes, not when it swaps results.
  useEffect(() => () => {
    renderer.current?.dispose();
    renderer.current = null;
  }, []);

  useEffect(() => {
    if (!selectedUrl || renderedUrl.current !== selectedUrl) {
      showOriginal("");
      setResult(null);
      renderer.current?.clear();
      renderedUrl.current = null;
    }
    if (!selectedUrl) return;
    const url = selectedUrl;
    const controller = new AbortController();
    const slot = host.current!;
    function removeRenderer() {
      renderer.current?.dispose();
      renderer.current = null;
      slot.replaceChildren();
    }
    function lost(event: Event) {
      event.preventDefault();
      slot.removeEventListener("webglcontextlost", lost, true);
      controller.abort();
      removeRenderer();
      renderedUrl.current = null;
      setResult({ url, error: "The graphics context was interrupted." });
    }
    async function load() {
      try {
        const { createPreviewRenderer, loadAppearance, appearanceNotice, disposeModel } = await import("./previewRenderer");
        if (controller.signal.aborted) return;
        if (!renderer.current) {
          const canvas = document.createElement("canvas");
          canvas.tabIndex = 0;
          canvas.setAttribute("role", "group");
          canvas.setAttribute("aria-label", "Interactive 3D asset preview");
          canvas.title = "Arrow keys orbit · Shift + arrows pan · +/− zoom · Home resets view";
          canvas.setAttribute("aria-description", canvas.title);
          slot.replaceChildren(canvas);
          try {
            renderer.current = createPreviewRenderer(canvas);
          } catch {
            slot.replaceChildren();
            throw new Error("WebGL is unavailable in this browser.");
          }
        }
        const staged = geometryFirst && materialUrl && meshUrl && meshUrl !== materialUrl;
        const accessDenied = (error: unknown) => {
          const status = (error as {httpStatus?:number})?.httpStatus;
          return status === 401 || status === 403;
        };
        // A cold material conversion can take much longer than the mesh. The two
        // representations share an origin, so preserve the user's view on upgrade.
        if (staged && renderedUrl.current !== url) {
          try {
            const shape = await loadAppearance(meshUrl, controller.signal, cacheBudget);
            if (controller.signal.aborted) { disposeModel(shape); return; }
            renderer.current.show(shape);
            renderedUrl.current = url;
            setResult({ url, loadingMaterials: true });
          } catch (error) {
            if (accessDenied(error) || controller.signal.aborted) throw error;
            // A separately cached material can still be usable.
          }
        }
        let model, notice: AppearanceNotice | undefined;
        try {
          model = await loadAppearance(url, controller.signal, cacheBudget);
          notice = appearanceNotice(model);
        } catch (error) {
          if (accessDenied(error) || controller.signal.aborted || !materialUrl || !meshUrl || materialUrl === meshUrl) throw error;
          notice = { label: "Geometry only", detail: error instanceof Error ? error.message : "Materials unavailable.", retry: true };
          if (renderedUrl.current === url) {
            setResult({ url, notice });
            return;
          }
          if (staged) throw error;
          model = await loadAppearance(meshUrl, controller.signal, cacheBudget);
        }
        if (controller.signal.aborted) { disposeModel(model); return; }
        renderer.current!.show(model, renderedUrl.current === url);
        renderedUrl.current = url;
        setResult({ url, notice });
      } catch (error) {
        if (!controller.signal.aborted) {
          const detail = error instanceof Error ? error.message : "The geometry could not be loaded.";
          if (renderedUrl.current === url && temporaryReadFailure(error)) {
            setResult({ url, notice:{label:"Showing last preview", detail, retry:true} });
          } else {
            renderer.current?.clear();
            renderedUrl.current = null;
            setResult({ url, error:detail });
          }
        }
      }
    }
    // Context loss does not bubble. Capture also covers a canvas created after import().
    slot.addEventListener("webglcontextlost", lost, true);
    // Browsing past an asset should not start a cold USD conversion on the Simulation Computer.
    const settle = window.setTimeout(() => void load(), selectionDelay);
    return () => {
      window.clearTimeout(settle);
      slot.removeEventListener("webglcontextlost", lost, true);
      controller.abort();
    };
  }, [selectedUrl, meshUrl, materialUrl, geometryFirst, attempt, selectionDelay, cacheBudget]);

  const interactive = status === "ready" && !photo;
  return <div className="online-photo" data-preview-state={status} data-mesh-url={selectedUrl || undefined}>
    <div className="asset-orbit" aria-hidden={!interactive} inert={!interactive} ref={host} />
    {!interactive && image && <img src={image} alt={(pending ? "Package thumbnail of " : "Publisher preview of ") + label}
      onError={() => { if (photo && image === thumbnail) { setFailedOriginal(image); showOriginal(""); } else setFailedPoster(image); }} />}
    {pending && <div className="asset-view-guide" role="status">
      <Icon name="running" size={14} /> Loading package preview…
    </div>}
    {!pending && !interactive && !image && status === "image" && label &&
      <span><Icon name="image" /> Publisher preview unavailable</span>}
    <div className="asset-view-tools">
      {thumbnail && thumbnail !== failedOriginal && !photo && <button className="btn sm" type="button" onClick={() => showOriginal(thumbnail)}>
        <Icon size={14} name="image" />Publisher image
      </button>}
      {photo && status === "ready" && <button className="btn sm" type="button" onClick={() => showOriginal("")}>
        <Icon size={14} name="spatial" />3D view
      </button>}
      {interactive && <button className="icon-btn" aria-label="Reset preview view" title="Reset preview view"
        onClick={() => renderer.current?.fit()}><Icon size={15} name="expand" /></button>}
    </div>
    {interactive && current?.loadingMaterials && <div className="asset-material-note" role="status">
      <Icon name="running" size={14} /> Loading materials…
    </div>}
    {interactive && current?.notice && <div className="asset-material-note" role="status">
      <span title={current.notice.detail}>{current.notice.label}</span>
      {current.notice.retry && <button className="btn sm" onClick={() => retry(n => n + 1)}>Retry materials</button>}
    </div>}
    {interactive && <div className="asset-view-guide">
      <span className="asset-mouse-help">Drag to orbit · Right-drag to pan · Scroll to zoom</span>
      <span className="asset-touch-help">Drag to orbit · Two fingers to pan or zoom</span>
    </div>}
    {status === "loading" && <div className="asset-view-guide" role="status">
      <Icon name="running" size={14} /> {materialUrl ? "Loading model and materials…" : "Loading 3D geometry…"}
    </div>}
    {status === "error" && <div className="asset-view-error" role="status">
      <span title={current?.error}>3D preview unavailable</span>
      <button className="btn sm" onClick={() => retry(n => n + 1)}>Retry 3D preview</button>
    </div>}
  </div>;
}
