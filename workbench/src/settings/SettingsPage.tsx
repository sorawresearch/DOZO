import { NodeReclamation } from "./NodeReclamation";
import { useWorkspaceDefaults, WorkspaceDefaults } from "./WorkspaceDefaults";
import { DeviceParticipationSettings, useDeviceSelectionDraft } from "../hardware/DeviceParticipationSettings";
import { readJson, unavailableRead } from "../access/api";
import { useMonitorReading, useMonitorReadStatus } from "../spatial/workcellReadings";
import { baseCount, calibratedBases } from "../spatial/sceneObservation";
import { useAuth, useWorkcellAccess } from "../auth";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useDeviceConnections, type DeviceId } from "../hostTelemetry";
import { site, siteLabels } from "../site";
import { routeHref } from "../routes";
import { Banner, Dialog, Icon, Segmented, StatusBadge, useToast, type IconName } from "../ui";
import { getPreferences, savePreferences, usePreferences, type Notices, type Preferences } from "../ui/preferences";
import { closeSettingsEvent, type EntrySection } from "./SettingsHost";
import { changes, SharedDefaults, type Edits, type SharedSnapshot } from "./SharedDefaults";
import { GatewayListener, useGatewayListener } from "./GatewayListener";
import { Authenticator } from "../access/Authenticator";
import { FactoryLoginPolicy, useFactoryLoginPolicy } from "../access/FactoryLoginPolicy";
import { ChangePasswordDialog } from "../access/ChangePasswordDialog";
import "./settings.css";

const tabs: [string, string, IconName][] = [
  ["viewer", "Preferences", "contrast"], ["research", "Research defaults", "flow"], ["devices", "Devices & access", "signal"],
  ["components", "Components", "layers"], ["security", "Security", "lock"],
];
type Component = "studio" | "usd" | "assistant" | "astra" | "rsi";
/** The research components a release can install, in deploy order, with what each one provides. */
const components: [Component, string, string, string][] = [
  ["studio", "MuJoCo Studio", "Runs simulations and the scene editor.", "Simulation, Run history, World transfer"],
  ["usd", "USD / OpenCV", "Inspects USD assets and processes images for scenes.", "Scene editor assets"],
  ["assistant", "Assistant runtime", "Runs the research assistant's agent worker.", "Research assistant"],
  ["astra", "World transfer station tools (Astra)", "Station handover and photo reconstruction for World transfer.", "World transfer handover"],
  ["rsi", "RSI", "Runs improvement lines that test each new version of a plug-in in simulation and keep the better one. A full release leaves it out; enable it on its own.", "RSI"],
];
const notices: [keyof Notices, string][] = [
  ["checkpoints", "Checkpoint saved"], ["devices", "Device lost signal"], ["tasks", "Benchmark task scored"],
];
const equal = (a: Preferences, b: Preferences) => JSON.stringify(a) === JSON.stringify(b);

export default function SettingsPage({ close, keepEditing, initialSection }: { initialSection: EntrySection; close: () => void; keepEditing: () => void }) {
  const toast = useToast();
  const auth = useAuth();
  const [factorOpen, setFactorOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [current] = usePreferences();
  const [originalPrefs, setOriginal] = useState(getPreferences);
  const [prefs, setPrefs] = useState(getPreferences);
  const [section, tab] = useState<string>(initialSection);
  const [snapshot, setSnapshot] = useState<SharedSnapshot | null>(null);
  const [draft, setDraft] = useState<Edits>({});
  const [error, fail] = useState(""), [loadError, loadFailed] = useState("");
  const [saving, setSaving] = useState(false), [confirm, setConfirm] = useState(false);
  const [applying, setApplying] = useState(false);
  const workspace = useWorkspaceDefaults(section === "research");
  const participation = useDeviceSelectionDraft();
  const listener = useGatewayListener(auth.admin);
  const policy = useFactoryLoginPolicy(auth.admin && section === "security");
  const busy = saving || applying;
  const [reload, retry] = useState(0), [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(false);
  const localDirty = !equal(prefs, originalPrefs);
  const localConflict = localDirty && !equal(current, originalPrefs);
  const sharedDirty = Object.keys(draft).length > 0, dirty = workspace.dirty || sharedDirty || localDirty || listener.dirty || policy.dirty || participation.dirty;
  const cannotSave = !dirty || busy || (workspace.dirty && (workspace.disabled || workspace.conflict))
    || (participation.dirty && (!participation.admission.current || participation.conflict)) || policy.conflict || localConflict || conflict || (sharedDirty && (loading || !!loadError)) || (policy.dirty && (!!policy.error || policy.loading))
    || (listener.dirty && (listener.loading || !!listener.loadError || listener.conflict || !listener.draft.trim()));

  useEffect(() => {
    if (!localDirty && !equal(current, originalPrefs)) { setOriginal(current); setPrefs(current); }
  }, [current, originalPrefs, localDirty]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    readJson<SharedSnapshot>("/api/research/settings", { signal:controller.signal })
      .then(v => {
        if (!v.config?.revision || !Array.isArray(v.recipes)) throw Error("Research settings unavailable");
        if (!controller.signal.aborted) { setSnapshot(v); loadFailed(""); setDraft({}); setConflict(false); }
      })
      .catch((e) => { if (!controller.signal.aborted) { if (unavailableRead(e)) { setSnapshot(null); setDraft({}); } loadFailed(String(e.message ?? e)); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reload]);
  const leave = useCallback(() => {
    if (!busy) { if (dirty) setConfirm(true); else close(); }
  }, [dirty, busy, close]);
  useEffect(() => {
    const unload = (e: BeforeUnloadEvent) => { if (dirty || busy) { e.preventDefault(); e.returnValue = ""; } };
    const request = (event: Event) => {
      if (!event.cancelable) { leave(); return; }
      if (dirty || busy) { event.preventDefault(); leave(); }
    };
    const accountChange = (event: Event) => {
      if (busy || (dirty && !window.confirm("Discard unsaved settings?"))) event.preventDefault();
    };
    window.addEventListener("dozo:before-account-change", accountChange);
    window.addEventListener(closeSettingsEvent, request);
    window.addEventListener("beforeunload", unload);
    return () => {
      window.removeEventListener("dozo:before-account-change", accountChange);
      window.removeEventListener(closeSettingsEvent, request);
      window.removeEventListener("beforeunload", unload);
    };
  }, [dirty, busy, leave]);
  function edit(key: string, value: string, stored: string | boolean | number) {
    setDraft((previous) => {
      const next = { ...previous };
      if (String(stored) === value) delete next[key]; else next[key] = value;
      return next;
    });
    fail("");
  }
  async function save(workspaceOnly = false) {
    if (busy || (!workspaceOnly && cannotSave)) return;
    fail(""); setSaving(true);
    const committed: string[] = [];
    try {
      const body = !workspaceOnly && snapshot && sharedDirty ? changes(snapshot.config, draft) : null;
      // Workspace overrides depend on the current site revision. Commit them before changing it.
      if (workspace.dirty) {
        await workspace.save();
        committed.push("Workspace defaults saved.");
      }
      if (workspaceOnly) return;
      if (participation.dirty) { await participation.save(); committed.push("Device participation saved."); }
      if (policy.dirty) { await policy.save(); committed.push("Sign-in policy saved."); }
      if (listener.dirty) {
        await listener.save();
        committed.push("Gateway listen address saved.");
      }
      if (snapshot && body) {
        const res = await fetch("/api/research/config", {
          method: "PUT", headers: { "Content-Type": "application/json", "X-Workcell-Action": "settings", "X-Dozo-Config": snapshot.config.revision },
          body: JSON.stringify(body),
        });
        const config = await res.json();
        if (!res.ok) {
          if (unavailableRead(res.status)) { setSnapshot(null); setDraft({}); loadFailed("Research defaults unavailable."); }
          if (res.status === 409) setConflict(true);
          throw Error(config.error || "Save failed (" + res.status + ")");
        }
        setSnapshot({ ...snapshot, config }); setDraft({}); committed.push("Research defaults saved.");
        window.dispatchEvent(new CustomEvent("dozo:research-settings-saved", { detail: config.revision }));
      }
      if (localDirty) {
        savePreferences(originalPrefs, prefs);
        setOriginal(prefs);
      }
      toast({ tone: "success", title: "Settings saved" });
    } catch (err) {
      fail([...committed, String(err instanceof Error ? err.message : err)].join(" "));
    } finally { setSaving(false); }
  }

  async function applyListener() {
    if (dirty || busy || listener.loading || !!listener.loadError || listener.conflict) return;
    fail(""); setApplying(true);
    try {
      await listener.apply();
      toast({ tone: "success", title: "Gateway listen address applied" });
    } catch (err) {
      fail(String(err instanceof Error ? err.message : err));
    } finally { setApplying(false); }
  }

  return <>
    <Dialog open wide title="Settings" icon="sliders" onClose={leave} footer={<>
      <span className="label" role="status">{dirty ? "Unsaved changes" : "All changes saved"}</span>
      <span className="spacer" />
      <button className="btn" onClick={leave} disabled={busy}>Close</button>
      {/* Components is read-only; Save shows there only for edits left on another tab. */}
      {(section !== "components" || dirty) && <button className="btn primary" onClick={() => void save()} disabled={cannotSave}>
        {saving ? "Saving…" : "Save changes"}
      </button>}
    </>}>
      <nav className="settings-tabs" aria-label="Settings sections">
        {tabs.filter(([id]) => id !== "security" || auth.status === "signed-in").map(([id, label, icon]) => <button key={id} className="btn" aria-pressed={section === id} onClick={() => tab(id)}>
          <Icon name={icon} size={15} />{label}
        </button>)}
      </nav>
      {error && <Banner tone="danger">{error}</Banner>}
      {localConflict && <Banner tone="warn" action={<button className="btn sm" onClick={() => { setOriginal(current); setPrefs(current); fail(""); }}>Use current preferences</button>}>
        Saved preferences changed in another tab. Your draft is still shown.
      </Banner>}
      {conflict && <Banner tone="warn" action={<button className="btn sm" disabled={loading} onClick={() => { fail(""); retry((v) => v + 1); }}>Reload shared defaults</button>}>
        The research revision has changed. Reloading replaces your draft of the shared defaults.
      </Banner>}
      <div className="settings-scroll" key={section}>
        {section === "viewer" && <fieldset className="settings-local" disabled={busy}>
          <p className="label settings-scope">Personal preferences for this browser and host.</p>
          <Row title="Workcell clock"><Segmented<Preferences["clock"]> label="Workcell clock" value={prefs.clock}
            onChange={(clock) => setPrefs({ ...prefs, clock })} options={[["utc", "UTC"], ["local", "Local"]]} /></Row>
          <h3>Notifications</h3>
          {auth.status === "signed-in" && <Row title="Runs, machines and reviews">
            <span className="label">Per account, for every workspace you can read</span>
            <a className="btn sm" href={routeHref("notifications")}>Notification preferences</a>
          </Row>}
          {notices.map(([key, title]) => <Row key={key} title={title}>
            <button role="switch" className="settings-switch" aria-label={title} aria-checked={prefs.notices[key]}
              onClick={() => setPrefs({ ...prefs, notices: { ...prefs.notices, [key]: !prefs.notices[key] } })}><span /></button>
          </Row>)}
        </fieldset>}
        {section === "research" && <>
          <WorkspaceDefaults state={workspace} busy={busy} onSave={() => void save(true)} clearError={() => fail("")} />
          <h3>Site defaults</h3>
          <p className="label settings-scope">Shared by both workbenches. New experiments record the saved revision.</p>
          {loadError && <Banner tone="warn" action={<button className="btn sm" onClick={() => retry((v) => v + 1)}>Retry</button>}>{snapshot ? "Showing the last verified defaults. " : ""}{loadError}</Banner>}
          {!snapshot && loading && <p role="status">Loading shared defaults…</p>}
          {snapshot && <>
            <div className="settings-access"><StatusBadge status={snapshot.operator ? "online" : "readonly"} label={snapshot.operator ? "Administrator access" : "Read-only access"} />
              <code className="label">revision {snapshot.config.revision.slice(0, 12)}</code></div>
            <SharedDefaults snapshot={snapshot} draft={draft} edit={edit} disabled={!snapshot.operator || busy || loading || !!loadError} />
          </>}
        </>}
        {section === "devices" && <Devices operator={snapshot?.operator} participation={participation} busy={busy}>
          {auth.admin && <NodeReclamation configRevision={snapshot?.config.revision} />}
          {auth.admin && <GatewayListener state={listener} busy={busy} dirty={dirty} applying={applying} onApply={applyListener}
            onEdit={value => { fail(""); listener.edit(value); }} onReload={() => { fail(""); listener.reload(); }} />}
        </Devices>}
        {section === "components" && <Components admin={auth.admin || auth.status === "open"} />}
        {section === "security" && <>
          <p className="label settings-scope">Sign-in security for {auth.user}.</p>
          <Row title="Account password"><button className="btn sm" disabled={dirty || busy} onClick={() => setPasswordOpen(true)}>Change password</button></Row>
          <Row title="Two-factor authentication">
            <span className="label">{auth.mfa_enabled ? "On" : "Off"}</span>
            <button className="btn sm" disabled={dirty || busy} onClick={() => setFactorOpen(true)}>
              {auth.mfa_enabled ? "Disable authenticator" : "Set up authenticator"}
            </button>
          </Row>
          {auth.admin && <FactoryLoginPolicy policy={policy} busy={busy} />}
          {dirty && <p className="label">Save pending settings before changing your password or authenticator.</p>}
        </>}
      </div>
    </Dialog>
    {passwordOpen && <ChangePasswordDialog close={() => setPasswordOpen(false)} signedOut={close} />}
    {factorOpen && <Authenticator enabled={auth.mfa_enabled} close={() => setFactorOpen(false)} onSessionEnded={close} />}
    {confirm && <Dialog open compact alert tone="warn" title="Discard unsaved changes?" onClose={() => { setConfirm(false); keepEditing(); }}
      footer={<><button className="btn" autoFocus onClick={() => { setConfirm(false); keepEditing(); }}>Keep editing</button>
        <button className="btn danger" onClick={close}>Discard changes</button></>}>
      Your saved settings stay in effect until you choose Save changes.
    </Dialog>}
  </>;
}

function Components({ admin }: { admin: boolean }) {
  const installed = site.research_components;
  if (!installed) return <p className="label settings-scope">This release does not report its research components.</p>;
  return <>
    <p className="label settings-scope">Research runtimes installed on the {siteLabels.research}. A release chooses them when it is deployed.
      {admin ? <>To enable one, run its command in the DOZO checkout on the {siteLabels.research}. The release keeps the installed components and adds that one.</>
        : "An administrator installs the others."}</p>
    {components.map(([key, name, detail, pages]) => <div className="settings-component" key={key}>
      <Row title={name}>
        <span className="label">{detail} Pages: {pages}.</span>
        <StatusBadge status={installed[key] ? "online" : "readonly"} label={installed[key] ? "Installed" : "Not installed"} />
      </Row>
      {!installed[key] && admin && <Command name={name} text={"python3 scripts/deploy_project.py simulation --deploy --research-components " + components
        .filter(([id]) => installed[id] || id === key).map(([id]) => id).join(",")} />}
    </div>)}
  </>;
}

function Command({ name, text }: { name: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="settings-command">
    <pre className="mono" aria-label={"Command that enables " + name}>{text}</pre>
    <button type="button" className="btn sm" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* Clipboard blocked; the command stays visible. */ }
    }}>{copied ? "Copied" : "Copy"}</button>
  </div>;
}

function Row({ title, children }: { title: string; children: ReactNode }) {
  return <div className="settings-row"><span className="settings-key">{title}</span>{children}</div>;
}
function Devices({ operator, children, participation, busy }: { operator?: boolean; children: ReactNode; participation:ReturnType<typeof useDeviceSelectionDraft>; busy:boolean }) {
  const device = useDeviceConnections();
  const mayObserve = useWorkcellAccess();
  const reading = useMonitorReading(mayObserve ? site.ui.tasks_poll_ms : null);
  const monitor = mayObserve ? reading : null;
  const registered = calibratedBases(monitor?.scene);
  const {error, pending} = useMonitorReadStatus();
  const status = (id: DeviceId) => {
    const state = device(id).state;
    return <StatusBadge status={state === "No signal" ? "offline" : state.toLowerCase()} label={state} />;
  };
  return <>
    <p className="label settings-scope">Current connections and deployment information.</p>
    {mayObserve && error && <Banner tone="warn">Workcell monitor unavailable. Calibration details may be out of date.</Banner>}
    {mayObserve && <DeviceParticipationSettings state={participation} busy={busy} measured={id => device(id).state}/>}
    <Row title={siteLabels.research}><span className="label">Platform host</span><code>{site.research.host}:{site.research.port}</code>{status("research")}</Row>
    {children}
    <Row title="Shared research settings"><StatusBadge status={operator === undefined ? "queued" : operator ? "online" : "readonly"}
      label={operator === undefined ? "Loading…" : operator ? "Administrator" : "Read-only"} /></Row>
    <Row title="Remote camera preview"><code>{site.camera.remote_width} × {site.camera.remote_height} · {site.camera.remote_fps} fps</code></Row>
    <Row title="Full camera preview"><code>{site.camera.width} × {site.camera.height} · {site.camera.publish_fps} fps</code></Row>
    <Row title="Calibration"><span>{!baseCount ? "No arms configured" : registered === undefined ? (mayObserve && pending ? "Loading…" : "Unavailable")
      : registered + " of " + baseCount + (baseCount === 1 ? " base calibrated" : " bases calibrated")}</span>
      {monitor?.scene?.table_plane && <span>{(monitor.scene.table_plane.rmse_m * 1000).toFixed(1)} mm RMSE</span>}
      <a className="btn sm" href={routeHref("spatial")} target="_blank" rel="noreferrer">Open Spatial</a>
      <a className="btn sm" href={"/api/calibration"} target="_blank" rel="noreferrer">Calibration JSON</a>
    </Row>
  </>;
}
