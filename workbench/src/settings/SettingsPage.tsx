// The Settings dialog. SettingsHost mounts it lazily over the current page (it has its own history entry) when
// openSettings() or a #settings link asks for it. One Save covers every tab:
// - Preferences: this browser's time zone (ui/preferences, stored in the browser), with links to the notification
//   and account pages.
// - Research defaults: the active workspace's overrides (/api/research/workspace-defaults, WorkspaceDefaults).
// - Devices & access and Components: read-only deployment facts from the site profile and the workcell monitor.
// - Site defaults: the shared research configuration, read from /api/research/settings and written with
//   PUT /api/research/config under the read revision (X-Dozo-Config).
// - Gateway & nodes and Sign-in policy (platform administrators): GatewayListener, NodeReclamation and
//   FactoryLoginPolicy, each with its own endpoint and revision.
import { NodeReclamation } from "./NodeReclamation";
import { useWorkspaceDefaults, WorkspaceDefaults } from "./WorkspaceDefaults";
import { statusHref } from "../hardware/libraryApi";
import { readJson, unavailableRead } from "../access/api";
import { useMonitorReading, useMonitorReadStatus } from "../spatial/workcellReadings";
import { baseCount, calibratedBases } from "../spatial/sceneObservation";
import { useAuth, useWorkcellAccess } from "../auth";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { site, siteLabels } from "../site";
import { routeHref } from "../routes";
import { Banner, Dialog, Icon, Segmented, StatusBadge, useToast, type IconName } from "../ui";
import { getPreferences, savePreferences, usePreferences, type Preferences } from "../ui/preferences";
import type { EntrySection } from "./SettingsHost";
import { ConfirmAction } from "../ui/ConfirmAction";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { LoadingState } from "../ui/LoadingState";
import { changes, SharedDefaults, type Edits, type SharedSnapshot } from "./SharedDefaults";
import { GatewayListener, useGatewayListener } from "./GatewayListener";
import { FactoryLoginPolicy, useFactoryLoginPolicy } from "../access/FactoryLoginPolicy";
import "./settings.css";

import { closeSettingsEvent } from "./SettingsHost";
// The entry sections can be opened directly with openSettings(); the others are reached from the tab list.
type Section = EntrySection | "research" | "site" | "network" | "signin";
// [section, tab label, tab icon].
type Tab = [Section, string, IconName];
/** Personal choices first, then what the lab shares, then what only an administrator changes. */
const personal: Tab[] = [["viewer", "Preferences", "contrast"]];
const lab: Tab[] = [["research", "Research defaults", "flow"], ["devices", "Devices & access", "signal"], ["components", "Components", "layers"]];
const administration: Tab[] = [["site", "Site defaults", "sliders"], ["network", "Gateway & nodes", "chip"], ["signin", "Sign-in policy", "lock"]];
// The keys of site.research_components and of the deploy script's --research-components list.
type Component = "studio" | "usd" | "assistant" | "astra" | "rsi";
/** The research components a release can install, in deploy order, with what each one provides:
 *  [key, name, what it does, the pages that need it]. */
const components: [Component, string, string, string][] = [
  ["studio", "MuJoCo Studio", "Runs simulations and the scene editor.", "Simulation, Run history, World transfer"],
  ["usd", "USD / OpenCV", "Inspects USD assets and processes images for scenes.", "Scene editor assets"],
  ["assistant", "Assistant runtime", "Runs the research assistant's agent worker.", "Research assistant"],
  ["astra", "World transfer station tools (Astra)", "Station handover and photo reconstruction for World transfer.", "World transfer handover"],
  ["rsi", "RSI", "Runs improvement lines that test each new version of a plug-in in simulation and keep the better one. A full release leaves it out; enable it on its own.", "RSI"],
];
const equal = (a: Preferences, b: Preferences) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The Settings dialog: a tab list grouped as Personal, Lab and Site administration, and one footer with Save changes.
 * - `initialSection`: the tab to open on. `close`: SettingsHost's close, which restores focus and the page scroll.
 *
 * Save commits each dirty part in turn: workspace defaults first (they are checked against the current site revision),
 * then the sign-in policy, the listen address, the site defaults and last the browser preferences. When a part fails,
 * the error names the parts already saved. Save stays disabled, with a title that says why, while a part is loading,
 * failed to load, conflicts with a newer revision or has an invalid value. Close, Escape, browser Back and in-app
 * navigation all ask before discarding unsaved changes, and do nothing while a save is running.
 */
export default function SettingsPage({ close, initialSection }: { initialSection: EntrySection; close: () => void }) {
  const toast = useToast();
  const auth = useAuth();
  // Site administration is for platform administrators, and for the local fixture that runs without accounts.
  const administrator = auth.admin || auth.status === "open";
  const [current] = usePreferences();
  const [originalPrefs, setOriginal] = useState(getPreferences);
  const [prefs, setPrefs] = useState(getPreferences);
  const [section, tab] = useState<Section>(initialSection);
  const [snapshot, setSnapshot] = useState<SharedSnapshot | null>(null);
  const [draft, setDraft] = useState<Edits>({});
  const [error, fail] = useState(""), [loadError, loadFailed] = useState("");
  const [saving, setSaving] = useState(false), [confirm, setConfirm] = useState(false);
  const [applying, setApplying] = useState(false);
  const workspace = useWorkspaceDefaults(section === "research");
  const groups: [string, Tab[]][] = [["Personal", personal], ["Lab", lab],
    ["Site administration", administration.filter(([id]) => id === "site" ? administrator : auth.admin)]];
  const listener = useGatewayListener(auth.admin);
  const policy = useFactoryLoginPolicy(auth.admin && section === "signin");
  const busy = saving || applying;
  const [reload, retry] = useState(0), [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(false);
  // Browser preferences: `originalPrefs` is what the draft started from and `current` what is saved now. Another tab
  // that saves while this draft is edited is a conflict, resolved by Use current preferences.
  const localDirty = !equal(prefs, originalPrefs);
  const localConflict = localDirty && !equal(current, originalPrefs);
  const sharedDirty = Object.keys(draft).length > 0, dirty = workspace.dirty || sharedDirty || localDirty || listener.dirty || policy.dirty;
  const cannotSave = !dirty || busy || (workspace.dirty && (workspace.disabled || workspace.conflict))
    || policy.conflict || localConflict || conflict || (sharedDirty && (loading || !!loadError)) || (policy.dirty && (!!policy.error || policy.loading))
    || (listener.dirty && (listener.loading || !!listener.loadError || listener.conflict || !listener.draft.trim()));

  // Without a local edit, follow preferences saved in another tab.
  useEffect(() => {
    if (!localDirty && !equal(current, originalPrefs)) { setOriginal(current); setPrefs(current); }
  }, [current, originalPrefs, localDirty]);
  // The shared defaults snapshot, read on open and again on Retry or Reload shared defaults. A reread replaces the
  // draft; a failure keeps the last verified snapshot unless access was lost.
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
  useDraftNavigationGuard(dirty, "Discard unsaved settings?", undefined, busy);
  // SettingsHost asks before browser Back closes the dialog. Canceling the request keeps the dialog open while there
  // are edits or a save runs; leave() then asks to discard. A request that cannot be canceled goes through leave().
  useEffect(() => {
    const request = (event: Event) => {
      if (!event.cancelable) { leave(); return; }
      if (dirty || busy) { event.preventDefault(); leave(); }
    };
    window.addEventListener(closeSettingsEvent, request);
    return () => window.removeEventListener(closeSettingsEvent, request);
  }, [dirty, busy, leave]);
  // A site default typed back to its stored value leaves the draft, so the draft holds only real changes.
  function edit(key: string, value: string, stored: string | boolean | number) {
    setDraft((previous) => {
      const next = { ...previous };
      if (String(stored) === value) delete next[key]; else next[key] = value;
      return next;
    });
    fail("");
  }
  // `workspaceOnly` is the Research defaults tab's own Save, which commits only the workspace overrides.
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
          if (unavailableRead(res.status)) { setSnapshot(null); setDraft({}); loadFailed("Site defaults unavailable."); }
          if (res.status === 409) setConflict(true);
          throw Error(config.error || "Save failed (" + res.status + ")");
        }
        setSnapshot({ ...snapshot, config }); setDraft({}); committed.push("Site defaults saved.");
        // Research settings readers elsewhere in the workbench reread on this event.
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

  // Apply runs only with nothing unsaved in the dialog, so the gateway rebinds to the address the server holds.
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
    <Dialog open wide resizable title="Settings" icon="sliders" onClose={leave} footer={<>
      <span className="label" role="status">{dirty ? "Unsaved changes" : "All changes saved"}</span>
      <span className="spacer" />
      <button className="btn" onClick={leave} disabled={busy}>Close</button>
      {/* Components is read-only; Save shows there only for edits left on another tab. */}
      {(section !== "components" || dirty) && <button className="btn primary" onClick={() => void save()} disabled={cannotSave}
        title={cannotSave && !busy ? (dirty ? "Settings are still loading or need attention before saving." : "No unsaved changes.") : undefined}>
        {saving ? "Saving…" : "Save changes"}
      </button>}
    </>}>
      <div className="settings-frame">
        <nav className="settings-tabs" aria-label="Settings sections">
          {groups.filter(([, items]) => items.length).map(([group, items]) => <div className="settings-group" role="group" aria-label={group} key={group}>
            <span className="settings-group-label" aria-hidden="true">{group}</span>
            {items.map(([id, label, icon]) => <button key={id} type="button" className="nav-link" aria-pressed={section === id} onClick={() => tab(id)}>
              <Icon name={icon} size={15} />{label}
            </button>)}
          </div>)}
        </nav>
        <div className="settings-main">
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
              <Row title="Time zone"><span className="label">Applies to every time in the workbench</span>
                <Segmented<Preferences["clock"]> label="Time zone" value={prefs.clock}
                onChange={(clock) => setPrefs({ ...prefs, clock })} options={[["utc", "UTC"], ["local", "Local"]]} /></Row>
              <Row title="Notifications">
                <span className="label">What reaches you and this browser, set on the Notifications page</span>
                <a className="btn sm" href={routeHref("notifications")}>Notification preferences</a>
              </Row>
              {auth.status === "signed-in" && <Row title="Password and authenticator">
                <span className="label">Managed on Account & access</span>
                <a className="btn sm" href={routeHref("access")}>Account & access</a>
              </Row>}
            </fieldset>}
            {section === "research" && <WorkspaceDefaults state={workspace} busy={busy} onSave={() => void save(true)} clearError={() => fail("")} />}
            {section === "site" && <>
              <p className="label settings-scope">Shared by both workbenches. New experiments record the saved revision.</p>
              {loadError && <Banner tone="warn" action={<button className="btn sm" onClick={() => retry((v) => v + 1)}>Retry</button>}>{snapshot ? "Showing the last verified defaults. " : ""}{loadError}</Banner>}
              {!snapshot && !loadError && <LoadingState label="Loading shared defaults…" />}
              {snapshot && <div className="settings-access"><StatusBadge status={snapshot.operator ? "online" : "readonly"} label={snapshot.operator ? "Administrator access" : "Read-only access"} />
                <code className="label">revision {snapshot.config.revision.slice(0, 12)}</code></div>}
              <SharedDefaults snapshot={snapshot} draft={draft} edit={edit} disabled={!snapshot?.operator || busy || loading || !!loadError} />
            </>}
            {section === "devices" && <Devices operator={snapshot?.operator}>{null}</Devices>}
            {section === "components" && <Components admin={administrator} />}
            {section === "network" && auth.admin && <>
              <p className="label settings-scope">How the research gateway listens and when idle research nodes are released.</p>
              <NodeReclamation configRevision={snapshot?.config.revision} />
              <GatewayListener state={listener} busy={busy} dirty={dirty} applying={applying} onApply={applyListener}
                onEdit={value => { fail(""); listener.edit(value); }} onReload={() => { fail(""); listener.reload(); }} />
            </>}
            {section === "signin" && auth.admin && <FactoryLoginPolicy policy={policy} busy={busy} />}
          </div>
        </div>
      </div>
    </Dialog>
    {confirm && <ConfirmAction title="Discard unsaved changes?" onCancel={() => setConfirm(false)} onConfirm={close}>
      Your saved settings stay in effect until you choose Save changes.
    </ConfirmAction>}
  </>;
}

/** Read-only list of the research components and whether this release installed each one. An administrator also
 *  sees, for each missing component, the deploy command that keeps the installed ones and adds it. */
function Components({ admin }: { admin: boolean }) {
  const installed = site.research_components;
  if (!installed) return <p className="label settings-scope">This release does not report its research components.</p>;
  return <>
    <p className="label settings-scope">Research runtimes installed on the {siteLabels.research}. A release chooses them when it is deployed.
      {admin ? <> To enable one, run its command in the DOZO checkout on the {siteLabels.research}. The release keeps the installed components and adds that one.</>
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

/** A command with a Copy button. The button reads "Copied" for 1.6 s; when the clipboard is blocked the command
 *  stays selectable on screen. */
function Command({ name, text }: { name: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="settings-command">
    <pre className="mono" aria-label={"Command that enables " + name}>{text}</pre>
    <button type="button" className="btn sm" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* Clipboard blocked; the command stays visible. */ }
    }}>{copied ? "Copied" : "Copy"}</button>
  </div>;
}

/** One settings row: the name on the left and its value and controls beside it. */
function Row({ title, children }: { title: string; children: ReactNode }) {
  return <div className="settings-row"><span className="settings-key">{title}</span>{children}</div>;
}
/** Devices & access: where Hardware status lives, the platform host, the camera preview settings and the arm
 *  calibration from the workcell monitor (read only with workcell access). `operator` is the shared-settings access
 *  from the Site defaults read: undefined while it loads, true for an administrator. `children` are extra rows drawn
 *  after the platform host. */
function Devices({ operator, children }: { operator?: boolean; children: ReactNode }) {
  const mayObserve = useWorkcellAccess();
  const reading = useMonitorReading(mayObserve ? site.ui.tasks_poll_ms : null);
  const monitor = mayObserve ? reading : null;
  const registered = calibratedBases(monitor?.scene);
  const {error, pending} = useMonitorReadStatus();
  return <>
    <p className="label settings-scope">Deployment information. Machine and device status, connection history and device participation are on Hardware → Status.</p>
    {mayObserve && error && <Banner tone="warn">Workcell monitor unavailable. Calibration details may be out of date.</Banner>}
    <Row title="Hardware status"><span className="label">Every machine, GPU and device from one status source</span>
      <a className="btn sm" href={statusHref()}>Open Hardware status</a></Row>
    <Row title={siteLabels.research}><span className="label">Platform host</span><code>{site.research.host}:{site.research.port}</code></Row>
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
