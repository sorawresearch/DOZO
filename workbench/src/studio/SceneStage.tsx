import type { ReactNode } from "react";
import { Icon } from "../ui";

type ViewControls = {
  showGrid: boolean;
  toggleGrid: () => void;
  top: () => void;
  zoom: (inward: boolean) => void;
  fit: () => void;
};

/** The camera controls and canvas footprint are independent of the WebGL module. */
export function SceneStage({ children, view, error }: {
  children: ReactNode;
  view?: ViewControls;
  error?: string;
}) {
  return (
    <div className="studio-stage">
      {children}
      {!error && <>
        <div className="studio-viewtools" role="group" aria-label="Scene view">
          <button type="button" className="icon-btn" aria-label="Grid" title="Grid · 0.1 m"
            disabled={!view} aria-pressed={view?.showGrid ?? true} onClick={view?.toggleGrid}>
            <Icon name="grid" />
          </button>
          <button type="button" className="icon-btn" aria-label="Top view" title="Top view"
            disabled={!view} onClick={view?.top}>
            <Icon name="camera" />
          </button>
        </div>
        <div className="studio-viewtools zoom" role="group" aria-label="Scene zoom">
          <button type="button" className="icon-btn" aria-label="Zoom in" title="Zoom in"
            disabled={!view} onClick={() => view?.zoom(true)}>
            <Icon name="plus" />
          </button>
          <button type="button" className="icon-btn" aria-label="Zoom out" title="Zoom out"
            disabled={!view} onClick={() => view?.zoom(false)}>
            <Icon name="minus" />
          </button>
          <button type="button" className="icon-btn" aria-label="Fit scene" title="Fit scene"
            disabled={!view} onClick={view?.fit}>
            <Icon name="crosshair" />
          </button>
        </div>
      </>}
      <span className="studio-axis">Z up · meters</span>
    </div>
  );
}
