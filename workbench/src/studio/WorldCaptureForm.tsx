import { useState } from "react";
import { Select } from "../ui/Select";
import { sceneRequest, type SceneObject, type SceneRecord } from "./sceneApi";
import { asBase64, examplePath, graspTask, type ExampleLayout, type WorldProfile } from "./worldTransfer";

import { WorldVariationFields, type Variations } from "./WorldVariationFields";

type Props = {
  revision: string;
  scene: SceneRecord;
  profile: WorldProfile;
  disabled: boolean;
  create: (build: (signal: AbortSignal) => Promise<object>) => void;
  onDirty: (value: boolean) => void;
};

export function WorldCaptureForm({ scene, profile, revision, disabled, create, onDirty }: Props) {
  const robots = scene.objects.filter((o) => scene.assets[o.asset_id]?.kind === "robot");
  const targets = scene.objects.filter((o) => o.asset_id === "cube");
  const supports = scene.objects.filter((o) => scene.assets[o.asset_id]?.kind === "table");
  const [name, setName] = useState(scene.name);
  const [robot, setRobot] = useState(robots[0]?.id || "");
  const [target, setTarget] = useState(targets[0]?.id || "");
  const [support, setSupport] = useState(supports[0]?.id || "@ground");
  const [metadata, setMetadata] = useState<File | null>(null);
  const [rgb, setRgb] = useState<File | null>(null);
  const [depth, setDepth] = useState<File | null>(null);
  const [example, setExample] = useState(false);
  const [variations, setVariations] = useState<Variations>({profile:"layout"});
  const [seed, setSeed] = useState(String(profile.defaults.seed));
  const [count, setCount] = useState(String(profile.defaults.count));
  const [offset, setOffset] = useState(String(profile.defaults.offset_xy_m));
  async function upload() {
    if (!metadata) throw Error("Choose the capture metadata JSON.");
    for (const image of [rgb, depth]) {
      if (image && image.size > profile.limits.max_capture_bytes)
        throw Error(image.name + " exceeds the capture image limit.");
    }
    // Embedded PNGs expand on base64 encoding. Reject a large file before allocating its text.
    if (metadata.size > 4 * profile.limits.max_capture_bytes + 65536)
      throw Error("Capture metadata exceeds the upload limit.");
    let capture: Record<string, unknown>;
    try {
      capture = JSON.parse(await metadata.text());
      if (!capture || typeof capture !== "object" || Array.isArray(capture)) throw Error();
    } catch {
      throw Error("Choose a JSON object containing capture metadata.");
    }
    if ((rgb && capture.rgb_png) || (depth && capture.depth_png))
      throw Error("Supply each PNG either inside the JSON or as a separate file.");
    if (rgb) capture.rgb_png = await asBase64(rgb);
    if (depth) capture.depth_png = await asBase64(depth);
    if (!capture.rgb_png) throw Error("Choose an RGB PNG or include rgb_png in the capture metadata.");
    return capture;
  }
  async function sample(signal: AbortSignal) {
    const layout = await sceneRequest<ExampleLayout>(examplePath + "scene.json", undefined, undefined, signal);
    const matches = (chosen: string, asset: string) => {
      const expected = layout.objects.find(o => o.asset_id === asset);
      const actual = scene.objects.find(o => o.id === chosen && o.asset_id === asset);
      const vectors: (keyof Pick<SceneObject, "position_m" | "rotation_deg" | "scale">)[] = ["position_m", "rotation_deg", "scale"];
      return expected && actual && vectors.every(key => actual[key].every((n, i) => Math.abs(n - expected[key][i]) < 0.000001));
    };
    if (support !== "@ground" || scene.objects.length !== layout.objects.length || !matches(robot, "roarm-m3") || !matches(target, "cube"))
      throw Error("The simulated capture belongs to the example layout. Open New scene → World transfer → Load example layout, or upload a capture of this scene.");
    return sceneRequest<Record<string, unknown>>(examplePath + "capture.json", undefined, undefined, signal);
  }
  async function payload(signal: AbortSignal) {
    const capture = example ? await sample(signal) : await upload();
    return {
      scene_id: scene.id,
      name: name.trim(),
      task_id: graspTask,
      robot_id: robot,
      target_id: target,
      support_id: support,
      seed: Number(seed),
      count: Number(count),
      offset_xy_m: Number(offset),
      ...(variations.profile !== "layout" && {variation_profile:variations.profile}),
      ...(variations.observations && {physics_observations:variations.observations}),
      capture,
    };
  }
  return (
    <form
      className="world-form"
      onChange={() => onDirty(true)}
      onSubmit={(e) => {
        e.preventDefault();
        create(payload);
      }}
    >
      <fieldset disabled={disabled}>
        <legend>Reference scene</legend>
        <label className="field">
          Experiment name
          <input required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="world-fields">
          <label className="field">
            Robot
            <Select
              aria-label="Transfer robot"
              value={robot}
              onValueChange={(v) => {
                setRobot(v);
                onDirty(true);
              }}
            >
              {robots.map((o) => (
                <option key={o.id}>{o.id}</option>
              ))}
            </Select>
          </label>
          <label className="field">
            Grasp target
            <Select
              aria-label="Grasp target"
              value={target}
              onValueChange={(v) => {
                setTarget(v);
                onDirty(true);
              }}
            >
              {targets.map((o) => (
                <option key={o.id}>{o.id}</option>
              ))}
            </Select>
          </label>
          <label className="field">
            Support
            <Select
              aria-label="Target support"
              value={support}
              onValueChange={(v) => {
                setSupport(v);
                onDirty(true);
              }}
            >
              <option value="@ground">Ground plane</option>
              {supports.map((o) => (
                <option key={o.id}>{o.id}</option>
              ))}
            </Select>
          </label>
        </div>
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>Camera capture</legend>
        <div className="world-actions">
          <button type="button" className="btn sm" onClick={() => {
            setExample(!example);
            setMetadata(null);
            setRgb(null);
            setDepth(null);
            onDirty(true);
          }}>{example ? "Use my own capture" : "Use simulated capture"}</button>
        </div>
        {example ? <div className="world-evaluation">
          <p className="label">Using the example layout’s MuJoCo RGB and aligned depth. The experiment records the capture origin as simulated.</p>
          <a href={examplePath + "provenance.txt"} target="_blank" rel="noreferrer">View capture provenance</a>
        </div> : <>
        <label className="field">
          Capture metadata (.json)
          <input
            type="file"
            required
            accept=".json,application/json"
            onChange={(e) => setMetadata(e.target.files?.[0] || null)}
          />
        </label>
        <details>
          <summary>Metadata format</summary>
          <p className="label">
            Include device_id, captured_at (ISO date with time zone), origin (measured or simulated), and the
            camera’s 3 × 3 intrinsics. Supply PNG files separately or embed rgb_png and depth_png as base64. Aligned
            16-bit depth requires depth_unit_m. A calibrated capture includes base_from_color, robot_device_id and
            calibration_id. With aligned depth, target_pixel [column, row] identifies the target surface for
            geometric verification. Measured target placement and physical handover also require the recording
            camera’s camera_serial and an independently verified base_registration for the arm.{" "}
            <a href="/docs/en/world-transfer.html" target="_blank" rel="noreferrer">Capture and registration guide</a>
          </p>
        </details>
        <div className="world-fields">
          <label className="field">
            RGB PNG
            <input type="file" accept=".png,image/png" onChange={(e) => setRgb(e.target.files?.[0] || null)} />
          </label>
          <label className="field">
            Aligned depth PNG (optional)
            <input type="file" accept=".png,image/png" onChange={(e) => setDepth(e.target.files?.[0] || null)} />
          </label>
        </div>
        </>}
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>World variations</legend>
        <WorldVariationFields value={variations} revision={revision} update={v=>{setVariations(v);onDirty(true);}}/>
        <div className="world-fields">
          <label className="field">
            Seed
            <input
              required
              type="number"
              min="0"
              max="2147483647"
              value={seed}
              onChange={(e) => setSeed(e.target.value)}
            />
          </label>
          <label className="field">
            Variants
            <input
              required
              type="number"
              min="0"
              max={profile.limits.max_worlds}
              value={count}
              onChange={(e) => setCount(e.target.value)}
            />
          </label>
          <label className="field">
            XY offset limit (m)
            <input
              required
              type="number"
              step="any"
              min="0"
              max={profile.limits.max_offset_m}
              value={offset}
              onChange={(e) => setOffset(e.target.value)}
            />
          </label>
        </div>
      </fieldset>
      {(!robot || !target) && (
        <p className="label">Save a scene with a RoArm-M3 and a yellow cube to create this experiment.</p>
      )}
      <button className="btn primary" disabled={disabled || !name.trim() || !robot || !target || (!metadata && !example)}>
        Create transfer experiment
      </button>
    </form>
  );
}
