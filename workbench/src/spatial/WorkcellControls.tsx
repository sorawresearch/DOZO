import { useRef, useState } from "react";
import { useAuth } from "../auth";
import { useDeviceParticipation } from "../hardware/DeviceParticipation";
import { usePoll } from "../data";
import { site } from "../site";
import { Banner, Dialog, Icon } from "../ui";
import { readJson, errorText } from "../access/api";

const base = "/api/workcell-controls";
type Result = {
  ok?: boolean;
  baseline_rad?: number;
  measured_rad?: number[];
  outbound_reached?: boolean;
  return_reached?: boolean;
  error?: string;
};
type Request = {
  id: string;
  state: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
  result: Result | null;
  has_feedback: boolean;
};
type Status = {
  arm_online: boolean;
  supervisor_armed: boolean;
  requests: Request[];
};
const time = (unix: number) => new Date(unix * 1000).toLocaleString();
function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
function angle(radians: number | undefined) {
  return typeof radians === "number" && Number.isFinite(radians)
    ? ((radians * 180) / Math.PI).toFixed(3) + "°"
    : "Unavailable";
}
function ControlDialog({ close }: { close: () => void }) {
  const [revision, setRevision] = useState(0),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const admission = useDeviceParticipation();
  const watching = admission.included("arm_A");
  const mayRequest = admission.current && watching;
  const { data, error } = usePoll<Status>(
    watching ? base : base + "?history=1",
    site.ui.tasks_poll_ms,
    revision, watching, {enabled:admission.ready},
  );
  const pending = (r: Request) => r.state === "pending";
  const canWithdraw = (r: Request) => pending(r) || r.state === "preparing";
  const retryId = useRef<string | null>(null);
  async function change(id: string, action: "prepare" | "cancel") {
    if (busy || (action === "prepare" && (!mayRequest || error || !data))) return;
    setBusy(true);
    setNotice("");
    try {
      await readJson(base + "/" + id + "/" + action, {
        method: "POST",
        headers: { "X-Workcell-Action": "wrist-request" },
      });
      if (action === "prepare") retryId.current = null;
    } catch (e) {
      setNotice(errorText(e));
    } finally {
      setBusy(false);
      setRevision((v) => v + 1);
    }
  }
  return (
    <Dialog
      open
      title="Workcell controls"
      subtitle="Right arm · supervised wrist test"
      onClose={close}
      wide
    >
      <div className="cal-workflow">
        {(error || notice) && <Banner tone="warn">{notice || error}</Banner>}
        {!data && !error && <p role="status">Checking workcell…</p>}
        {data && (
          <>
            <dl className="cal-residuals">
              <div>
                <dt>Arm A controller link</dt>
                <dd>{error ? "Awaiting current status" : !watching ? "Not monitored" : data.arm_online ? "Receiving feedback" : "No signal"}</dd>
              </div>
              <div>
                <dt>Local supervisor</dt>
                <dd>{error ? "Awaiting current status" : !watching ? "Not monitored" : data.supervisor_armed ? "Enabled" : "Read-only"}</dd>
              </div>
            </dl>
            <p>
              Request a low-speed 2° wrist rotation and return. A person at the
              The station checks clearance and confirms locally. Open this page on
              the station desktop and choose “Review on this station” to start
              the on-site review. Requests expire after five minutes.
            </p>
            <div>
              <button
                className="btn primary"
                disabled={
                  busy || !mayRequest ||
                  !!error ||
                  data.requests.some(
                    (r) => canWithdraw(r) || r.state === "running",
                  )
                }
                onClick={() => {
                  if (
                    !retryId.current ||
                    data.requests.some((r) => r.id === retryId.current)
                  )
                    retryId.current = requestId();
                  void change(retryId.current, "prepare");
                }}
              >
                Request wrist test
              </button>
            </div>
            {data.requests.length > 0 && (
              <div className="table-scroll">
                <table className="data-table">
                  <caption>Wrist test requests</caption>
                  <thead>
                    <tr>
                      <th>Created</th>
                      <th>Status</th>
                      <th>Feedback</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.requests.map((r) => (
                      <tr key={r.id}>
                        <td>{time(r.created_at)}</td>
                        <td>
                          {r.state.replaceAll("_", " ")}
                          {pending(r) && mayRequest && (
                            <a className="btn sm" href={`dozo-workcell://review/${r.id}`}>
                              Review on this station
                            </a>
                          )}
                          {pending(r) && mayRequest && (
                            <details>
                              <summary>On-site command</summary>
                              <code>
                                /opt/dozo/bin/dozo-review-wrist {r.id}
                              </code>
                            </details>
                          )}
                          {pending(r) && (
                            <div className="label">
                              Expires {time(r.expires_at)}
                            </div>
                          )}
                        </td>
                        <td>
                          {r.result ? (
                            <details>
                              <summary>
                                {r.result.ok
                                  ? "Reached and returned"
                                  : "Inspect result"}
                              </summary>
                              <p>
                                Start {angle(r.result.baseline_rad)} · Outbound{" "}
                                {angle(r.result.measured_rad?.[0])} · Return{" "}
                                {angle(r.result.measured_rad?.[1])}
                              </p>
                              {r.result.baseline_rad != null &&
                                r.result.measured_rad?.length === 2 && (
                                  <p>
                                    Wrist travel{" "}
                                    {angle(
                                      r.result.measured_rad[0] -
                                        r.result.baseline_rad,
                                    )}{" "}
                                    · Return error{" "}
                                    {angle(
                                      r.result.measured_rad[1] -
                                        r.result.baseline_rad,
                                    )}
                                  </p>
                                )}
                              {r.result.error && <p>{r.result.error}</p>}
                            </details>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          {canWithdraw(r) ? (
                            <button
                              className="btn sm"
                              disabled={busy}
                              onClick={() => void change(r.id, "cancel")}
                            >
                              Cancel request
                            </button>
                          ) : (
                            r.has_feedback && (
                              <a
                                className="btn sm"
                                href={base + "/" + r.id + "/feedback"}
                                download
                              >
                                Download feedback
                              </a>
                            )
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
export function WorkcellControls() {
  const auth = useAuth(),
    [open, setOpen] = useState(false);
  if (auth.status !== "signed-in" || !auth.admin) return null;
  return (
    <>
      <button
        className="btn scene-layers"
        aria-label="Workcell controls"
        title="Supervised workcell requests"
        onClick={() => setOpen(true)}
      >
        <Icon name="crosshair" size={14} />
        <span className="btn-text">Controls</span>
      </button>
      {open && <ControlDialog close={() => setOpen(false)} />}
    </>
  );
}
