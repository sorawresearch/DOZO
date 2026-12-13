// Account & access: the signed-in account's own controls (permissions, authenticator, password) and, for a
// platform administrator, the account directory, resources and audit log in tabs. Reads and writes the directory
// through GET and POST /api/admin/directory and hands the other tabs to ResourcesPanel and AuditLog. Mounted by
// main.tsx for the "access" route.
import { useEffect, useState } from "react";
import { useAuth, directoryChanged } from "../auth";
import { Banner, PageHeader, useToast } from "../ui";
import { ChangePasswordDialog } from "./ChangePasswordDialog";
import { EffectivePermissions } from "./EffectivePermissions";
import { DirectoryPanel, type DirectoryTab } from "./DirectoryPanel";
import { Authenticator } from "./Authenticator";
import { AuditLog } from "./AuditLog";
import { ResourcesPanel } from "./ResourcesPanel";
import { readJson, unavailableRead, errorText, postJson, type Directory, type Mutation } from "./api";
import "./access.css";

/** A tab of the page, named as its label reads. A member sees only Resources. */
type Tab = DirectoryTab | "Resources" | "Audit log";
/** Each tab's key in the address (`?tab=`), so a link or reload opens the same tab. The first tab has no key. */
const keys: [Tab, string][] = [["Accounts", "accounts"], ["Teams", "teams"], ["Workspaces", "workspaces"], ["Resources", "resources"], ["Audit log", "audit"]];

/**
 * What a saved directory change did, in the words of the change itself, for the success toast. Team and workspace
 * names come from `directory` as it was before the save, so a rename reads "from old to new".
 */
function describe(change: Mutation, directory: Directory | null) {
  const user = String(change.user ?? ""), id = String(change.id ?? "");
  const team = directory?.teams.find((t) => t.id === id)?.name ?? id;
  const workspace = directory?.workspaces.find((w) => w.id === id)?.name ?? id;
  switch (change.action) {
    case "create_account": return "Created account " + user;
    case "update_account": {
      const done = [];
      if (change.enabled === true) done.push("Reactivated " + user);
      if (change.enabled === false) done.push("Deactivated " + user);
      if (change.admin === true) done.push("Made " + user + " an administrator");
      if (change.admin === false) done.push("Removed administrator privileges from " + user);
      if (change.password) done.push("Reset the password for " + user);
      return done.join(". ") || "Updated " + user;
    }
    case "delete_account": return "Retired account " + user;
    case "revoke_sessions": return "Ended all sessions for " + user;
    case "reset_mfa": return "Reset the authenticator for " + user;
    case "create_team": case "create_workspace":
      // "create_".length is 7, which leaves "team" or "workspace".
      return "Created " + change.action.slice(7) + " " + String(change.name ?? id);
    case "rename_team": return "Renamed team " + team + " to " + String(change.name);
    case "rename_workspace": return "Renamed workspace " + workspace + " to " + String(change.name);
    case "delete_team": return "Deleted team " + team;
    case "delete_workspace": return "Deleted workspace " + workspace;
    case "set_team_member": return change.member ? "Added " + user + " to " + team : "Removed " + user + " from " + team;
    case "grant_workspace": {
      const who = String(change.subject) + (change.subject_type === "team" ? " (team)" : "");
      return change.role ? "Granted " + String(change.role) + " on " + workspace + " to " + who : "Revoked access to " + workspace + " for " + who;
    }
    default: return "Directory updated";
  }
}

/**
 * The Account & access page. Every signed-in account gets its own permissions, authenticator and password controls
 * in the header. An administrator also gets the Accounts, Teams, Workspaces, Resources and Audit log tabs; a member
 * sees its active workspace and role and the Resources tab alone.
 *
 * The chosen tab lives in `?tab=` and follows Back and Forward. The directory is read once per mount and again
 * when another tab of the browser reports a directory change or when Retry is pressed. After a failed read the
 * last verified directory stays on screen, read only, under a warning; a lost authorization clears it.
 */
export default function AccessPage() {
  const auth = useAuth(),
    toast = useToast();
  const tabs: Tab[] = auth.admin
    ? ["Accounts", "Teams", "Workspaces", "Resources", "Audit log"]
    : ["Resources"];
  const fromAddress = () => {
    const key = new URLSearchParams(location.search).get("tab");
    const found = keys.find(([, k]) => k === key)?.[0];
    return found && tabs.includes(found) ? found : tabs[0];
  };
  const [tab, setTab] = useState<Tab>(fromAddress);
  // Replace the history entry: switching tabs is a view change, so Back leaves the page instead of stepping through tabs.
  function choose(next: Tab) {
    const url = new URL(location.href);
    if (next === tabs[0]) url.searchParams.delete("tab");
    else url.searchParams.set("tab", keys.find(([t]) => t === next)![1]);
    history.replaceState(history.state, "", url);
    setTab(next);
  }
  const [directory, setDirectory] = useState<Directory | null>(null),
    [error, fail] = useState(""),
    [revision, reload] = useState(0);
  useEffect(() => {
    // auth.ts raises dozo:directory-changed when another browser tab saved a directory change.
    const refresh = () => reload(v => v + 1);
    const follow = () => setTab(fromAddress());
    window.addEventListener("dozo:directory-changed", refresh);
    window.addEventListener("popstate", follow);
    return () => { window.removeEventListener("dozo:directory-changed", refresh); window.removeEventListener("popstate", follow); };
    // The signed-in application remounts when the account or role changes, so the tab list is fixed here.
  }, []);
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
        // Only a lost authorization clears the directory; a timeout or server error keeps the last verified one.
        if (!controller.signal.aborted) { if (unavailableRead(e)) setDirectory(null); fail(errorText(e)); }
      });
    return () => controller.abort();
  }, [auth.admin, revision]);
  // Save one directory change. The response is the whole updated directory. A rejection is rethrown so the
  // dialog keeps its draft and shows the message (under the named field when there is one).
  async function save(change: Mutation) {
    if (!directory || error) throw Error("Refresh the directory before making changes.");
    try { setDirectory(await postJson<Directory>("/api/admin/directory", change)); }
    catch (e) {
      if (unavailableRead(e)) { setDirectory(null); fail(errorText(e)); }
      throw e;
    }
    // Administrators have access independently of grants and team membership. This tab re-reads its session either
    // way. A change to one's own account, or a deleted workspace (which may be the active one), makes the other tabs
    // drop their identity and read it again; any other change only asks them to refresh it and the directory.
    const ownAccount = change.user === auth.user && change.action !== "set_team_member";
    directoryChanged(ownAccount || change.action === "delete_workspace");
    toast({ tone: "success", title: describe(change, directory) });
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
        <nav className="line-tabs access-tabs" aria-label="Access sections">
          {tabs.map((id) => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => choose(id)}>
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
      <section className="access-content" aria-label={tab + " management"}>
        <h2>{tab}</h2>
        {tab === "Resources" ? (
          <ResourcesPanel directory={error ? null : directory} />
        ) : tab === "Audit log" ? (
          auth.admin && <AuditLog directory={directory} revision={revision} retry={() => reload((v) => v + 1)} />
        ) : auth.admin && (directory || !error) && (
          // A disabled fieldset turns off every control of a stale directory at once.
          <fieldset style={{border:0, padding:0, margin:0, minWidth:0}} disabled={!!error}>
            <DirectoryPanel
              key={tab}
              readOnly={!!error}
              tab={tab}
              directory={directory}
              currentUser={auth.user!}
              save={save}
            />
          </fieldset>
        )}
      </section>
      {permissions && auth.access && <EffectivePermissions access={auth.access}
        workspace={auth.workspaces.find(w => w.id === auth.workspace)?.name} close={() => showPermissions(false)} />}
      {factor && <Authenticator enabled={auth.mfa_enabled} close={() => showFactor(false)} />}
      {password && <ChangePasswordDialog close={() => passwordDialog(false)} />}
    </section>
  );
}
