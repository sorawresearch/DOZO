"""The administrator audit log: account and resource events in one newest-first list.

Account events live in the account directory, resource events in the resource catalog. A page merges
both by (time, source, ID), so a cursor stays exact when several events share a second. Filters apply
in SQL before the merge. Labels and targets are written for people; the stored codes stay unchanged.
"""

import csv
from datetime import datetime, timezone
import heapq
import io
from pathlib import Path
import re
import sqlite3

LABELS = {
    "sign_in": "Signed in",
    "sign_in_denied": "Sign-in refused",
    "sign_out": "Signed out",
    "change_password": "Changed own password",
    "set_password": "Reset password on the host console",
    "bootstrap": "Created the first administrator",
    "provision_admin": "Provisioned the built-in administrator",
    "factory_login_policy": "Changed the sign-in policy",
    "local_reset_mfa": "Reset authenticator on the host console",
    "admin_reset_mfa": "Reset an account's authenticator",
    "mfa_enrollment_started": "Started authenticator setup",
    "mfa_enabled": "Turned on authenticator",
    "mfa_disabled": "Turned off authenticator",
    "retire_deployment_factor": "Retired the deployment factor",
    "create_account": "Created account",
    "update_account": "Changed account",
    "delete_account": "Retired account",
    "revoke_sessions": "Ended sessions",
    "create_team": "Created team",
    "rename_team": "Renamed team",
    "delete_team": "Deleted team",
    "set_team_member": "Changed team membership",
    "create_workspace": "Created workspace",
    "rename_workspace": "Renamed workspace",
    "delete_workspace": "Deleted workspace",
    "grant_workspace": "Changed workspace access",
    "upload": "Uploaded file",
    "archive": "Archived resource",
    "restore": "Restored resource",
    "assign": "Reassigned resource",
    "rename": "Renamed file",
    "purge": "Deleted file permanently",
    "publication_failed": "Publication failed",
}
ACCOUNT_TARGETS = ("create_account", "update_account", "delete_account", "revoke_sessions", "change_password",
                   "set_password", "bootstrap", "provision_admin", "local_reset_mfa", "admin_reset_mfa")
WORKSPACE_TARGETS = ("create_workspace", "rename_workspace", "delete_workspace")
CURSOR = re.compile(r"(\d+(?:\.\d+)?)\|([ar])\|(\d+)\Z")


def label(action):
    return LABELS.get(action) or action.replace("_", " ").capitalize()


def parse(args):
    """Validate the query of GET /api/access/audit. Times are Unix seconds; `until` is exclusive."""
    if set(args) - {"action", "account", "workspace", "since", "until", "before", "format"}:
        raise ValueError("Unknown audit filter.")
    query = {k: args.get(k) or None for k in ("action", "account", "workspace")}
    for key in ("since", "until"):
        value = args.get(key)
        if value and not re.fullmatch(r"\d{1,12}", value):
            raise ValueError("Give audit times as whole Unix seconds.")
        query[key] = int(value) if value else None
    before = args.get("before")
    if before and not CURSOR.fullmatch(before):
        raise ValueError("Unknown audit page.")
    query["before"] = before or None
    if args.get("format") not in (None, "csv"):
        raise ValueError("Export the audit log as CSV.")
    return query


def _where(source, q):
    """SQL conditions for one source. Account and workspace IDs never contain a slash."""
    sql, values = [], []
    if q["action"]:
        sql.append("action=?")
        values.append(q["action"])
    if q["since"] is not None:
        sql.append("at>=?")
        values.append(q["since"])
    if q["until"] is not None:
        sql.append("at<?")
        values.append(q["until"])
    account, workspace = q["account"], q["workspace"]
    if source == "a":
        if account:
            sql.append(f"""(actor=? OR (action IN ({",".join("?" * len(ACCOUNT_TARGETS))}) AND target=?)
                OR (action='set_team_member' AND instr(substr(target,instr(target,'/')+1)||'/',?||'/')=1)
                OR (action='grant_workspace' AND instr(target,'/user/'||?||'/')>0))""")
            values += [account, *ACCOUNT_TARGETS, account, account, account]
        if workspace:
            sql.append(f"""((action IN ({",".join("?" * len(WORKSPACE_TARGETS))}) AND target=?)
                OR (action='grant_workspace' AND substr(target,1,length(?)+1)=?||'/'))""")
            values += [*WORKSPACE_TARGETS, workspace, workspace, workspace]
    else:
        if account:
            sql.append("actor=?")
            values.append(account)
        if workspace:
            sql.append("workspace=?")
            values.append(workspace)
    if q["before"]:
        at, src, id_ = CURSOR.fullmatch(q["before"]).groups()
        at, id_ = float(at), int(id_)
        # Rows sort by (at, source, id) descending, and source "a" sorts before "r".
        if source < src:
            sql.append("at<=?")
            values.append(at)
        elif source > src:
            sql.append("at<?")
            values.append(at)
        else:
            sql.append("(at<? OR (at=? AND id<?))")
            values += [at, at, id_]
    return (" WHERE " + " AND ".join(sql)) if sql else "", values


def _connect(path):
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)
    db.row_factory = sqlite3.Row
    return db


class Names:
    """Workspace and team names, including retired ones, for readable targets."""

    def __init__(self, accounts):
        self.workspaces, self.teams = {"legacy": "Existing lab resources"}, {}
        if accounts:
            self.workspaces.update(accounts.execute("SELECT id,name FROM workspaces").fetchall())
            self.teams.update(accounts.execute("SELECT id,name FROM teams").fetchall())

    def workspace(self, key):
        return self.workspaces.get(key, key) if key else ""

    def account_event(self, row):
        action, target = row["action"], row["target"]
        parts = target.split("/")
        workspace = None
        if action == "grant_workspace" and len(parts) == 4:
            workspace, typ, subject, role = parts
            who = subject + (" (team)" if typ == "team" else "")
            target = (f"{who} removed from {self.workspace(workspace)}" if role == "removed"
                      else f"{who} as {role} in {self.workspace(workspace)}")
        elif action == "set_team_member" and len(parts) in (2, 3):
            team = self.teams.get(parts[0], parts[0])
            change = parts[2] if len(parts) == 3 else ""
            target = (f"{parts[1]} added to {team}" if change == "added" else
                      f"{parts[1]} removed from {team}" if change == "removed" else f"{parts[1]} in {team}")
        elif action in WORKSPACE_TARGETS:
            workspace, target = target, f"{self.workspace(target)} ({target})"
        elif action in ("create_team", "rename_team", "delete_team"):
            target = f"{self.teams.get(target, target)} ({target})"
        return dict(at=row["at"], source="a", id=row["id"], actor=row["actor"], action=action, label=label(action),
                    target=target, workspace=workspace, workspace_name=self.workspace(workspace) or None)

    def resource_event(self, row):
        return dict(at=row["at"], source="r", id=row["id"], actor=row["actor"], action=row["action"],
                    label=label(row["action"]), target=f"{row['kind']} {row['object_id']}",
                    workspace=row["workspace"], workspace_name=self.workspace(row["workspace"]))


def _streams(catalog_file, q, limit=None):
    """Yield merged events newest first. The caller closes the returned connections."""
    # The account directory keeps its database beside the catalog's, as in accounts.Accounts.
    path = Path(catalog_file).parent.parent / "auth/accounts.sqlite3"
    accounts = _connect(path) if path.is_file() else None
    catalog = _connect(catalog_file)
    names = Names(accounts)
    tail = "" if limit is None else f" LIMIT {int(limit)}"
    streams = []
    if accounts:
        where, values = _where("a", q)
        rows = accounts.execute("SELECT id,at,actor,action,target FROM audit" + where + " ORDER BY at DESC,id DESC" + tail, values)
        streams.append(map(names.account_event, rows))
    where, values = _where("r", q)
    rows = catalog.execute("SELECT * FROM events" + where + " ORDER BY at DESC,id DESC" + tail, values)
    streams.append(map(names.resource_event, rows))
    merged = heapq.merge(*streams, key=lambda e: (e["at"], e["source"], e["id"]), reverse=True)
    return merged, [db for db in (accounts, catalog) if db]


def cursor(event):
    return f"{event['at']!r}|{event['source']}|{event['id']}"


def page(catalog_file, q, size):
    merged, connections = _streams(catalog_file, q, size + 1)
    try:
        events = [e for _, e in zip(range(size + 1), merged)]
    finally:
        for db in connections:
            db.close()
    more = len(events) > size
    events = events[:size]
    return {"events": events, "next": cursor(events[-1]) if more else None,
            "actions": [{"id": k, "label": v} for k, v in LABELS.items()]}


def export(catalog_file, q):
    """CSV of every matching event. A cell a spreadsheet would read as a formula is quoted as text."""
    # ponytail: the whole filtered log is built in memory; stream the response if logs reach millions of rows.
    text = lambda v: "'" + v if isinstance(v, str) and v[:1] in ("=", "+", "-", "@") else v
    merged, connections = _streams(catalog_file, q)
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["time_utc", "account", "action", "action_code", "target", "workspace"])
    try:
        for e in merged:
            when = datetime.fromtimestamp(e["at"], timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
            writer.writerow([when, text(e["actor"]), e["label"], e["action"], text(e["target"]), text(e["workspace_name"] or "")])
    finally:
        for db in connections:
            db.close()
    return out.getvalue().encode()
