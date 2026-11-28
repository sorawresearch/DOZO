import { Dialog } from "../ui";
import type { EffectiveAccess } from "../auth";

export function EffectivePermissions({
  access,
  workspace,
  close,
}: {
  access: EffectiveAccess;
  workspace?: string;
  close: () => void;
}) {
  const role = access.platform_admin
    ? "Platform administrator"
    : access.workspace_edit
      ? "Workspace editor"
      : access.workspace_view
        ? "Workspace viewer"
        : "No workspace grant";
  const rows = [
    [
      "Scenes, runs, datasets and checkpoints",
      access.workspace_edit ? "View and edit" : access.workspace_view ? "View" : "No access",
    ],
    [
      "Accounts, teams, shared assets and hardware inventory",
      access.platform_admin ? "Manage" : "Administrator required",
    ],
    ["Camera and arm feedback", access.workcell_view ? "View" : "Workcell access required"],
    [
      "Workcell calibration",
      access.platform_admin
        ? "Capture, review and accept"
        : access.workcell_edit
          ? "Capture and edit"
          : access.workcell_view
            ? "View"
            : "Workcell access required",
    ],
    [
      "Supervised Arm A wrist test",
      access.platform_admin ? "Request and withdraw · on-site release" : "Administrator required",
    ],
  ];
  return (
    <Dialog
      open
      title="My permissions"
      subtitle={workspace ? role + " · " + workspace : role}
      onClose={close}
    >
      <table className="data-table" aria-label="Effective permissions for this session">
        <thead>
          <tr>
            <th scope="col">Area</th>
            <th scope="col">Your access</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([area, permission]) => (
            <tr key={area}>
              <td>{area}</td>
              <td>{permission}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}
