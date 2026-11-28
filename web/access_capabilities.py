"""Effective role of an authenticated DOZO principal in the selected workspace."""


def effective_access(actor):
    workspace = actor.get("workspace")
    role = next((entry["role"] for entry in actor.get("workspaces", ()) if entry["id"] == workspace), None)
    admin = actor.get("admin") is True
    can_view = bool(workspace and (admin or role in ("viewer", "editor")))
    can_edit = bool(workspace and (admin or role == "editor"))
    return {
        "platform_admin": admin,
        "workspace_view": can_view,
        "workspace_edit": can_edit,
        "workcell_view": admin or (workspace == "workcell" and can_view),
        "workcell_edit": admin or (workspace == "workcell" and can_edit),
    }
