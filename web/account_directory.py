"""Transactional administration and effective workspace membership for DOZO.

``Directory`` is a mixin of ``accounts.Accounts`` (the research authority on the Simulation Computer) and
works on its SQLite tables: ``accounts``, ``sessions``, ``teams``, ``members``, ``workspaces``,
``user_grants``, ``team_grants`` and ``audit``. ``auth_routes`` serves ``GET /api/admin/directory`` from
``directory`` and ``POST /api/admin/directory`` from ``manage``, both for platform administrators only.
``workspace_scope`` and the stores call ``valid_owner`` and ``ownership_write`` when they publish or move a
resource. A user's workspace role is the strongest of their direct grant and their teams' grants; a
platform administrator is an editor of every active workspace plus the reserved ``legacy`` workspace that
holds resources created before workspaces existed.
"""

from contextlib import contextmanager
import re
import sqlite3

ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z", re.ASCII)
SLUG = re.compile(r"[a-z][a-z0-9_-]{0,47}\Z", re.ASCII)
ROLES = {"viewer", "editor"}
# ID is an account name, SLUG a team or workspace ID. "legacy" is reserved for pre-workspace resources.


class FieldError(ValueError):
    """A rejected value that belongs to one form field, so the browser can show it there."""

    def __init__(self, field, message):
        super().__init__(message)
        self.field = field


def username(value):
    """Return ``value`` when it is a valid account ID, else raise FieldError on the ``user`` field."""
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise FieldError("user", "Use an account ID of 1 to 64 letters, digits, dots, underscores or hyphens.")
    return value


def label(value):
    """Return the trimmed display name, or raise FieldError on ``name`` unless it has 1 to 96 printable characters."""
    if (
        not isinstance(value, str)
        or not value.strip()
        or len(value.strip()) > 96
        or not value.isprintable()
    ):
        raise FieldError("name", "Give a display name of 1 to 96 printable characters.")
    return value.strip()


def _flag(value):
    """Return a JSON boolean as 0 or 1 for SQLite; anything else (including 0 and 1) raises ValueError."""
    if type(value) is not bool:
        raise ValueError("Boolean setting expected.")
    return int(value)


class Directory:
    """Account, team and workspace administration plus effective membership, mixed into ``Accounts``.

    The host class supplies ``transaction(write=...)`` (a SQLite connection with ``Row`` rows), ``root``,
    ``_credentials``, ``_deployment_managed`` and ``_audit``. Every write runs in one transaction, so a
    rejected change leaves no partial edit.
    """

    def _workspaces(self, db, user, admin, workspace=None):
        """Return ``[{"id", "name", "role"}]`` for the workspaces ``user`` may open, sorted by name.

        ``workspace`` narrows the lookup to one destination. An administrator is an editor everywhere and
        also sees ``legacy``; anyone else gets ``editor`` when any direct or team grant says editor, else
        ``viewer``. Deleted workspaces and deleted teams grant nothing.
        """
        # Directory views request all memberships. A publication looks up only its destination.
        condition = "" if workspace is None else " AND w.id=?"
        parameters = () if workspace is None else (workspace,)
        if admin:
            legacy = (
                [{"id": "legacy", "name": "Existing lab resources", "role": "editor"}]
                if workspace in (None, "legacy")
                else []
            )
            rows = db.execute(
                "SELECT w.id,w.name,'editor' AS role FROM workspaces w WHERE w.deleted=0"
                + condition
                + " ORDER BY w.name,w.id",
                parameters,
            )
            return legacy + [dict(row) for row in rows]
        sql = (
            """
            SELECT w.id,w.name,CASE WHEN max(g.role='editor') THEN 'editor' ELSE 'viewer' END AS role
            FROM workspaces w JOIN (
                SELECT workspace,role FROM user_grants WHERE user=?
                UNION ALL SELECT g.workspace,g.role FROM team_grants g
                  JOIN members m ON m.team=g.team JOIN teams t ON t.id=g.team
                  WHERE m.user=? AND t.deleted=0
            ) g ON w.id=g.workspace WHERE w.deleted=0
        """
            + condition
            + " GROUP BY w.id,w.name ORDER BY w.name,w.id"
        )
        return [dict(w) for w in db.execute(sql, (user, user, *parameters))]

    def _role(self, db, workspace, user):
        """Return ``user``'s role in ``workspace`` (``"viewer"``/``"editor"``), or None for a disabled,
        deleted or unknown account or no access."""
        row = db.execute(
            "SELECT admin FROM accounts WHERE user=? AND enabled=1 AND deleted=0", (user,)
        ).fetchone()
        if row and workspace:
            matches = self._workspaces(db, user, bool(row["admin"]), workspace)
            if matches:
                return matches[0]["role"]
        return None

    def valid_owner(self, workspace, user):
        """Whether ``user`` currently has any role in ``workspace``, so a resource may be assigned to them."""
        with self.transaction(write=False) as db:
            return self._role(db, workspace, user) is not None

    @contextmanager
    def ownership_write(self, workspace, owner, actor, *, assignment=False):
        """Hold the authority's write transaction while a resource is published to ``owner`` in ``workspace``.

        Publishing for oneself needs editor access in ``workspace``. Publishing for someone else, or any
        ``assignment`` (an ownership transfer), needs a platform administrator ``actor`` and an ``owner`` with
        any active role there. Raises PermissionError (without errno) otherwise; callers turn that into
        403 "Workspace access changed". Access cannot change until the block exits.
        """
        # All publishers take the authority writer lock before the catalog lock. Retirement
        # takes the same lock before checking outstanding grants, including unpublished runs.
        with self.transaction() as db:
            if assignment or actor != owner:
                self._require_admin(db, actor)
                if self._role(db, workspace, owner) is None:
                    raise PermissionError("The owner needs active access to the destination workspace.")
            elif self._role(db, workspace, owner) != "editor":
                raise PermissionError("Active workspace editor access is required.")
            yield

    def _require_admin(self, db, user):
        """Raise PermissionError unless ``user`` is an enabled, undeleted platform administrator."""
        if not db.execute(
            "SELECT 1 FROM accounts WHERE user=? AND admin=1 AND enabled=1 AND deleted=0", (user,)
        ).fetchone():
            raise PermissionError("Platform administrator access required.")

    def _directory(self, db):
        """Build the administration view: accounts (with MFA and last sign-in, seconds since the epoch),
        teams with members, workspaces with their user and team roles, and the latest 100 audit entries."""
        managed = self._deployment_managed(db, "admin")
        accounts = [
            dict(
                user=r["user"],
                admin=bool(r["admin"]),
                deployment_managed=(managed and r["user"] == "admin"),
                enabled=bool(r["enabled"]),
                mfa_enabled=bool(r["has_factor"]),
                last_sign_in=r["last_sign_in"],
            )
            for r in db.execute("""SELECT a.user,a.admin,a.enabled,a.last_sign_in,f.user IS NOT NULL AS has_factor
                       FROM accounts a LEFT JOIN factors f ON f.user=a.user WHERE a.deleted=0 ORDER BY a.user""")
        ]
        teams = {
            r["id"]: dict(r, members=[])
            for r in db.execute("SELECT id,name FROM teams WHERE deleted=0 ORDER BY name,id")
        }
        spaces = {
            r["id"]: dict(r, users={}, teams={})
            for r in db.execute("SELECT id,name FROM workspaces WHERE deleted=0 ORDER BY name,id")
        }
        for row in db.execute("SELECT team,user FROM members ORDER BY user"):
            teams[row["team"]]["members"].append(row["user"])
        for typ in ("user", "team"):
            for r in db.execute(f"SELECT workspace,{typ},role FROM {typ}_grants ORDER BY {typ}"):
                spaces[r["workspace"]][typ + "s"][r[typ]] = r["role"]
        audit = [
            dict(r)
            for r in db.execute("SELECT at,actor,action,target FROM audit ORDER BY id DESC LIMIT 100")
        ]
        return dict(
            accounts=accounts, teams=list(teams.values()), workspaces=list(spaces.values()), audit=audit
        )

    def directory(self, actor):
        """Return the administration view for ``actor``; raises PermissionError unless they are an administrator."""
        with self.transaction(write=False) as db:
            self._require_admin(db, actor)
            return self._directory(db)

    def manage(self, actor, body):
        """Apply one administration ``action`` from ``body`` and return the updated directory.

        Account actions are ``create_account``, ``update_account``, ``delete_account`` and
        ``revoke_sessions``; team and workspace actions go to ``_manage_group``. The administrator check,
        the change and its audit entry commit together. Raises PermissionError for a non-administrator,
        FieldError for a bad or duplicate ID or name, and ValueError for any other rejected change.
        """
        if not isinstance(body, dict) or not isinstance(body.get("action"), str):
            raise ValueError("Specify a directory action.")
        action = body["action"]
        try:
            with self.transaction() as db:
                self._require_admin(db, actor)
                if action in {"create_account", "update_account", "delete_account", "revoke_sessions"}:
                    target = self._manage_account(db, action, body)
                else:
                    target = self._manage_group(db, action, body)
                self._audit(db, actor, action, target)
                return self._directory(db)
        except sqlite3.IntegrityError as e:
            field = "user" if action == "create_account" else "id"
            raise FieldError(field, "That ID is already used or reserved.") from e

    def _manage_account(self, db, action, body):
        """Create, update, delete or sign out one account and return its ID for the audit entry.

        Deletion is soft (``deleted=1``, disabled) and removes the account's team memberships and direct
        grants. The deployment-managed ``admin`` account must stay an enabled administrator, and the last
        enabled administrator cannot be demoted, disabled or deleted. A password, enabled or admin change
        and a deletion end the account's sessions.
        """
        user = username(body.get("user"))
        if action == "create_account":
            credentials = self._credentials(user, body.get("password"))
            db.execute(
                "INSERT INTO accounts(user,salt,hash,iterations,admin) VALUES(?,?,?,?,?)",
                (user, *credentials, _flag(body.get("admin", False))),
            )
            return user
        row = db.execute(
            "SELECT enabled,admin FROM accounts WHERE user=? AND deleted=0", (user,)
        ).fetchone()
        if not row:
            raise ValueError("Unknown account.")
        if action == "revoke_sessions":
            db.execute("DELETE FROM sessions WHERE user=?", (user,))
            return user
        enabled = _flag(body["enabled"]) if "enabled" in body else row["enabled"]
        admin = _flag(body["admin"]) if "admin" in body else row["admin"]
        if action == "delete_account":
            enabled = 0
        if self._deployment_managed(db, user) and not (enabled and admin):
            raise ValueError("The built-in deployment administrator must remain enabled with administrator privileges.")
        if (
            row["admin"]
            and row["enabled"]
            and not (enabled and admin)
            and not db.execute(
                "SELECT 1 FROM accounts WHERE admin=1 AND enabled=1 AND deleted=0 AND user!=?", (user,)
            ).fetchone()
        ):
            raise ValueError("Keep at least one enabled platform administrator.")
        db.execute(
            "UPDATE accounts SET enabled=?,admin=?,deleted=? WHERE user=?",
            (enabled, admin, action == "delete_account", user),
        )
        if action == "delete_account":
            db.execute("DELETE FROM members WHERE user=?", (user,))
            db.execute("DELETE FROM user_grants WHERE user=?", (user,))
        if "password" in body and action == "update_account":
            db.execute(
                "UPDATE accounts SET salt=?,hash=?,iterations=? WHERE user=?",
                (*self._credentials(user, body["password"]), user),
            )
        if (
            "password" in body
            or enabled != row["enabled"]
            or admin != row["admin"]
            or action == "delete_account"
        ):
            db.execute("DELETE FROM sessions WHERE user=?", (user,))
        return user

    def _manage_group(self, db, action, body):
        """Create, rename, delete or change membership of a team or workspace; return the audit target.

        ``grant_workspace`` replaces one user's or team's role in a workspace, and ``role: null`` withdraws
        it. Deleting a workspace is refused while it owns integrations, Hugging Face imports or catalog
        resources, so research evidence keeps an active owner; on deletion its grants go and sessions that
        had it selected fall back to no workspace. Deleting a team drops its members and grants.
        """
        actions = {
            "create_team",
            "create_workspace",
            "rename_team",
            "rename_workspace",
            "delete_team",
            "delete_workspace",
            "set_team_member",
            "grant_workspace",
        }
        if action not in actions:
            raise ValueError("Unknown directory action.")
        id_ = body.get("id")
        if not isinstance(id_, str) or not SLUG.fullmatch(id_) or id_ == "legacy":
            raise FieldError(
                "id",
                "Use a unique lowercase ID starting with a letter, up to 48 characters. The legacy ID is reserved."
            )
        table = "teams" if action.endswith("_team") or action == "set_team_member" else "workspaces"
        if action.startswith("create_"):
            db.execute(f"INSERT INTO {table}(id,name) VALUES(?,?)", (id_, label(body.get("name"))))
            return id_
        if not db.execute(f"SELECT 1 FROM {table} WHERE id=? AND deleted=0", (id_,)).fetchone():
            raise ValueError("Unknown team or workspace.")
        if action.startswith("rename_"):
            db.execute(f"UPDATE {table} SET name=? WHERE id=?", (label(body.get("name")), id_))
        elif action.startswith("delete_"):
            if table == "workspaces":
                from dozo.hub.imports import has_imports
                from dozo.integrations.catalog import has_entries
                from resource_catalog import ResourceCatalog

                if has_entries(self.root, id_) or has_imports(self.root, id_):
                    raise ValueError(
                        "This workspace owns integrations. Remove its adapter versions, wheel sets and Hugging Face imports before retiring it."
                    )
                if ResourceCatalog(self.root).has_resources(id_):
                    raise ValueError(
                        "This workspace still owns resources. Move or remove its files before retiring it. "
                        "Workspaces with saved experiments, studies, RSI lines or other research evidence must remain active."
                    )
            db.execute(f"UPDATE {table} SET deleted=1 WHERE id=?", (id_,))
            if table == "teams":
                db.execute("DELETE FROM members WHERE team=?", (id_,))
                db.execute("DELETE FROM team_grants WHERE team=?", (id_,))
            else:
                db.execute("DELETE FROM user_grants WHERE workspace=?", (id_,))
                db.execute("DELETE FROM team_grants WHERE workspace=?", (id_,))
                db.execute("UPDATE sessions SET workspace=NULL WHERE workspace=?", (id_,))
        elif action == "set_team_member":
            user = username(body.get("user"))
            if not db.execute("SELECT 1 FROM accounts WHERE user=? AND deleted=0", (user,)).fetchone():
                raise ValueError("Unknown account.")
            added = _flag(body.get("member"))
            if added:
                db.execute("INSERT OR IGNORE INTO members(team,user) VALUES(?,?)", (id_, user))
            else:
                db.execute("DELETE FROM members WHERE team=? AND user=?", (id_, user))
            return f"{id_}/{user}/{'added' if added else 'removed'}"
        else:
            typ, subject, role = body.get("subject_type"), body.get("subject"), body.get("role")
            if (
                typ not in ("team", "user")
                or not isinstance(subject, str)
                or "role" not in body
                or role not in ("viewer", "editor", None)
            ):
                raise ValueError(
                    "Specify a user or team and a viewer or editor role, or null to withdraw access."
                )
            subject_table, key = ("accounts", "user") if typ == "user" else ("teams", "id")
            if not db.execute(
                f"SELECT 1 FROM {subject_table} WHERE {key}=? AND deleted=0", (subject,)
            ).fetchone():
                raise ValueError("Unknown workspace member.")
            db.execute(f"DELETE FROM {typ}_grants WHERE workspace=? AND {typ}=?", (id_, subject))
            if role:
                db.execute(
                    f"INSERT INTO {typ}_grants(workspace,{typ},role) VALUES(?,?,?)", (id_, subject, role)
                )
            return f"{id_}/{typ}/{subject}/{role or 'removed'}"
        return id_
