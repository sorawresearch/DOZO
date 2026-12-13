// The research gateway's listen address in Settings → Gateway & nodes (platform administrators only). It reads
// /api/admin/listener, saves a new address with POST /api/admin/listener and applies the saved address with
// POST /api/admin/listener/apply. Each write carries the read revision in X-Dozo-Config, so a write over a newer
// change is rejected with 409. SettingsPage owns the draft through useGatewayListener and saves it with the rest
// of the dialog; this module draws the fieldset.
import { useEffect, useState } from "react";
import { readJson, unavailableRead } from "../access/api";
import { Banner } from "../ui";

const endpoint = "/api/admin/listener";
// `listen_host` is the saved address and `active_listen_host` the one the running gateway uses; they differ until the
// saved address is applied (`restart_required`). `default_listen_host` is the site profile's default. `revision` is
// the configuration revision a write must name. `apply_supported` says the gateway can rebind without a restart.
type Listener = {
  listen_host: string;
  default_listen_host: string;
  active_listen_host: string;
  port: number;
  revision: string;
  restart_required: boolean;
  apply_supported: boolean;
};

/**
 * The listener read and the address draft. Reads when `enabled` (a platform administrator) and again on `reload`.
 * A failed reread keeps the last verified listener on screen with the error; losing access (401, 403, 404 or 410)
 * clears it. Returns:
 * - `listener`: the last verified listener, or null before the first read or after access loss.
 * - `draft` / `edit`: the address being typed. `dirty`: the trimmed draft differs from the saved address.
 * - `loading`, `loadError`: the state of the read. `conflict`: a write was rejected because the address changed
 *   elsewhere; Reload listener replaces the draft with the latest address.
 * - `save()`: writes the trimmed draft. `apply()`: asks the gateway to listen on the saved address. Both reject with
 *   the server's message and update `listener` and the draft from the reply on success.
 */
export function useGatewayListener(enabled: boolean) {
  const [listener, setListener] = useState<Listener | null>(null);
  const [draft, edit] = useState("");
  const [loadError, setLoadError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [attempt, retry] = useState(0);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLoading(true);
    readJson<Listener>(endpoint, { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return;
        setLoadError("");
        setListener(value);
        edit(value.listen_host);
        setConflict(false);
      })
      .catch(err => { if (!controller.signal.aborted) { if (unavailableRead(err)) { setListener(null); edit(""); } setLoadError(String(err.message ?? err)); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [enabled, attempt]);

  const dirty = enabled && listener !== null && draft.trim() !== listener.listen_host;
  async function update(apply: boolean) {
    if (!listener || loadError || loading) throw Error("Gateway listener is unavailable.");
    const response = await fetch(apply ? endpoint + "/apply" : endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workcell-Action": "settings", "X-Dozo-Config": listener.revision },
      body: JSON.stringify(apply ? {} : { listen_host: draft.trim() }),
    });
    const value = await response.json();
    if (!response.ok) {
      if (response.status === 409) setConflict(true);
      if (unavailableRead(response.status)) { setListener(null); edit(""); setLoadError("Gateway listener unavailable."); }
      throw Error(value.error || "Could not update the gateway listen address.");
    }
    setListener(value);
    edit(value.listen_host);
  }
  return { listener, draft, edit, dirty, loading, loadError, conflict, reload: () => retry(n => n + 1),
    save: () => update(false), apply: () => update(true) };
}

// host:port as a browser address; an IPv6 host goes in brackets.
function address(host: string, port: number) {
  return (host.includes(":") ? `[${host}]` : host) + ":" + port;
}

// What to do if applying the address closes this connection: `*` and the wildcard addresses accept any reachable
// address, a loopback address only the Simulation Computer itself or an SSH tunnel.
function reconnect(host: string, port: number) {
  if (host === "*") return "Reconnect using any reachable Simulation Computer address on port " + port + ".";
  if (host === "0.0.0.0" || host === "::") {
    return `Reconnect using a reachable Simulation Computer ${host === "::" ? "IPv6" : "IPv4"} address on port ${port}.`;
  }
  if (host.startsWith("127.") || host === "::1") return "Use the workbench on the Simulation Computer or connect through an SSH tunnel.";
  return "Reconnect through " + address(host, port) + " if this connection closes.";
}

/**
 * The listener fieldset: the listen address field, the active listener and, when the saved address is not yet in use,
 * a notice with Apply saved address (or how to restart the gateway when it cannot rebind itself).
 * - `state`: the hook's value. `busy`: a save or apply is running; the fieldset is disabled meanwhile.
 * - `dirty`: the whole Settings dialog has unsaved changes. Apply waits for a clean dialog, so it never applies an
 *   address other than the saved one.
 * - `applying`: Apply is running. `onApply`, `onEdit`, `onReload`: the dialog's handlers, which also clear its error.
 * An empty address marks the field invalid and shows the message below it; Save stays the dialog's decision.
 */
export function GatewayListener({ state, busy, dirty, applying, onApply, onEdit, onReload }: {
  state: ReturnType<typeof useGatewayListener>; busy: boolean; dirty: boolean; applying: boolean;
  onApply: () => void; onEdit: (value: string) => void; onReload: () => void;
}) {
  const { listener, draft, loading, loadError, conflict } = state;
  return <fieldset className="settings-fields" disabled={busy || loading}>
    <legend>Research gateway listener</legend>
    {loadError && <Banner tone="warn" action={<button className="btn sm" onClick={onReload}>Retry</button>}>{listener ? "Showing the last verified listener. " : ""}{loadError}</Banner>}
    {(listener || !loadError) && <>
      <label className="settings-field"><span>Listen address</span>
        <input className="input" type="text" value={draft} spellCheck={false} autoCapitalize="none" autoComplete="off"
          disabled={!listener || !!loadError} aria-describedby="gateway-listen-help" aria-invalid={!!listener && !draft.trim()} onChange={event => onEdit(event.target.value)} />
      </label>
      <p className="label settings-scope" id="gateway-listen-help">Use * for all interfaces or enter a local IPv4 or IPv6 address.
        {listener && <> The site default is <code>{listener.default_listen_host}</code>.</>}</p>
      {listener && !draft.trim() && <Banner tone="danger">Enter a listen address.</Banner>}
      <div className="settings-row"><span className="settings-key">Active listener</span>
        {listener ? <code>{address(listener.active_listen_host, listener.port)}</code> : <span role="status">Loading gateway listener…</span>}
        <button className="btn sm" onClick={onReload} disabled={!listener || (state.dirty && !conflict)}>Reload listener</button>
      </div>
    </>}
    {listener && <>
      {listener.restart_required && <Banner tone="warn" action={listener.apply_supported &&
        <button className="btn sm" onClick={onApply} disabled={dirty || conflict || !!loadError}>{applying ? "Applying…" : "Apply saved address"}</button>}>
        The saved address <code>{listener.listen_host}</code> is pending. {listener.apply_supported
          ? reconnect(listener.listen_host, listener.port)
          : "Start the research gateway with its site configuration to apply it."}
      </Banner>}
      {conflict && <Banner tone="warn">The saved listen address changed. Choose Reload listener to replace your listener draft with the latest address.</Banner>}
    </>}
  </fieldset>;
}
