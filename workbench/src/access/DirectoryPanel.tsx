// The Accounts, Teams and Workspaces tabs of Account & access, for platform administrators: lists with search and
// the dialogs that create, edit, retire and grant. Every change goes through the `save` callback of AccessPage,
// which posts it to /api/admin/directory; this module reads nothing from the server itself.
import { PasswordField, PasswordHint, verifyPasswordPair } from "./PasswordField";
import { useState } from "react";
import { useAuth } from "../auth";
import { Select } from "../ui/Select";
import { Banner, EmptyState, Time, useToast } from "../ui";
import { LoadingState, LoadingTableRow } from "../ui/LoadingState";
import { ActionDialog, Field } from "./ActionDialog";
import { errorText, type Account, type Directory, type Mutation, type WorkspaceRecord } from "./api";

/** The directory tab a DirectoryPanel shows. */
export type DirectoryTab = "Accounts" | "Teams" | "Workspaces";
/**
 * The open dialog. `id` is the account ID, team ID or workspace ID it acts on. `initialFlags` keeps the account's
 * active and administrator flags as the Manage dialog opened, to warn when a directory refresh changes them under
 * the draft.
 * `subject` and `subjectType` name the account or team of an existing grant or team membership.
 */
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
    | "resetFactor"
    | "withdraw";
  id?: string;
  initialFlags?: Pick<Account, "enabled" | "admin">;
  subject?: string;
  subjectType?: "user" | "team";
};
type Props = {
  /** Which list to show. AccessPage remounts the panel per tab, so dialogs and search start fresh. */
  tab: DirectoryTab;
  /** The last verified directory, or null while the first read is pending (the lists show a loading row). */
  directory: Directory | null;
  /** Posts one change; it rejects with the server's message, and the dialog stays open with its draft. */
  save: (change: Mutation) => Promise<void>;
  /** The signed-in account ID, marked "You" in the accounts table. */
  currentUser: string;
  /** The directory is stale after a failed read: dialogs keep their drafts but cannot submit. */
  readOnly?: boolean;
};
/** Team and workspace IDs: a lowercase letter, then up to 47 lowercase letters, digits, hyphens or underscores. */
const slug = "[a-z][a-z0-9_\\-]{0,47}";

/** The header row of the accounts table, also shown while the directory is read. */
const accountColumns = <tr><th>Account</th><th>Role</th><th>Status</th><th>Last sign-in</th><th>Teams</th><th /></tr>;

/**
 * One directory tab: a search field, a create button and the list, then whichever dialog is open.
 *
 * - Accounts: a table of active accounts (deactivated ones behind a filter), each with Manage, which edits the
 *   flags, resets the password, resets the authenticator, ends sessions or retires the account.
 * - Teams: a card per team with its members and Manage members.
 * - Workspaces: a card per workspace with its grants; each grant's role opens an edit and Revoke withdraws it.
 *   The historical "legacy" workspace is listed without controls.
 *
 * Dialogs are ActionDialogs: they validate their fields, show a server rejection under the field it names, and
 * leave focus on the first invalid field.
 */
export function DirectoryPanel({ tab, directory, save, currentUser, readOnly }: Props) {
  const [dialog, open] = useState<DialogState | null>(null),
    [query, search] = useState(""),
    [deactivated, showDeactivated] = useState(false);
  const toast = useToast();
  const { accounts = [], teams = [], workspaces = [] } = directory ?? {};
  const { mfa_enabled } = useAuth();
  const [kind, setKind] = useState<"user" | "team">("user"),
    [subject, setSubject] = useState(""),
    [permission, setPermission] = useState("viewer");
  const [member, setMember] = useState("");
  // Case-insensitive substring search over the given labels.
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
  // The grant's subject: fixed when editing an existing grant, otherwise the choice if it is still offered.
  const target = dialog?.subject || (principals.includes(subject) ? subject : "");
  const availableMembers = accounts.filter((a) => a.enabled && !team?.members.includes(a.user));
  // The account to add: the choice while it is still available, otherwise the first available account.
  const memberId = member && !availableMembers.some(a => a.user === member) ? "" : member || availableMembers[0]?.user;
  const close = () => open(null);
  // Open the grant dialog for a new grant (no `s`) or for the existing grant of account or team `s`.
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
  const hidden = accounts.filter((a) => !a.enabled).length;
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
        {tab === "Accounts" && <label className="access-filter">
          <input type="checkbox" checked={deactivated} onChange={(e) => showDeactivated(e.target.checked)} />
          Show deactivated{hidden ? " (" + hidden + ")" : ""}
        </label>}
        <button className="btn primary" disabled={!directory} onClick={() => open({ type: "create" })}>
          Create {noun}
        </button>
      </div>
      {tab === "Accounts" ? (
        <div className="table-scroll">
          <table className="data-table account-directory" aria-label="Accounts">
            <thead>{accountColumns}</thead>
            <tbody>
              {!directory && <LoadingTableRow columns={6} label="Loading directory…" />}
              {accounts
                .filter((a) => match(a.user) && (a.enabled || deactivated))
                .map((a) => (
                  <tr key={a.user}>
                    <td>
                      <b>{a.user}</b>
                      {a.user === currentUser && <small> You</small>}
                    </td>
                    <td>{a.admin ? "Administrator" : "Member"}</td>
                    <td>{a.enabled ? "Active" : "Deactivated"}</td>
                    <td className="mono">
                      <span className="account-team-label" aria-hidden="true">Last sign-in </span>
                      {a.last_sign_in ? <Time at={a.last_sign_in} /> : "Never"}
                    </td>
                    <td>
                      <span className="account-team-label" aria-hidden="true">Teams </span>
                      {teams
                        .filter((t) => t.members.includes(a.user))
                        .map((t) => t.name)
                        .join(", ") || "—"}
                    </td>
                    <td className="account-actions">
                      {!a.enabled && <button className="btn sm" disabled={readOnly}
                        onClick={() => void save({ action: "update_account", user: a.user, enabled: true })
                          .catch((e) => toast({ tone: "danger", title: errorText(e) }))}>
                        Reactivate
                      </button>}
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
                              {g.who} <small>{g.group === "user" ? "account" : "team"}</small>
                            </span>
                            <span className="access-grant-actions">
                              <button
                                className="text-btn"
                                aria-label={"Edit " + g.who + " access"}
                                title="Change the role"
                                onClick={() => editGrant(row, g.group, g.who)}
                              >
                                {g.role}
                              </button>
                              <button
                                className="text-btn tone-danger"
                                aria-label={"Revoke " + g.who + " access"}
                                onClick={() => open({ type: "withdraw", id: row.id, subject: g.who, subjectType: g.group })}
                              >
                                Revoke
                              </button>
                            </span>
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
          {!directory ? <LoadingState label="Loading directory…" /> : !rows.length && (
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
            // Send only the flags that differ from the current record (never for the built-in administrator) and a
            // password only when one was typed.
            const change: Mutation = { action: "update_account", user: account.user };
            if (!account.deployment_managed) {
              if (account.admin !== form.has("admin")) change.admin = form.has("admin");
              if (account.enabled !== form.has("enabled")) change.enabled = form.has("enabled");
            }
            const password = form.get("password");
            if (password) change.password = password;
            // `action` and `user` are always present; with nothing else there is nothing to save.
            return Object.keys(change).length > 2 ? save(change) : Promise.resolve();
          }}
        >
          {dialog.initialFlags && (dialog.initialFlags.enabled !== account.enabled || dialog.initialFlags.admin !== account.admin) && (
            <Banner tone="warn">This account changed. Review its updated status and privileges before saving.</Banner>
          )}
          {/* Refresh only the flag that changed on the server, preserving the rest of the draft. */}
          <label>
            <input key={String(account.enabled)} name="enabled" type="checkbox" defaultChecked={account.enabled} disabled={account.deployment_managed} /> Account active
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
              ? "The account ID is retired for good and cannot be reactivated or reused. To pause access instead, deactivate the account. Resource ownership remains in the research records."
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
      {dialog?.type === "withdraw" && workspace && dialog.subject && (
        <ActionDialog readOnly={readOnly}
          title={"Revoke access to " + workspace.name + " for " + dialog.subject + "?"}
          label="Revoke access"
          danger
          close={close}
          submit={() => save({ action: "grant_workspace", id: workspace.id, subject_type: dialog.subjectType, subject: dialog.subject, role: null })}
        >
          <p>{dialog.subjectType === "team"
            ? "Members of this team lose the access it gave them. Access granted to them directly or through another team stays."
            : "The account loses this direct grant. Access through a team stays."}</p>
        </ActionDialog>
      )}
      {dialog?.type === "grant" && workspace && (
        <ActionDialog readOnly={readOnly}
          title={"Access to " + workspace.name}
          label="Save access"
          close={close}
          submit={() => {
            if (!target) throw Error(kind === "user" ? "Choose an account." : "Choose a team.");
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
              aria-label="Grant to"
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
              aria-label={kind === "user" ? "Account" : "Team"}
              value={target}
              disabled={!!dialog.subject}
              onValueChange={setSubject}
            >
              {!target && principals.length > 0 && <option disabled value="">{kind === "user" ? "Choose an account" : "Choose a team"}</option>}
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
              {dialog.subject && <option value="">Revoke access</option>}
            </Select>
          </Field>
        </ActionDialog>
      )}
    </>
  );
}
