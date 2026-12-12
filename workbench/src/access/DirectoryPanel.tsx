import { PasswordField, PasswordHint, verifyPasswordPair } from "./PasswordField";
import { useState } from "react";
import { useAuth } from "../auth";
import { Select } from "../ui/Select";
import { Banner, EmptyState } from "../ui";
import { ActionDialog, Field } from "./ActionDialog";
import type { Account, Directory, Mutation, WorkspaceRecord } from "./api";

export type DirectoryTab = "Accounts" | "Teams" | "Workspaces" | "Audit log";
type DialogState = {
  type:
    | "create"
    | "edit"
    | "members"
    | "grant"
    | "remove"
    | "revoke"
    | "retire"
    | "endSessions"
    | "resetFactor";
  id?: string;
  initialFlags?: Pick<Account, "enabled" | "admin">;
  subject?: string;
  subjectType?: "user" | "team";
};
type Props = {
  tab: DirectoryTab;
  directory: Directory;
  save: (change: Mutation) => Promise<void>;
  currentUser: string;
  readOnly?: boolean;
};
const slug = "[a-z][a-z0-9_\\-]{0,47}";

/** The header rows of the two directory tables, also shown while the directory is read. */
export const directoryColumns = {
  Accounts: <tr><th>Account</th><th>Role</th><th>Status</th><th>Teams</th><th /></tr>,
  "Audit log": <tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th></tr>,
};

export function DirectoryPanel({ tab, directory, save, currentUser, readOnly }: Props) {
  const [dialog, open] = useState<DialogState | null>(null),
    [query, search] = useState("");
  const { accounts, teams, workspaces, audit } = directory;
  const { mfa_enabled } = useAuth();
  const [kind, setKind] = useState<"user" | "team">("user"),
    [subject, setSubject] = useState(""),
    [permission, setPermission] = useState("viewer");
  const [member, setMember] = useState("");
  const match = (...v: string[]) => v.join(" ").toLowerCase().includes(query.trim().toLowerCase());
  const noun = tab === "Accounts" ? "account" : tab === "Teams" ? "team" : "workspace";
  const rows = tab === "Teams" ? teams : workspaces;
  const selected = rows.find((row) => row.id === dialog?.id);
  const account = accounts.find((row) => row.user === dialog?.id);
  const team = teams.find((row) => row.id === dialog?.id);
  const workspace = workspaces.find((row) => row.id === dialog?.id);
  // A new grant offers members only: administrators already reach every workspace, and existing grants are edited in place.
  const principals =
    kind === "user"
      ? accounts.filter((a) => a.enabled && !a.admin && !workspace?.users[a.user]).map((a) => a.user)
      : teams.filter((t) => !workspace?.teams[t.id]).map((t) => t.id);
  const target = dialog?.subject || (subject && !principals.includes(subject) ? "" : subject || principals[0]);
  const availableMembers = accounts.filter((a) => a.enabled && !team?.members.includes(a.user));
  const memberId = member && !availableMembers.some(a => a.user === member) ? "" : member || availableMembers[0]?.user;
  const close = () => open(null);
  const editGrant = (w: WorkspaceRecord, k: "user" | "team" = "user", s = "") => {
    setKind(k);
    setSubject(s);
    setPermission(s ? (k === "user" ? w.users : w.teams)[s] : "viewer");
    open({ type: "grant", id: w.id, subject: s, subjectType: k });
  };
  const grants = (w: WorkspaceRecord) => [
    ...Object.entries(w.users).map(([who, role]) => ({ group: "user" as const, who, role })),
    ...Object.entries(w.teams).map(([who, role]) => ({ group: "team" as const, who, role })),
  ];
  if (tab === "Audit log")
    return (
      <div className="table-scroll">
        <table className="data-table" aria-label="Audit log">
          <thead>{directoryColumns["Audit log"]}</thead>
          <tbody>
            {audit.map((entry, i) => (
              <tr key={i}>
                <td className="mono">{entry.at ? new Date(entry.at * 1000).toLocaleString() : "—"}</td>
                <td>{entry.actor}</td>
                <td>{entry.action}</td>
                <td>{entry.target ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {audit.length === 0 && <p>No events recorded.</p>}
      </div>
    );
  return (
    <>
      <div className="access-tools">
        <input
          className="input"
          aria-label={"Search " + tab.toLowerCase()}
          placeholder={"Find " + noun + "…"}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <button className="btn primary" onClick={() => open({ type: "create" })}>
          Create {noun}
        </button>
      </div>
      {tab === "Accounts" ? (
        <div className="table-scroll">
          <table className="data-table account-directory" aria-label="Accounts">
            <thead>{directoryColumns.Accounts}</thead>
            <tbody>
              {accounts
                .filter((a) => match(a.user))
                .map((a) => (
                  <tr key={a.user}>
                    <td>
                      <b>{a.user}</b>
                      {a.user === currentUser && <small> You</small>}
                    </td>
                    <td>{a.admin ? "Administrator" : "Member"}</td>
                    <td>{a.enabled ? "Active" : "Disabled"}</td>
                    <td>
                      <span className="account-team-label" aria-hidden="true">Teams </span>
                      {teams
                        .filter((t) => t.members.includes(a.user))
                        .map((t) => t.name)
                        .join(", ") || "—"}
                    </td>
                    <td>
                      <button className="btn sm" onClick={() => open({ type: "edit", id: a.user, initialFlags: a })}>
                        Manage
                      </button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="access-list">
          {rows
            .filter((row) => match(row.name, row.id))
            .map((row) => {
              const isTeam = "members" in row;
              return (
                <section className="access-card" key={row.id}>
                  <header>
                    <div>
                      <h3>{row.name}</h3>
                      <small className="mono">{row.id}</small>
                    </div>
                    {row.id !== "legacy" && (
                      <button className="btn sm" onClick={() => open({ type: "edit", id: row.id })}>
                        Manage
                      </button>
                    )}
                  </header>
                  {isTeam ? (
                    <>
                      <div className="access-tags">
                        {row.members.map((name) => (
                          <span key={name}>{name}</span>
                        ))}
                        {!row.members.length && <small>No members</small>}
                      </div>
                      <button
                        className="text-btn"
                        onClick={() => {
                          setMember("");
                          open({ type: "members", id: row.id });
                        }}
                      >
                        Manage members
                      </button>
                    </>
                  ) : row.id === "legacy" ? (
                    <p>Historical resources · administrators only</p>
                  ) : (
                    <>
                      <ul>
                        {grants(row).map((g) => (
                          <li key={g.group + "-" + g.who}>
                            <span>
                              {g.who} <small>{g.group}</small>
                            </span>
                            <button
                              className="text-btn"
                              aria-label={"Edit " + g.who + " access"}
                              onClick={() => editGrant(row, g.group, g.who)}
                            >
                              {g.role}
                            </button>
                          </li>
                        ))}
                      </ul>
                      <button className="text-btn" onClick={() => editGrant(row)}>
                        Grant access
                      </button>
                    </>
                  )}
                </section>
              );
            })}
          {!rows.length && (
            <EmptyState icon={tab === "Teams" ? "user" : "folder"} title={"No " + tab.toLowerCase() + " yet"} />
          )}
        </div>
      )}

      {dialog?.type === "create" && (
        <ActionDialog readOnly={readOnly}
          title={"Create " + noun}
          label={"Create " + noun}
          close={close}
          submit={(form) =>
            save(
              tab === "Accounts"
                ? {
                    action: "create_account",
                    user: form.get("user"),
                    password: form.get("password"),
                    admin: form.has("admin"),
                  }
                : { action: "create_" + noun, id: form.get("id"), name: form.get("name") },
            )
          }
        >
          {tab === "Accounts" ? (
            <>
              <Field label="Account ID">
                <input name="user" className="input" autoComplete="off" required maxLength={64} />
              </Field>
              <PasswordField label="Initial password" name="password" />
              <PasswordHint />
              <label>
                <input name="admin" type="checkbox" /> Grant administrator privileges
              </label>
            </>
          ) : (
            <>
              <Field label="Name">
                <input name="name" className="input" maxLength={96} required />
              </Field>
              <Field label="ID">
                <input
                  name="id"
                  className="input mono"
                  maxLength={48}
                  pattern={slug}
                  required
                  title="Start with a lowercase letter; use lowercase letters, numbers, hyphens or underscores."
                />
              </Field>
              <small className="label">Starts with a lowercase letter, then lowercase letters, numbers, hyphens or underscores. The ID stays fixed; the name can change later.</small>
            </>
          )}
        </ActionDialog>
      )}
      {dialog?.type === "edit" && account && tab === "Accounts" && (
        <ActionDialog readOnly={readOnly}
          title={"Manage " + account.user}
          review={form => {
            verifyPasswordPair(form, "password", "repeat");
            if (form.get("password")) return "Reset the password for " + account.user + " and end their active sessions?";
          }}
          close={close}
          submit={(form) => {
            const change: Mutation = { action: "update_account", user: account.user };
            if (!account.deployment_managed) {
              if (account.admin !== form.has("admin")) change.admin = form.has("admin");
              if (account.enabled !== form.has("enabled")) change.enabled = form.has("enabled");
            }
            const password = form.get("password");
            if (password) change.password = password;
            return Object.keys(change).length > 2 ? save(change) : Promise.resolve();
          }}
        >
          {dialog.initialFlags && (dialog.initialFlags.enabled !== account.enabled || dialog.initialFlags.admin !== account.admin) && (
            <Banner tone="warn">This account changed. Review its updated status and privileges before saving.</Banner>
          )}
          {/* Refresh only the flag that changed on the server, preserving the rest of the draft. */}
          <label>
            <input key={String(account.enabled)} name="enabled" type="checkbox" defaultChecked={account.enabled} disabled={account.deployment_managed} /> Account enabled
          </label>
          <label>
            <input key={String(account.admin)} name="admin" type="checkbox" defaultChecked={account.admin} disabled={account.deployment_managed} /> Administrator privileges
          </label>
          <PasswordField label="Reset password (optional)" name="password" required={false} />
          <PasswordField label="Confirm reset password" name="repeat" required={false} />
          <p className="label">Resetting the password ends this account’s sessions.</p>
          {account.deployment_managed && <p className="label">The built-in administrator stays enabled and keeps its custom password across deployments.</p>}
          {account.mfa_enabled && (
            <button
              className="btn"
              type="button"
              onClick={() => open({ type: "resetFactor", id: account.user })}
            >
              Reset authenticator
            </button>
          )}
          <button className="btn" type="button" onClick={() => open({ type: "endSessions", id: account.user })}>
            End all sessions
          </button>
          {!account.deployment_managed && <button
            className="text-btn tone-danger"
            type="button"
            onClick={() => open({ type: "retire", id: account.user })}
          >
            Retire account
          </button>}
        </ActionDialog>
      )}
      {dialog?.type === "resetFactor" && account && (
        <ActionDialog readOnly={readOnly}
          title={"Reset authenticator for " + account.user + "?"}
          label="Reset authenticator"
          danger
          close={close}
          submit={(f) =>
            save({
              action: "reset_mfa",
              user: account.user,
              current_password: f.get("password"),
              code: f.get("code") || "",
            })
          }
        >
          <p>This removes the account’s authenticator and ends its sessions.</p>
          <PasswordField label="Your administrator password" name="password" current />
          {mfa_enabled && (
            <Field label="Your authenticator or recovery code">
              <input className="input" required name="code" autoComplete="one-time-code" />
            </Field>
          )}
        </ActionDialog>
      )}
      {account && (dialog?.type === "endSessions" || dialog?.type === "retire") && (
        <ActionDialog readOnly={readOnly}
          title={(dialog.type === "retire" ? "Retire account " : "End all sessions for ") + account.user + "?"}
          danger
          label={dialog.type === "retire" ? "Retire account" : "End sessions"}
          close={close}
          submit={() =>
            save({
              action: dialog.type === "retire" ? "delete_account" : "revoke_sessions",
              user: account.user,
            })
          }
        >
          <p>
            {dialog.type === "retire"
              ? "The operator ID will be permanently retired. Resource ownership remains in the research records."
              : "The account must sign in again on every device."}
          </p>
        </ActionDialog>
      )}
      {dialog?.type === "edit" && selected && tab !== "Accounts" && (
        <ActionDialog readOnly={readOnly}
          title={"Manage " + selected.name}
          close={close}
          submit={(form) => save({ action: "rename_" + noun, id: selected.id, name: form.get("name") })}
        >
          <Field label="Name">
            <input className="input" name="name" defaultValue={selected.name} required maxLength={96} />
          </Field>
          <button
            className="text-btn tone-danger"
            type="button"
            onClick={() => open({ type: "remove", id: selected.id })}
          >
            Delete {noun}
          </button>
        </ActionDialog>
      )}
      {dialog?.type === "remove" && selected && (
        <ActionDialog readOnly={readOnly}
          title={"Delete " + selected.name + "?"}
          label={"Delete " + noun}
          danger
          close={close}
          submit={() => save({ action: "delete_" + noun, id: selected.id })}
        >
          <p>Remove this {noun} and its access grants.</p>
          {noun === "workspace" && <p>The workspace must be empty before it can be deleted.</p>}
        </ActionDialog>
      )}
      {dialog?.type === "members" && team && (
        <ActionDialog readOnly={readOnly}
          title={"Members of " + team.name}
          label="Add member"
          close={close}
          submit={() => {
            if (!availableMembers.length) throw Error("All enabled accounts are already members.");
            if (!memberId) throw Error("Select an account.");
            return save({
              action: "set_team_member",
              id: team.id,
              user: memberId,
              member: true,
            });
          }}
        >
          <ul>
            {team.members.map((u) => (
              <li key={u}>
                {u}
                <button
                  className="text-btn tone-danger"
                  type="button"
                  onClick={() => open({ type: "revoke", id: team.id, subject: u })}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <Field label="Account">
            <Select value={memberId} onValueChange={setMember} aria-label="Account">
              {!memberId && availableMembers.length > 0 && <option disabled value="">Choose an account</option>}
              {availableMembers.map((a) => (
                <option key={a.user} value={a.user}>
                  {a.user}
                </option>
              ))}
            </Select>
          </Field>
        </ActionDialog>
      )}
      {dialog?.type === "revoke" && team && tab === "Teams" && (
        <ActionDialog readOnly={readOnly}
          title={"Remove " + dialog.subject + " from " + team.name + "?"}
          label="Remove member"
          danger
          close={close}
          submit={() => save({ action: "set_team_member", id: team.id, user: dialog.subject, member: false })}
        >
          <p>Team membership grants end when the change is saved.</p>
        </ActionDialog>
      )}
      {dialog?.type === "grant" && workspace && (
        <ActionDialog readOnly={readOnly}
          title={"Access to " + workspace.name}
          label="Save access"
          close={close}
          submit={() => {
            if (!target) throw Error("Select an account or team.");
            return save({
              action: "grant_workspace",
              id: workspace.id,
              subject_type: kind,
              subject: target,
              role: permission || null,
            });
          }}
        >
          <Field label="Grant to">
            <Select
              aria-label="Principal type"
              value={kind}
              disabled={!!dialog.subject}
              onValueChange={(v) => {
                setKind(v as typeof kind);
                setSubject("");
              }}
            >
              <option value="user">Account</option>
              <option value="team">Team</option>
            </Select>
          </Field>
          <Field label={kind === "user" ? "Account" : "Team"}>
            <Select
              aria-label="Principal"
              value={target}
              disabled={!!dialog.subject}
              onValueChange={setSubject}
            >
              {!target && principals.length > 0 && <option disabled value="">Choose a principal</option>}
              {Array.from(new Set([...(dialog.subject ? [dialog.subject] : []), ...principals])).map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Permission">
            <Select aria-label="Permission" value={permission} onValueChange={setPermission}>
              <option value="viewer">Viewer · read</option>
              <option value="editor">Editor · read and write</option>
              {dialog.subject && <option value="">Remove grant</option>}
            </Select>
          </Field>
        </ActionDialog>
      )}
    </>
  );
}
