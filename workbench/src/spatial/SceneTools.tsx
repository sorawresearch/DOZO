// The controls and readouts around the Spatial 3D scene: viewpoint buttons, the layers menu anchor and workcell
// controls (SceneTools), and the status strip with the grid scale, walk hints and step buttons (SceneReadouts).
// Scene.tsx fills them with live controls. main.tsx shows SceneLoading as the Suspense fallback while the renderer
// chunk loads, so the header keeps the same buttons, disabled, until the scene is ready.
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { siteLabels } from "../site";
import { Icon, type IconName } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import { WorkcellControls } from "./WorkcellControls";

/**
 * A viewpoint preset of the virtual camera: "first" is the fitted walkable view from the front, "overview" a fitted
 * three-quarter view, "camera" the color camera's calibrated optical pose and "top" a top-down view.
 */
export type View = "first" | "overview" | "camera" | "top";
// [view, button title, button label, icon or null].
const views: [View, string, string, IconName | null][] = [
  ["first", "Reset first-person view", "First person", "eye"],
  ["overview", "Center view", "Overview", null],
  ["camera", siteLabels.camera + " optical view", siteLabels.camera, null],
  ["top", "Top down", "Top", null],
];
/** Where the scene's chrome goes and which parts of the viewport the Spatial instrument panels cover. */
export type SceneLayout = {
  /** Instrument panels cover the right side; the fitted views shift left to stay clear of them. */
  sideRail?: boolean;
  /** Instrument panels cover the bottom; the fitted views shift up to stay clear of them. */
  bottomRail?: boolean;
  /** The Spatial page header element the tools render into through a portal. Null floats them over the scene. */
  toolbar?: HTMLElement | null;
  /** The status strip element the readouts render into through a portal. Null keeps them inside the stage. */
  statusbar?: HTMLElement | null;
};

/**
 * Keep the same controls in the page header and in a detached scene while the renderer loads.
 *
 * @param props.toolbar Portal target in the page header; null renders the tools floating over the scene.
 * @param props.controls The live scene state. Absent while the renderer loads: every button renders disabled.
 * @param props.controls.view The highlighted viewpoint.
 * @param props.controls.cameraIncluded Whether the camera participates in monitoring; the camera viewpoint is listed only then.
 * @param props.controls.hasWorld Whether the camera's calibrated pose in the workcell frame is known. The camera
 *   viewpoint needs it and says so in its title while disabled.
 * @param props.controls.reset Moves the virtual camera to a viewpoint preset.
 * @param props.controls.layerMenu The anchor wrapping the Layers button and its menu, for outside-click dismissal.
 * @param props.controls.layerToggle The Layers button, which gets focus back when Escape closes the menu.
 * @param props.controls.options Whether the layers menu is open.
 * @param props.controls.toggleLayers Opens or closes the layers menu.
 * @param props.children The layers menu, rendered inside the anchor while it is open.
 */
export function SceneTools({ toolbar, controls, children }: Pick<SceneLayout, "toolbar"> & {
  controls?: {
    view: View;
    cameraIncluded: boolean;
    hasWorld: boolean;
    reset: (id: View) => void;
    layerMenu: RefObject<HTMLDivElement | null>;
    layerToggle: RefObject<HTMLButtonElement | null>;
    options: boolean;
    toggleLayers: () => void;
  };
  children?: ReactNode;
}) {
  const tools = (
    <div className={"scene-tools" + (toolbar ? "" : " floating")}>
      <div role="group" aria-label="Viewpoint" className="seg view-switch">
        {views.filter(([id]) => id !== "camera" || controls?.cameraIncluded).map(([id, title, label, icon]) => (
          <button
            key={id}
            type="button"
            title={controls && id === "camera" && !controls.hasWorld ? title + " · needs the camera's calibrated pose in the workcell" : title}
            aria-pressed={controls?.view === id}
            disabled={!controls || (id === "camera" && !controls.hasWorld)}
            onClick={() => controls?.reset(id)}
          >
            {icon && <Icon name={icon} size={13} />}
            {label}
          </button>
        ))}
      </div>
      <WorkcellControls disabled={!controls} />
      <div className="layers-anchor" ref={controls?.layerMenu}>
        <button ref={controls?.layerToggle}
          className="btn scene-layers"
          title="Scene layers and table fit"
          aria-label="Layers"
          aria-expanded={!!controls?.options}
          aria-controls={controls?.options ? "scene-layers" : undefined}
          disabled={!controls}
          onClick={controls?.toggleLayers}
        >
          <Icon name="layers" size={14} />
          <span className="btn-text">Layers</span>
        </button>
        {children}
      </div>
    </div>
  );
  return toolbar ? createPortal(tools, toolbar) : tools;
}

/**
 * The scene's status strip: status pills, the grid scale and table-fit error, walk hints and step buttons.
 *
 * @param props.statusbar Portal target under the scene; null keeps the readouts inside the stage.
 * @param props.controls The live scene state. Absent while the renderer loads: the buttons render disabled.
 * @param props.controls.fitError Table-plane fit RMSE in meters, shown in millimeters; undefined before a fit.
 * @param props.controls.locked Whether the canvas holds the pointer lock (mouse look).
 * @param props.controls.lookError Whether the browser refused the pointer lock; the hint then suggests dragging.
 * @param props.controls.captureMouse Requests the pointer lock on the canvas.
 * @param props.controls.step Moves the virtual camera along its view direction by a distance in meters (negative steps back).
 * @param props.children Status pills shown before the grid scale.
 */
export function SceneReadouts({ statusbar, controls, children }: Pick<SceneLayout, "statusbar"> & {
  controls?: {
    fitError?: number;
    locked: boolean;
    lookError: boolean;
    captureMouse: () => void;
    step: (distance: number) => void;
  };
  children?: ReactNode;
}) {
  const readouts = (
    <div className="scene-readouts">
      <div className="scene-foot">
        {children}
        <span className="scene-pill grid-scale">
          5 cm grid{controls?.fitError !== undefined ? " · table fit " + (controls.fitError * 1000).toFixed(1) + " mm RMSE" : ""}
        </span>
      </div>
      <div className="walk-hint">
        {controls?.locked ? (
          <span>
            Move the mouse to look · <kbd className="kbd">Esc</kbd> Release
          </span>
        ) : (
          <>
            <span className="key-hint">
              <kbd className="kbd">WASD</kbd> Move
            </span>
            <span className="key-hint">
              <kbd className="kbd">Q/E</kbd> Height
            </span>
            <span className="drag-hint">Drag to look</span>
            <button className="btn sm mouse-look" disabled={!controls} onClick={controls?.captureMouse}>
              <Icon name="eye" size={14} />
              Mouse look
            </button>
          </>
        )}
        {controls?.lookError && (
          <small role="status">Drag to look in this browser.</small>
        )}
        <div className="step-pair">
          <button
            className="btn sm icon-only"
            disabled={!controls}
            onClick={() => controls?.step(0.07)}
            aria-label="Step forward"
            title="Step forward"
          >
            <Icon name="arrow-up" size={14} />
          </button>
          <button
            className="btn sm icon-only"
            disabled={!controls}
            onClick={() => controls?.step(-0.07)}
            aria-label="Step back"
            title="Step back"
          >
            <Icon name="arrow-down" size={14} />
          </button>
        </div>
      </div>
    </div>
  );
  return statusbar ? createPortal(readouts, statusbar) : readouts;
}

/** The Suspense fallback for the scene: a loading state in the same stage, with the tools and readouts disabled. */
export function SceneLoading({ toolbar, statusbar, bottomRail }: SceneLayout) {
  return (
    <div className={"stage scene-stage scene-loading" + (bottomRail ? " scene-with-footer" : "")}>
      <LoadingState label="Loading scene…" />
      <SceneTools toolbar={toolbar} />
      <SceneReadouts statusbar={statusbar} />
    </div>
  );
}
