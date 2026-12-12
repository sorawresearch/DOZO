import { useEffect, useRef, useState } from "react";
import { type SceneRecord, sceneApi, sceneRequest, studioHref } from "./sceneApi";

type Reconstruction = { scene: SceneRecord; mesh_url: string; obj_url: string; bundle_url: string };
const api = sceneApi + "/reconstructions";
const byteLimit = 16 * 1024 * 1024;

function encode(file: File): Promise<{name:string;data_base64:string}> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(Error("The camera file could not be read."));
    reader.onload = () => resolve({name:file.name, data_base64:String(reader.result).split(",")[1]});
    reader.readAsDataURL(file);
  });
}

export function ObservationReconstruction({revision, disabled}: {revision:string; disabled:boolean}) {
  const [bundle, chooseBundle] = useState<File|null>(null);
  const [stride,setStride]=useState(1), [holdout,setHoldout]=useState(4);
  const [settings, chooseSettings] = useState<File|null>(null);
  const [media, chooseMedia] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Reconstruction|null>(null);
  const [error, fail] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    const cancel = () => pending.current?.abort();
    window.addEventListener("dozo:session-changed", cancel);
    return () => { window.removeEventListener("dozo:session-changed", cancel); cancel(); };
  }, []);
  async function submit(mode:"example"|"bundle"|"media") {
    if (disabled || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    fail("");
    try {
      let body: object;
      if(mode === "example") body = {example:true};
      else if (mode === "bundle" && bundle) {
        if (bundle.size > byteLimit) throw Error("The view bundle exceeds 16 MiB.");
        body = JSON.parse(await bundle.text());
      } else if (mode === "media" && settings && media.length) {
        if (settings.size + media.reduce((sum,f)=>sum+4*Math.ceil(f.size/3),0) > byteLimit)
          throw Error("Choose smaller images or a shorter clip. The encoded request must fit within 16 MiB.");
        body = {camera_capture:{settings:JSON.parse(await settings.text()),files:await Promise.all(media.map(encode)),video_stride:stride,holdout_every:holdout}};
      } else return;
      // File reads can outlive this dialog or its workspace. Never start a write
      // with the credentials of the next session.
      if (controller.signal.aborted) return;
      const saved = await sceneRequest<Reconstruction>(api, revision, body, controller.signal);
      if (!controller.signal.aborted) setResult(saved);
    } catch(e) {
      if (!controller.signal.aborted) fail(e instanceof Error ? e.message : String(e));
    } finally { pending.current = null; setBusy(false); }
  }
  return <details className="world-evaluation"><summary>Reconstruct from camera observations</summary>
    <p className="label">Capture the stationary object from several sides. Keep the measured calibration board visible, or import views with known camera poses. The fitter reserves a separate view to measure reconstruction quality.</p>
    <button type="button" className="btn sm" disabled={busy||disabled} onClick={()=>void submit("example")}>Reconstruct simulator example</button>
    <details><summary>Upload photographs or video</summary>
      <p><a href="/docs/examples/world-transfer/charuco-board.png" download>Calibration board</a> · <a href="/docs/examples/world-transfer/charuco-settings.json" download>Example capture settings</a></p>
      <label className="field">Capture settings (JSON)<input type="file" accept=".json" disabled={busy} onChange={e=>chooseSettings(e.target.files?.[0]||null)}/></label>
      <label className="field">Photos or video<input type="file" multiple accept="image/*,video/*" disabled={busy} onChange={e=>chooseMedia(Array.from(e.target.files||[]))}/></label>
      <label className="field">Sample every N video frames<input type="number" min={1} max={1000} value={stride} onChange={e=>setStride(Number(e.target.value))}/></label>
      <label className="field">Hold out every Nth view<input type="number" min={2} max={23} value={holdout} onChange={e=>setHoldout(Number(e.target.value))}/></label>
      <button type="button" className="btn sm" disabled={disabled||busy||!settings||!media.length} onClick={()=>void submit("media")}>Reconstruct camera capture</button>
    </details>
    <details><summary>Import calibrated views</summary>
      <label className="field">View bundle (JSON)<input type="file" accept=".json,application/json" disabled={busy} onChange={e=>chooseBundle(e.target.files?.[0]||null)}/></label>
      <button type="button" className="btn sm" disabled={disabled||busy||!bundle} onClick={()=>void submit("bundle")}>Reconstruct scene</button>
    </details>
    <a href="/docs/en/photo-reconstruction.html" target="_blank" rel="noreferrer">Prepare camera inputs</a>
    {busy && <p role="status">Reconstructing the scene…</p>}
    {error && <p role="alert">{error}</p>}
    {result && <p role="status">Scene saved. <a href={studioHref(result.scene.id)}>Open editable scene</a> · <a href={api+"/"+result.scene.id} target="_blank" rel="noreferrer">View reconstruction measurements</a> · <a href={result.mesh_url} download>USD mesh</a> · <a href={result.obj_url} download>OBJ mesh</a> · <a href={result.bundle_url} download>Source views</a></p>}
  </details>;
}
