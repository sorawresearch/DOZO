import { useEffect, useState } from "react";
import { readJson, unavailableRead } from "../access/api";
import { Banner } from "../ui";

const endpoint = "/api/admin/listener";
type Listener = {
  listen_host: string;
  default_listen_host: string;
  active_listen_host: string;
  port: number;
  revision: string;
  restart_required: boolean;
  apply_supported: boolean;
};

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

function address(host: string, port: number) {
  return (host.includes(":") ? `[${host}]` : host) + ":" + port;
}

function reconnect(host: string, port: number) {
  if (host === "*") return "Reconnect using any reachable research host address on port " + port + ".";
  if (host === "0.0.0.0" || host === "::") {
    return `Reconnect using a reachable research host ${host === "::" ? "IPv6" : "IPv4"} address on port ${port}.`;
  }
  if (host.startsWith("127.") || host === "::1") return "Use the workbench on the research host or connect through an SSH tunnel.";
  return "Reconnect through " + address(host, port) + " if this connection closes.";
}

export function GatewayListener({ state, busy, dirty, applying, onApply, onEdit, onReload }: {
  state: ReturnType<typeof useGatewayListener>; busy: boolean; dirty: boolean; applying: boolean;
  onApply: () => void; onEdit: (value: string) => void; onReload: () => void;
}) {
  const { listener, draft, loading, loadError, conflict } = state;
  return <fieldset className="settings-fields" disabled={busy || loading}>
    <legend>Research gateway listener</legend>
    {loadError && <Banner tone="warn" action={<button className="btn sm" onClick={onReload}>Retry</button>}>{listener ? "Showing the last verified listener. " : ""}{loadError}</Banner>}
    {loading && <p role="status">Loading gateway listener…</p>}
    {listener && <>
      <label className="settings-field"><span>Listen address</span>
        <input className="input" type="text" value={draft} spellCheck={false} autoCapitalize="none" autoComplete="off"
          disabled={!!loadError} aria-describedby="gateway-listen-help" aria-invalid={!draft.trim()} onChange={event => onEdit(event.target.value)} />
      </label>
      <p className="label settings-scope" id="gateway-listen-help">Use * for all interfaces or enter a local IPv4 or IPv6 address. The site default is <code>{listener.default_listen_host}</code>.</p>
      {!draft.trim() && <Banner tone="danger">Enter a listen address.</Banner>}
      <div className="settings-row"><span className="settings-key">Active listener</span>
        <code>{address(listener.active_listen_host, listener.port)}</code>
        <button className="btn sm" onClick={onReload} disabled={state.dirty && !conflict}>Reload listener</button>
      </div>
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
