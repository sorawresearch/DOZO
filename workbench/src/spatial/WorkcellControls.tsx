// Workcell controls: the supervised Arm A wrist test, for platform administrators on the Spatial page.
// The workbench only prepares or withdraws a request. A person at the station reviews it on the Onboard Computer
// (the dozo-workcell:// desktop handler or dozo-review-wrist), and only that local supervisor moves the arm.
// Server: jetson/src/workcell_controls.py, relayed by the gateway (web/access_gateway.py), which requires a platform
// administrator. SceneTools places the Controls button in the scene toolbar.
import { useRef, useState } from "react";
import { useAuth } from "../auth";
import { useDeviceParticipation } from "../hardware/DeviceParticipation";
import { usePoll } from "../data";
import { site } from "../site";
import { Banner, Dialog, Icon, PanelPending, Time } from "../ui";
import { readJson, errorText } from "../access/api";

const base = "/api/workcell-controls";
// The supervisor's measurement of a finished test. Angles are the Arm A wrist joint in radians; measured_rad holds
// the outbound and the return reading.
type Result = {
  ok?: boolean;
  baseline_rad?: number;
  measured_rad?: number[];
  outbound_reached?: boolean;
  return_reached?: boolean;
  error?: string;
};
// One wrist request. States: pending, preparing (under on-site review), running, completed, failed, cancelled,
// expired (still pending or preparing at expires_at, five minutes after creation) or interrupted (running without
// an update for two minutes). Times are seconds since the epoch.
type Request = {
  id: string;
  state: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
  result: Result | null;
  has_feedback: boolean;
};
// GET /api/workcell-controls: Arm A feedback seen within the last 2 s, whether the local supervisor's control
// socket is listening, and the 50 most recent requests, newest first.
type Status = {
  arm_online: boolean;
  supervisor_armed: boolean;
  requests: Request[];
};
// The browser picks the request ID (32 lowercase hex characters, as the server requires). Preparing an ID that
// already exists is a no-op on the server, so retrying with the same ID cannot create a second request.
function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
// Radians as degrees with three decimals, or "Unavailable" for a missing or non-finite reading.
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
  // With Arm A out of Device participation the gateway blocks the live status. The dialog then reads the request
  // history once (`?history=1` is exempt from the block) and offers no new request.
  const watching = admission.included("arm_A");
  const mayRequest = admission.current && watching;
  const { data, error: readError, delayed } = usePoll<Status>(
    watching ? base : base + "?history=1",
    site.ui.tasks_poll_ms,
    revision, watching, {enabled:admission.ready},
  );
  const error = admission.error || readError || (delayed ? "Waiting for current workcell status." : "");
  // Retry whichever read failed: the participation record, or the status itself.
  const retry = () => admission.error ? admission.reload() : setRevision(v => v + 1);
  const pending = (r: Request) => r.state === "pending";
  const canWithdraw = (r: Request) => pending(r) || r.state === "preparing";
  // The ID of the last prepare that has not been confirmed, reused by the next attempt.
  const retryId = useRef<string | null>(null);
  // POST /api/workcell-controls/<id>/prepare or /cancel with X-Workcell-Action: wrist-request and an empty body. A
  // failure shows as a notice (409 when another request is active or this one changed); either way the status is read
  // again so the table shows the server's state.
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
        {notice && <Banner tone="warn">{notice}</Banner>}
        {data && error && <Banner tone="warn" action={<button className="btn sm" onClick={retry}>Retry</button>}>{error}</Banner>}
        <dl className="cal-residuals">
          <div>
            <dt>Arm A controller link</dt>
            <dd>{!data || error ? "Awaiting current status" : !watching ? "Not monitored" : data.arm_online ? "Receiving feedback" : "No signal"}</dd>
          </div>
          <div>
            <dt>Local supervisor</dt>
            <dd>{!data || error ? "Awaiting current status" : !watching ? "Not monitored" : data.supervisor_armed ? "Enabled" : "Read-only"}</dd>
          </div>
        </dl>
        <p>
          Request a low-speed 2° wrist rotation and return. A person at the
          station checks clearance and confirms locally. Open this page on
          the station desktop and choose “Review on this station” to start
          the on-site review. Requests expire after five minutes.
        </p>
        <div>
          {data && !watching && !error && <p className="label">Include the Onboard Computer and Arm A in Device participation to request a test.</p>}
          <button
            className="btn primary"
            // The server accepts one active request at a time.
            disabled={
              !data || busy || !mayRequest ||
              !!error ||
              data.requests.some(
                (r) => canWithdraw(r) || r.state === "running",
              )
            }
            onClick={() => {
              if (!data) return;
              // Keep the ID of a prepare whose outcome is unknown; take a new one once that ID appears in the list.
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
        {(!data || data.requests.length > 0) && (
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
                {!data && <tr><td className="loading-table-cell" colSpan={4}>
                  <PanelPending label="Checking workcell…" error={error} retry={retry} />
                </td></tr>}
                {data?.requests.map((r) => (
                  <tr key={r.id}>
                    <td><Time at={r.created_at} /></td>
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
                          Expires <Time at={r.expires_at} />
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
      </div>
    </Dialog>
  );
}
/**
 * The Controls button of the Spatial scene toolbar and its dialog. Renders nothing unless a platform administrator
 * is signed in, because the server serves workcell controls only to administrators.
 *
 * @param props.disabled Disables the button and keeps the dialog closed, as while the scene renderer loads.
 */
export function WorkcellControls({ disabled = false }: { disabled?: boolean }) {
  const auth = useAuth(),
    [open, setOpen] = useState(false);
  if (auth.status !== "signed-in" || !auth.admin) return null;
  return (
    <>
      <button
        className="btn scene-layers"
        aria-label="Workcell controls"
        title="Supervised workcell requests"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Icon name="crosshair" size={14} />
        <span className="btn-text">Controls</span>
      </button>
      {open && !disabled && <ControlDialog close={() => setOpen(false)} />}
    </>
  );
}
