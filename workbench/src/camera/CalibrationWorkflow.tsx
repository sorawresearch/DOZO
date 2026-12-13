import { siteLabels } from "../site";
import { useEffect, useRef, useState } from "react";
import { readJson, errorText, unavailableRead } from "../access/api";
import { Banner, Dialog } from "../ui";
import { Select } from "../ui/Select";
import { useDeviceParticipation } from "../hardware/DeviceParticipation";
import { useAuth } from "../auth";
import "./calibration.css";

const base = "/api/calibrations";
type Row = {
  id: string;
  title: string;
  status: "draft" | "validated" | "accepted";
  revision: number;
  pose_count: number;
  owner: string;
};
type Catalog = {
  sessions: Row[];
  permissions: { edit: boolean; accept: boolean };
  camera_serial: string;
  fit_count: number;
  holdout_count: number;
};
type Session = Row & {
  marker: { marker_at_tcp?: boolean; marker_to_tcp_base_mm?: number[] };
  pending: { id: string; slot: number } | null;
  fit_error: string | null;
  poses: { slot: number; pixel: number[]; capture_id: string }[];
  validation: {
    fit_errors_m: number[];
    holdout_errors_m: number[];
    T_arm_A_base_color_optical: number[][];
  } | null;
};

function CalibrationDialog({ close }: { close: () => void }) {
  const admission = useDeviceParticipation();
  const canCapture = admission.current && admission.included("arm_A") && admission.included("camera");
  const [catalog, setCatalog] = useState<Catalog | null>(null),
    [session, setSession] = useState<Session | null>(null);
  const [title, setTitle] = useState(""),
    [mode, setMode] = useState(""),
    [offset, setOffset] = useState(["", "", ""]);
  const [slot, setSlot] = useState(0),
    [pixel, setPixel] = useState(["", ""]),
    [dimensions, setDimensions] = useState<[number, number]>([0, 0]),
    [creating, setCreating] = useState(false);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const selected = useRef<Session | null>(null);
  const [current, setCurrent] = useState(false);
  function failed(e: unknown) {
    setCurrent(false);
    setError(errorText(e));
    if (unavailableRead(e)) {
      selected.current = null;
      setCatalog(null);
      setSession(null);
      setCreating(false);
    }
  }
  function show(result: Session | null, total: number) {
    const unchanged = !!result && selected.current?.id === result.id && selected.current.revision === result.revision;
    selected.current = result;
    setSession(result);
    if (unchanged) return;
    setSlot(
      Math.min(total - 1, result?.pending?.slot ?? result?.pose_count ?? 0),
    );
    setPixel(["", ""]);
  }
  useEffect(() => {
    const cancel = new AbortController();
    setBusy(true);
    setError("");
    void (async () => {
      const list = await readJson<Catalog>(base, { signal: cancel.signal });
      if (cancel.signal.aborted) return;
      const row = list.sessions.find(item => item.id === selected.current?.id) ?? list.sessions[0];
      setCatalog(list);
      if (row?.id !== selected.current?.id) show(null, list.fit_count + list.holdout_count);
      const data = row
        ? await readJson<Session>(base + "/" + row.id, {
            signal: cancel.signal,
          })
        : null;
      if (cancel.signal.aborted) return;
      setCurrent(true);
      show(data, list.fit_count + list.holdout_count);
      setCreating(!data && list.permissions.edit);
    })()
      .catch((e) => {
        if (!cancel.signal.aborted) failed(e);
      })
      .finally(() => {
        if (!cancel.signal.aborted) setBusy(false);
      });
    return () => cancel.abort();
  }, [refresh]);
  const total = (catalog?.fit_count ?? 0) + (catalog?.holdout_count ?? 0);
  function poseName(n: number) {
    const count = catalog!.fit_count;
    return n < count
      ? "Fit pose " + (n + 1)
      : "Holdout pose " + (n - count + 1);
  }
  async function select(id: string) {
    setBusy(true);
    setError("");
    try {
      show(await readJson<Session>(base + "/" + id), total);
      setCurrent(true);
      setCreating(false);
    } catch (e) {
      failed(e);
    } finally {
      setBusy(false);
    }
  }
  async function submit(step: string, fields: Record<string, unknown>) {
    if (busy || !current || !catalog?.permissions.edit || (step === "capture" && !canCapture) ||
        (step === "accept" && !catalog.permissions.accept)) return;
    setBusy(true);
    setError("");
    try {
      const path =
        step && session ? base + "/" + session.id + "/" + step : base;
      const data = await readJson<Session>(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Workcell-Action": "calibrate",
        },
        body: JSON.stringify({ ...fields, revision: session?.revision }),
      });
      show(data, total);
      setCreating(false);
      setCatalog({
        ...catalog,
        sessions: [data, ...catalog.sessions.filter((s) => s.id !== data.id)],
      });
    } catch (e) {
      failed(e);
    } finally {
      setBusy(false);
    }
  }
  function begin() {
    setCreating(true);
    setError("");
    setTitle("");
    setMode("");
    setOffset(["", "", ""]);
  }
  const canCreate =
    title.trim() &&
    (mode === "reported_tcp" ||
      (mode === "measured_offset" &&
        offset.every((v) => v.trim() && Number.isFinite(Number(v))) &&
        offset.some((v) => Number(v) !== 0)));
  return (
    <Dialog
      open
      onClose={close}
      title="Arm A calibration"
      subtitle="Color camera optical frame → right arm base"
      wide
    >
      <div className="cal-workflow">
        {error && (
          <Banner tone="warn">
            {error}{" "}
            <button
              className="text-btn"
              disabled={busy}
              onClick={() => setRefresh((v) => v + 1)}
            >
              Refresh
            </button>
          </Banner>
        )}
        {!catalog && !error && (
          <p role="status">Loading calibration records…</p>
        )}
        {catalog && (
          <>
            <div className="cal-row">
              {catalog.sessions.length > 0 && (
                <Select
                  aria-label="Calibration session"
                  value={creating ? "" : session?.id}
                  disabled={busy}
                  onValueChange={(id) => {
                    if (id) void select(id);
                  }}
                >
                  {creating && <option value="">New session</option>}
                  {catalog.sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title} · {s.status}
                    </option>
                  ))}
                </Select>
              )}
              {current && catalog.permissions.edit && !creating && (
                <button className="btn" disabled={busy} onClick={begin}>
                  New session
                </button>
              )}
            </div>
            {creating ? (
              <form
                className="cal-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit("", {
                    title,
                    mode,
                    ...(mode === "measured_offset"
                      ? { offset: offset.map(Number) }
                      : {}),
                  });
                }}
              >
                <label>
                  Session name
                  <input
                    className="input"
                    required
                    maxLength={96}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </label>
                <label>
                  Visible reference point
                  <Select
                    aria-label="Visible reference point"
                    value={mode}
                    onValueChange={setMode}
                  >
                    <option value="" disabled>
                      Select a measured reference
                    </option>
                    <option value="reported_tcp">
                      Visible point coincides with the reported tool center
                    </option>
                    <option value="measured_offset">
                      Marker with a measured offset to the tool center
                    </option>
                  </Select>
                </label>
                {mode === "measured_offset" && (
                  <>
                    <p className="label">
                      Enter the vector from the visible marker to the reported
                      tool center in arm-base axes at the first pose. Keep tool
                      tilt, wrist roll and jaw opening fixed throughout.
                    </p>
                    <div className="cal-row">
                      {["X", "Y", "Z"].map((a, i) => (
                        <label key={a}>
                          {a} offset (mm)
                          <input
                            className="input"
                            type="number"
                            step="any"
                            required
                            value={offset[i]}
                            onChange={(e) =>
                              setOffset(
                                offset.map((o, j) =>
                                  i === j ? e.target.value : o,
                                ),
                              )
                            }
                          />
                        </label>
                      ))}
                    </div>
                  </>
                )}
                <p className="label">
                  {siteLabels.camera} {catalog.camera_serial} · {catalog.fit_count} fit poses ·{" "}
                  {catalog.holdout_count} independent holdouts. Keep the camera
                  and arm base fixed. Each capture reads two stationary RGB-D
                  frames and joint reports.
                </p>
                <div className="cal-row">
                  <button className="btn primary" disabled={busy || !current || !canCreate}>
                    Create draft
                  </button>
                  {session && (
                    <button
                      className="btn"
                      type="button"
                      onClick={() => setCreating(false)}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            ) : session ? (
              <>
                <div className="cal-row">
                  <strong>{session.title}</strong>
                  <span className="label">
                    {session.status} · {session.pose_count}/{total} poses ·{" "}
                    {session.owner}
                  </span>
                </div>
                <p className="label">
                  {session.marker.marker_at_tcp
                    ? "Reference: visible tool center"
                    : "Marker-to-tool-center offset: " +
                      session.marker.marker_to_tcp_base_mm?.join(", ") +
                      " mm"}{" "}
                  · {siteLabels.camera} {catalog.camera_serial}
                </p>
                {session.status === "draft" && current && catalog.permissions.edit && (
                  <>
                    <p>
                      Have the on-site operator place the arm in a distinct
                      stationary pose. Keep the selected landmark visible and
                      the camera mount fixed.
                    </p>
                    <div className="cal-row">
                      <Select
                        aria-label="Pose to capture"
                        disabled={busy}
                        value={slot}
                        onValueChange={(v) => setSlot(Number(v))}
                      >
                        {Array.from(
                          { length: Math.min(total, session.pose_count + 1) },
                          (_, n) => (
                            <option value={n} key={n}>
                              {poseName(n)}
                              {n < session.pose_count ? " · retake" : ""}
                            </option>
                          ),
                        )}
                      </Select>
                      <button
                        className="btn"
                        disabled={busy || !canCapture}
                        aria-describedby={canCapture ? undefined : "capture-availability"}
                        onClick={() => void submit("capture", { slot })}
                      >
                        Capture stationary pose
                      </button>
                    </div>
                    {!canCapture && <p id="capture-availability" className="label" role="status">
                      {admission.error || (!admission.ready ? "Checking device participation…" :
                        "Include the Onboard Computer, Arm A and the camera in Device participation to capture a pose.")}
                    </p>}
                    {session.pending && (
                      <div className="cal-form">
                        <p>
                          Mark the visible reference in the frozen frame for{" "}
                          {poseName(session.pending.slot)}.
                        </p>
                        <div className="cal-frame">
                          <img
                            className="cal-frozen"
                            alt="Frozen exposure for landmark measurement"
                            src={
                              base +
                              "/" +
                              session.id +
                              "/image/" +
                              session.pending.id
                            }
                            onLoad={(e) =>
                              setDimensions([
                                e.currentTarget.naturalWidth,
                                e.currentTarget.naturalHeight,
                              ])
                            }
                            onClick={(e) => {
                              const img = e.currentTarget,
                                r = img.getBoundingClientRect();
                              setPixel([
                                String(
                                  Math.min(
                                    img.naturalWidth - 1,
                                    Math.floor(
                                      ((e.clientX - r.left) *
                                        img.naturalWidth) /
                                        r.width,
                                    ),
                                  ),
                                ),
                                String(
                                  Math.min(
                                    img.naturalHeight - 1,
                                    Math.floor(
                                      ((e.clientY - r.top) *
                                        img.naturalHeight) /
                                        r.height,
                                    ),
                                  ),
                                ),
                              ]);
                            }}
                          />
                          {pixel.every(
                            (p, i) =>
                              /^\d+$/.test(p) && Number(p) < dimensions[i],
                          ) && (
                            <span
                              aria-hidden="true"
                              className="cal-marker"
                              style={{
                                left:
                                  ((Number(pixel[0]) + 0.5) * 100) /
                                    dimensions[0] +
                                  "%",
                                top:
                                  ((Number(pixel[1]) + 0.5) * 100) /
                                    dimensions[1] +
                                  "%",
                              }}
                            />
                          )}
                        </div>
                        <div className="cal-row">
                          {["Pixel X", "Pixel Y"].map((v, i) => (
                            <label key={v}>
                              {v}
                              <input
                                className="input"
                                type="number"
                                min="0"
                                step="1"
                                value={pixel[i]}
                                onChange={(e) =>
                                  setPixel(
                                    pixel.map((p, j) =>
                                      i === j ? e.target.value : p,
                                    ),
                                  )
                                }
                              />
                            </label>
                          ))}
                          <button
                            className="btn primary"
                            disabled={
                              busy || !pixel.every((x) => /^\d+$/.test(x))
                            }
                            onClick={() =>
                              void submit("mark", {
                                id: session.pending!.id,
                                u: Number(pixel[0]),
                                v: Number(pixel[1]),
                              })
                            }
                          >
                            Save landmark
                          </button>
                        </div>
                      </div>
                    )}
                    {session.fit_error && (
                      <Banner tone="warn">{session.fit_error}</Banner>
                    )}
                  </>
                )}
                {session.validation && (
                  <>
                    <dl className="cal-residuals">
                      <div>
                        <dt>Max fit error</dt>
                        <dd>
                          {(
                            Math.max(...session.validation.fit_errors_m) * 1000
                          ).toFixed(2)}{" "}
                          mm
                        </dd>
                      </div>
                      <div>
                        <dt>Max holdout error</dt>
                        <dd>
                          {(
                            Math.max(...session.validation.holdout_errors_m) *
                            1000
                          ).toFixed(2)}{" "}
                          mm
                        </dd>
                      </div>
                    </dl>
                    <details>
                      <summary>Transform and per-pose errors</summary>
                      <pre>{JSON.stringify(session.validation, null, 2)}</pre>
                    </details>
                    {session.status === "validated" &&
                      current && catalog.permissions.accept && (
                        <button
                          className="btn primary"
                          disabled={busy}
                          onClick={() => void submit("accept", {})}
                        >
                          Accept measured transform
                        </button>
                      )}
                  </>
                )}
                <div className="cal-row">
                  {session.pose_count > 0 && (
                    <a
                      className="btn sm"
                      href={base + "/" + session.id + "/pairs"}
                      download
                    >
                      Download pose pairs
                    </a>
                  )}
                  {session.status === "accepted" && (
                    <a
                      className="btn sm"
                      href={base + "/" + session.id + "/export"}
                      download
                    >
                      Download accepted transform
                    </a>
                  )}
                </div>
                {session.status === "accepted" && (
                  <p className="label">
                    This record is approved for this mounting arrangement.
                    Applying a transform to a hardware controller requires a
                    separate deployment.
                  </p>
                )}
              </>
            ) : (
              <p>No calibration sessions have been recorded.</p>
            )}
            {busy && (
              <p className="label" role="status">
                Updating calibration…
              </p>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

export function CalibrationWorkflow() {
  const [open, setOpen] = useState(false);
  const auth = useAuth();
  const role = auth.admin ? "admin" : auth.workspaces.find((w) => w.id === "workcell")?.role;
  if (auth.status !== "signed-in" || (!auth.admin && (auth.workspace !== "workcell" || !role))) return null;
  return (
    <>
      <button className="btn" onClick={() => setOpen(true)}>
        Arm A calibration
      </button>
      {open && (
        <CalibrationDialog
          key={auth.user + "/" + auth.workspace + "/" + role}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}
