// The D455 camera views: the compact live feed on the Workcell page (`Camera`) and the Depth camera page
// (`DepthCamera`) with color and aligned-depth streams, a frozen metric depth inspector, telemetry and
// the factory intrinsics. Images come from the Onboard Computer through the gateway: `/api/rgb.jpg` and
// `/api/depth.jpg` at the publish rate, `/api/remote/*.jpg` downscaled for remote viewing,
// `/api/depth-sample` (raw 16-bit depth) and `/api/calibration`. main.tsx mounts both components.
import { CalibrationWorkflow } from "./CalibrationWorkflow";
import { Select } from "../ui/Select";
import { site, siteLabels } from "../site";
import { retryDelay } from "../catalogReads";
import { useState, useEffect, useRef } from "react";
import { Banner, Icon, PageHeader, Segmented, Skeleton, StatusBadge, Time, useTimeFormat } from "../ui";
import { Chart } from "../Charts";
import { fmt, usePoll, type Metric, type Monitor } from "../data";
import { NO_DATA } from "../hostTelemetry";
type Mode = "rgb" | "depth";
/** Pinhole intrinsics of one optical stream, in pixels: image size, focal lengths and principal point. */
type Intrinsics = {
  width: number;
  height: number;
  fx: number;
  fy: number;
  ppx: number;
  ppy: number;
};
/** `GET /api/calibration`: the camera's firmware, USB link and factory intrinsics. `depth_scale_m` is meters per raw depth unit. */
type Calibration = {
  firmware: string;
  usb: string;
  depth_scale_m: number;
  color_intrinsics: Intrinsics;
  depth_intrinsics: Intrinsics;
};
/** Whether two JPEG payloads are byte-identical, so an unchanged capture is not decoded again. */
function sameFrame(previous: Uint8Array, next: Uint8Array) {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) if (previous[i] !== next[i]) return false;
  return true;
}
/**
 * One polled JPEG stream. Each request waits for the previous one, aims at the configured rate (`publish_fps`
 * for full quality, `remote_fps` for remote) and backs off with `retryDelay` after failures. Polling stops
 * while the tab is hidden and on 401/403, which also clears the shown frame so no protected image stays on
 * screen. Otherwise the last decoded frame stays visible through failures, labeled as the last frame.
 * `full` picks the full-resolution route over the remote one; `online` is the monitor's camera state.
 */
function Feed({
  mode,
  online,
  full,
  pending = false,
}: {
  mode: Mode;
  online: boolean;
  full: boolean;
  /** The device settings or the first monitor reading have not answered: the camera is not known to be offline. */
  pending?: boolean;
}) {
  const [url, setUrl] = useState(""),
    [failed, setFailed] = useState(false),
    [fps, setFps] = useState<number | null>(null);
  // One mounted stream owns its last decoded frame. Pausing the reader must
  // leave that frame visible. A stream/quality change mounts a fresh Feed.
  const image = useRef<{url: string; bytes: Uint8Array | null}>({url:"", bytes:null});
  useEffect(() => () => { URL.revokeObjectURL(image.current.url); }, []);
  useEffect(() => {
    // An offline camera is not polled; the placeholder or the last frame explains why.
    if (!online) { setFailed(true); return; }
    const interval = 1000 / (full ? site.camera.publish_fps : site.camera.remote_fps);
    let active = true, denied = false, reading = false;
    let start = performance.now(), frames = 0, failures = 0;
    let request: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout>;

    async function frame() {
      if (!active || document.hidden || denied || reading) return;
      reading = true;
      const started = performance.now();
      const controller = new AbortController();
      request = controller;
      try {
        const r = await fetch("/api/" + (full ? "" : "remote/") + mode + ".jpg", {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(site.ui.request_timeout_ms)]),
        });
        if (controller.signal.aborted) return;
        if (r.status === 401 || r.status === 403) {
          denied = true;
          URL.revokeObjectURL(image.current.url);
          image.current = {url:"", bytes:null};
          setUrl("");
        }
        if (!r.ok) throw Error();
        const body = await r.blob();
        const bytes = new Uint8Array(await body.arrayBuffer());
        if (controller.signal.aborted) return;
        // The camera can serve the same capture across polls. Decode it once.
        if (!image.current.bytes || !sameFrame(image.current.bytes, bytes)) {
          const next = URL.createObjectURL(body);
          try {
            const img = new Image();
            img.src = next;
            await img.decode();
            if (controller.signal.aborted) return;
            URL.revokeObjectURL(image.current.url);
            image.current = {url:next, bytes};
            setUrl(next);
            frames++;
          } finally {
            if (image.current.url !== next) URL.revokeObjectURL(next);
          }
        }
        // The shown rate counts new decoded frames per second, not requests.
        const now = performance.now();
        if (now - start >= 1000) {
          setFps(Math.round(10000 * frames / (now - start)) / 10);
          start = now;
          frames = 0;
        }
        failures = 0;
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) {
          failures++;
          setFailed(true);
        }
      } finally {
        reading = false;
        request = null;
        if (active && !document.hidden && !denied) {
          const delay = failures ? retryDelay(failures) : Math.max(0, interval - (performance.now() - started));
          timer = setTimeout(frame, controller.signal.aborted ? 0 : delay);
        }
      }
    }
    function visibility() {
      clearTimeout(timer);
      if (document.hidden) request?.abort();
      else {
        start = performance.now();
        frames = 0;
        void frame();
      }
    }
    document.addEventListener("visibilitychange", visibility);
    void frame();
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", visibility);
      clearTimeout(timer);
      request?.abort();
    };
  }, [mode, online, full]);
  return (
    <div className="camera-screen">
      {url ? (
        <>
          <img src={url} alt={siteLabels.camera + " " + mode + " feed"} />
          <small className={"frame-rate" + (!online || failed ? " stale" : "")}>{!online ? "Last frame · No live camera signal" : failed ? "Last frame · Reconnecting" : fmt(fps) + " image updates/s"}</small>
        </>
      ) : (
        <span className="camera-placeholder" role="status">
          {!pending && (!online || failed) ? "Camera unavailable" : "Connecting to camera…"}
          <small>
            {siteLabels.camera} · {mode === "rgb" ? "Color" : "Aligned depth"}
          </small>
        </span>
      )}
    </div>
  );
}
/** The preview quality select: the downscaled remote stream or the camera's full resolution. */
function Quality({
  full,
  setFull,
}: {
  full: boolean;
  setFull: (v: boolean) => void;
}) {
  return (
    <Select
      className="quality-select"
      aria-label="Preview quality"
      value={full ? "full" : "remote"}
      onValueChange={(value) => setFull(value === "full")}
    >
      <option value="remote">Remote · {site.camera.remote_width} × {site.camera.remote_height}</option>
      <option value="full">Full · {site.camera.width} × {site.camera.height}</option>
    </Select>
  );
}
/**
 * The compact camera panel on the Workcell page: a Color/Aligned depth switch, the quality select and one
 * live `Feed`, plus a link to the Depth camera page.
 * @param props.online Whether the latest monitor reading reports the camera online.
 * @param props.pending True while device settings or the first monitor reading are outstanding, so the
 *   panel says "Connecting" rather than "Camera unavailable".
 */
export function Camera({ online, pending = false }: { online: boolean; pending?: boolean }) {
  const [mode, setMode] = useState<Mode>("rgb"),
    [full, setFull] = useState(false);
  // The feed's key changes with stream and quality, remounting it so one stream never shows another's frame.
  return (
    <div className="camera-panel">
      <div className="camera-tools">
        <Segmented
          label="Camera stream"
          value={mode}
          onChange={setMode}
          options={[
            ["rgb", "Color"],
            ["depth", "Aligned depth"],
          ]}
        />
        <Quality full={full} setFull={setFull} />
      </div>
      <Feed key={mode + full} mode={mode} online={online} full={full} pending={pending} />
      <a className="sensor-line" href="../#depth">
        <Icon name="depth" size={14} />
        Open depth camera
        <Icon name="arrow-right" size={13} />
      </a>
    </div>
  );
}
/** A frozen depth frame from `/api/depth-sample`: raw row-major units, size in pixels, meters per unit, capture time (s since the epoch). */
type Sample = {
  pixels: Uint16Array;
  width: number;
  height: number;
  scale: number;
  time: number;
};
// Depth colors run from the brightest scale step at the near limit to the darkest at the far limit (meters).
const nearM = 0.2,
  farM = 2;
/** Parse a `#rrggbb` CSS color into its channels. */
function rgb(hex: string) {
  const n = parseInt(hex.trim().slice(1, 7), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
/**
 * The frozen depth inspector: paints the sample with the theme's `--scale-1..5` ramp (pixels without a
 * return take `--bg`) and reads the distance in meters under a clicked pixel, starting at the center.
 */
function Inspection({ sample }: { sample: Sample }) {
  const canvas = useRef<HTMLCanvasElement>(null),
    [xy, setXY] = useState<[number, number]>([
      Math.floor(sample.width / 2),
      Math.floor(sample.height / 2),
    ]);
  useEffect(() => {
    const node = canvas.current!,
      css = getComputedStyle(node),
      stops = [5, 4, 3, 2, 1].map((k) => rgb(css.getPropertyValue("--scale-" + k))),
      empty = rgb(css.getPropertyValue("--bg"));
    const ctx = node.getContext("2d")!,
      frame = ctx.createImageData(sample.width, sample.height);
    sample.pixels.forEach((n, i) => {
      const j = i * 4;
      let c = empty;
      if (n) {
        const t = Math.max(0, Math.min(1, (n * sample.scale - nearM) / (farM - nearM))) * 4,
          k = Math.min(3, Math.floor(t)),
          f = t - k;
        c = stops[k].map((v, ch) => v + (stops[k + 1][ch] - v) * f);
      }
      frame.data[j] = c[0];
      frame.data[j + 1] = c[1];
      frame.data[j + 2] = c[2];
      frame.data[j + 3] = 255;
    });
    ctx.putImageData(frame, 0, 0);
  }, [sample]);
  const n = sample.pixels[xy[1] * sample.width + xy[0]];
  const left = ((xy[0] + 0.5) / sample.width) * 100,
    top = ((xy[1] + 0.5) / sample.height) * 100;
  const reading = n ? fmt(n * sample.scale, 3) + " m" : "No depth return";
  return (
    <div className="inspection">
      <div className="depth-raster">
        <canvas
          ref={canvas}
          width={sample.width}
          height={sample.height}
          aria-label="Frozen metric depth"
          onClick={(e) => {
            const b = e.currentTarget.getBoundingClientRect();
            setXY([
              Math.min(
                sample.width - 1,
                Math.floor(((e.clientX - b.left) * sample.width) / b.width),
              ),
              Math.min(
                sample.height - 1,
                Math.floor(((e.clientY - b.top) * sample.height) / b.height),
              ),
            ]);
          }}
        />
        <span className="cross-v" style={{ left: left + "%" }} />
        <span className="cross-h" style={{ top: top + "%" }} />
        <i style={{ left: left + "%", top: top + "%" }} />
        <span
          className="distance-pill mono"
          data-empty={!n}
          data-flip-x={left > 70}
          data-flip-y={top < 20}
          style={{ left: left + "%", top: top + "%" }}
        >
          {reading}
        </span>
        <span className="depth-legend mono" aria-label={`Depth colors from ${nearM} m to ${farM} m`}>
          {nearM.toFixed(1)} m
          <span aria-hidden="true">
            {[5, 4, 3, 2, 1].map((k) => (
              <span key={k} style={{ background: `var(--scale-${k})` }} />
            ))}
          </span>
          {farM.toFixed(1)} m
        </span>
      </div>
      <output className="mono">
        Pixel ({xy[0]}, {xy[1]}) · {reading} · captured{" "}
        <Time at={sample.time} style="time-seconds" />
      </output>
    </div>
  );
}
/** Show the card's live screen or depth raster in browser fullscreen; a refusal is ignored. */
const fullView = (button: HTMLElement) =>
  button
    .closest(".depth-card")
    ?.querySelector<HTMLElement>(".camera-screen, .depth-raster")
    ?.requestFullscreen()
    .catch(() => {});
/**
 * The Depth camera page: live Color and Aligned depth cards, a frozen metric depth inspector, camera
 * telemetry, trend charts and the calibration table with the calibration workflow.
 * @param props.monitor The current monitor reading, or null while none is current.
 * @param props.last The last reading ever received, kept for "last observed" labels and stats.
 * @param props.rows Telemetry samples for the camera, depth and gap charts.
 * @param props.historyLive Whether the telemetry history is still streaming.
 * @param props.pending True until the first monitor reading answers.
 * @param props.admitted Whether device settings include the camera; `/api/calibration` is polled only then.
 */
export function DepthCamera({
  monitor,
  last,
  rows = [],
  historyLive,
  pending = false,
  admitted = true,
}: {
  monitor: Monitor | null;
  last: Monitor | null;
  rows?: Metric[];
  historyLive: boolean;
  /** The first monitor reading has not answered. */
  pending?: boolean;
  /** The device settings include the camera. Its calibration is not requested before they say so. */
  admitted?: boolean;
}) {
  const [full, setFull] = useState(false),
    [sample, setSample] = useState<Sample | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const clock = useTimeFormat();
  const { data: cal, error: calError } = usePoll<Calibration>(admitted ? "/api/calibration" : null, site.ui.calibration_poll_ms);
  const camera = last?.camera,
    online = !!monitor?.camera.online,
    metric = last?.metrics,
    // The same rule as Hardware status: the service answers, but no frame arrived to measure.
    silent = online && !!metric?.rates && !((metric.rates.capture ?? 0) > 0);
  // Fetch one raw depth frame. Its size, scale and capture time come in headers and must agree with the body.
  async function inspect() {
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/depth-sample", {
        cache: "no-store",
        signal: AbortSignal.timeout(site.ui.action_timeout_ms),
      });
      if (!r.ok) throw Error();
      const width = Number(r.headers.get("X-Depth-Width")),
        height = Number(r.headers.get("X-Depth-Height")),
        scale = Number(r.headers.get("X-Depth-Scale-M")),
        time = Number(r.headers.get("X-Depth-Time"));
      const pixels = new Uint16Array(await r.arrayBuffer());
      if (
        !(
          width > 0 &&
          height > 0 &&
          pixels.length === width * height &&
          scale > 0 &&
          time > 0
        )
      )
        throw Error();
      setSample({ pixels, width, height, scale, time });
    } catch {
      setError("Fresh metric depth unavailable");
    } finally {
      setBusy(false);
    }
  }
  const stats: [string, string, string][] = [
    [
      "Center distance",
      camera && camera.center_40x40_median_m! > 0
        ? fmt(camera!.center_40x40_median_m, 3)
        : "—",
      "m",
    ],
    ["Valid depth", fmt(metric?.depth_percent), "%"],
    ["Capture", fmt(metric?.rates?.capture), "fps"],
    ["Frame gaps", fmt(metric?.rates?.gaps), "/ s"],
    ["Sample age", fmt(camera?.age_s, 2), "s"],
    ["Depth scale", fmt(cal && cal.depth_scale_m * 1000, 3), "mm / unit"],
  ];
  return (
    <section className="page depth-page">
      <PageHeader title={siteLabels.camera}>
        <StatusBadge
          status={silent ? "device" : online ? "online" : "offline"} tone={silent ? "warn" : undefined}
          label={silent ? NO_DATA : online ? "Live · " + fmt(camera?.age_s, 2) + " s" : pending && !last ? "Connecting…" : monitor ? "Camera offline" : last ? "No signal · Last observed " + clock(last.updated_unix_s, "time-seconds") : "Awaiting camera"}
        />
        <label className="quality-field">
          <span className="label">Preview quality</span>
          <Quality full={full} setFull={setFull} />
        </label>
      </PageHeader>
      <div className="depth-pair">
        <section className="card depth-card" aria-label="Color">
          <header className="depth-card-head">
            <Icon name="camera" size={16} />
            <h2 className="h2">Color</h2>
            <button className="btn icon-only" aria-label="Expand Color" title="Expand Color" onClick={(e) => fullView(e.currentTarget)}>
              <Icon name="expand" size={14} />
            </button>
          </header>
          <Feed key={String(full)} mode="rgb" online={online} full={full} pending={pending} />
        </section>
        <section className={"card depth-card" + (sample ? " frozen" : "")} aria-label="Aligned depth">
          <header className="depth-card-head">
            <Icon name="depth" size={16} />
            <h2 className="h2">Aligned depth</h2>
            {sample && (
              <span className="label frozen-note">Frame frozen · click a pixel to read its distance</span>
            )}
            <button
              className={"btn" + (sample ? " primary" : "")}
              disabled={busy || (!online && !sample)}
              onClick={() => (sample ? setSample(null) : inspect())}
            >
              <Icon name={sample ? "play" : busy ? "running" : "crosshair"} size={13} stroke={sample ? 2 : 1.6} />
              {sample ? "Resume live" : busy ? "Loading…" : "Inspect a frame"}
            </button>
            {!sample && (
              <button className="btn icon-only" aria-label="Expand Aligned depth" title="Expand Aligned depth" onClick={(e) => fullView(e.currentTarget)}>
                <Icon name="expand" size={14} />
              </button>
            )}
          </header>
          {sample ? (
            <Inspection sample={sample} />
          ) : (
            <Feed key={String(full)} mode="depth" online={online} full={full} pending={pending} />
          )}
        </section>
      </div>
      {error && (
        <Banner
          tone="danger"
          action={
            <button className="text-btn tone-danger" onClick={inspect} disabled={busy || !online}>
              Retry
            </button>
          }
        >
          <b>{error}</b>
          <span className="banner-muted"> · the camera did not return a current depth frame. Live views keep streaming.</span>
        </Banner>
      )}
      <dl className="stat-grid camera-stats" aria-label="Camera telemetry">
        {stats.map(([label, value, unit]) => (
          <div key={label}>
            <dt className="label">{label}</dt>
            <dd className="stat-value">
              {value}
              <small>{unit}</small>
            </dd>
          </div>
        ))}
      </dl>
      <div className="depth-trends">
        {(["camera", "depth", "gaps"] as const).map((id) => (
          <section className="card chart-card" key={id}>
            <Chart id={id} rows={rows} live={online && historyLive} />
          </section>
        ))}
      </div>
      <section className="card calibration-card" aria-label="Camera calibration and connection">
        <div className="card-head">
          <h2>Camera calibration and connection</h2>
          {cal && (
            <span className="label">
              Firmware <span className="mono">{cal.firmware}</span> · USB <span className="mono">{cal.usb}</span>
            </span>
          )}
          <span className="spacer" />
          <CalibrationWorkflow />
          <a className="btn" href="/api/calibration" target="_blank" rel="noreferrer">
            <Icon name="external" size={14} />
            Calibration JSON
          </a>
        </div>
        <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  {["Optical frame", "Resolution", "fx", "fy", "cx", "cy"].map((k, i) => (
                    <th key={k} className={i > 1 ? "num" : undefined} scope="col">
                      {k}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {!cal && <tr><td colSpan={6}>
                  {calError ? <p className="calibration-empty label" role="status">Calibration unavailable · {calError}</p>
                    : <div className="calibration-empty" aria-label="Loading calibration"><Skeleton width="60%" /><Skeleton width="45%" /></div>}
                </td></tr>}
                {cal && (["color", "depth"] as const).map((k) => {
                  const i = cal[k === "color" ? "color_intrinsics" : "depth_intrinsics"];
                  return (
                    <tr key={k}>
                      <th scope="row">{k}</th>
                      <td className="mono">
                        {i.width} × {i.height}
                      </td>
                      {[i.fx, i.fy, i.ppx, i.ppy].map((v, n) => (
                        <td key={n} className="num">
                          {fmt(v, 2)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
        </div>
      </section>
    </section>
  );
}
