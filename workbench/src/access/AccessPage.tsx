import { useEffect, useState } from "react";
import { useAuth, directoryChanged } from "../auth";
import { Banner, PageHeader, useToast } from "../ui";
import { LoadingState, LoadingTableRow } from "../ui/LoadingState";
import { ChangePasswordDialog } from "./ChangePasswordDialog";
import { EffectivePermissions } from "./EffectivePermissions";
import { DirectoryPanel, directoryColumns, type DirectoryTab } from "./DirectoryPanel";
import { Authenticator } from "./Authenticator";
import { ResourcesPanel } from "./ResourcesPanel";
import { readJson, unavailableRead, errorText, postJson, type Directory, type Mutation } from "./api";
import "./access.css";

export default function AccessPage() {
  const auth = useAuth(),
    toast = useToast();
  const tabs: (DirectoryTab | "Resources")[] = auth.admin
    ? ["Accounts", "Teams", "Workspaces", "Resources", "Audit log"]
    : ["Resources"];
  const [tab, choose] = useState<DirectoryTab | "Resources">(auth.admin ? "Accounts" : "Resources");
  const [directory, setDirectory] = useState<Directory | null>(null),
    [error, fail] = useState(""),
    [revision, reload] = useState(0);
  const [resourceEvents, setEvents] = useState<Directory["audit"]>([]),
    [eventError, eventFailed] = useState("");
  useEffect(() => {
    const refresh = () => reload(v => v + 1);
    window.addEventListener("dozo:directory-changed", refresh);
    return () => window.removeEventListener("dozo:directory-changed", refresh);
  }, []);
  useEffect(() => {
    if (!auth.admin || tab !== "Audit log") return;
    const controller = new AbortController();
    readJson<{
      events: {
        at: number;
        actor: string;
        action: string;
        kind: string;
        object_id: string;
        workspace: string;
      }[];
    }>("/api/access/audit", { signal: controller.signal })
      .then(({ events }) => {
        if (!controller.signal.aborted) {
          eventFailed("");
          setEvents(
            events.map((e) => ({
              at: e.at,
              actor: e.actor,
              action: e.action,
              target: e.kind + " / " + e.object_id + " / " + e.workspace,
            })),
          );
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) { if (unavailableRead(e)) setEvents([]); eventFailed(errorText(e)); }
      });
    return () => controller.abort();
  }, [auth.admin, tab, revision]);
  const [permissions, showPermissions] = useState(false);
  const [factor, showFactor] = useState(false);
  const [password, passwordDialog] = useState(false);
  useEffect(() => {
    if (!auth.admin) return;
    const controller = new AbortController();
    readJson<Directory>("/api/admin/directory", { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) { setDirectory(value); fail(""); }
      })
      .catch((e) => {
        if (!controller.signal.aborted) { if (unavailableRead(e)) setDirectory(null); fail(errorText(e)); }
      });
    return () => controller.abort();
  }, [auth.admin, revision]);
  async function save(change: Mutation) {
    if (!directory || error) throw Error("Refresh the directory before making changes.");
    try { setDirectory(await postJson<Directory>("/api/admin/directory", change)); }
    catch (e) {
      if (unavailableRead(e)) { setDirectory(null); fail(errorText(e)); }
      throw e;
    }
    // Administrators have access independently of grants and team membership.
    const ownAccount = change.user === auth.user && change.action !== "set_team_member";
    directoryChanged(ownAccount || change.action === "delete_workspace");
    toast({ tone: "success", title: "Directory updated" });
  }
  return (
    <section className="access-page">
      <PageHeader title="Account & access">
        <span className="badge">
          {auth.user} · {auth.admin ? "Administrator" : "Member"}
        </span>
        {auth.access && <button className="btn" onClick={() => showPermissions(true)}>My permissions</button>}
        <button className="btn" onClick={() => showFactor(true)}>
          Authenticator · {auth.mfa_enabled ? "On" : "Off"}
        </button>
        <button className="btn" onClick={() => passwordDialog(true)}>
          Change password
        </button>
      </PageHeader>
      {!auth.admin && (
        <p className="label">
          {auth.workspaces.find((w) => w.id === auth.workspace)?.name ?? "No active workspace"} ·{" "}
          {auth.workspaces.find((w) => w.id === auth.workspace)?.role === "editor"
            ? "Editor · read and write"
            : auth.workspace
              ? "Viewer · read only"
              : "Awaiting access"}
        </p>
      )}
      {auth.admin && (
        <nav className="access-tabs" aria-label="Access sections">
          {tabs.map((id) => (
            <button key={id} className="btn" aria-pressed={tab === id} onClick={() => choose(id)}>
              {id}
            </button>
          ))}
        </nav>
      )}
      {error && (
        <Banner
          tone={directory ? "warn" : "danger"}
          action={
            <button className="btn sm" onClick={() => reload((v) => v + 1)}>
              Retry
            </button>
          }
        >
          {directory ? "Directory update delayed. Showing the last verified entries. " : ""}{error}
        </Banner>
      )}
      {tab === "Audit log" && eventError && (
        <Banner tone="warn" action={<button className="btn sm" onClick={()=>reload(v=>v+1)}>Retry</button>}>{resourceEvents.length ? "Showing the last verified resource events. " : "Resource audit unavailable. "}{eventError}</Banner>
      )}
      <section className="access-content" aria-label={tab + " management"}>
        <h2>{tab}</h2>
        {tab === "Resources" ? (
          <ResourcesPanel directory={error ? null : directory} />
        ) : auth.admin && directory ? (
          <fieldset style={{border:0, padding:0, margin:0, minWidth:0}} disabled={!!error}><DirectoryPanel
            key={tab}
            readOnly={!!error}
            tab={tab}
            directory={
              tab === "Audit log"
                ? { ...directory, audit: [...directory.audit, ...resourceEvents].sort((a, b) => b.at - a.at) }
                : directory
            }
            currentUser={auth.user!}
            save={save}
          /></fieldset>
        ) : !error && (tab === "Accounts" || tab === "Audit log" ? (
          <div className="table-scroll">
            <table className="data-table" aria-label={tab}>
              <thead>{directoryColumns[tab]}</thead>
              <tbody><LoadingTableRow columns={tab === "Accounts" ? 5 : 4} label="Loading directory…" /></tbody>
            </table>
          </div>
        ) : <LoadingState label="Loading directory…" />)}
      </section>
      {permissions && auth.access && <EffectivePermissions access={auth.access}
        workspace={auth.workspaces.find(w => w.id === auth.workspace)?.name} close={() => showPermissions(false)} />}
      {factor && <Authenticator enabled={auth.mfa_enabled} close={() => showFactor(false)} />}
      {password && <ChangePasswordDialog close={() => passwordDialog(false)} />}
    </section>
  );
}
