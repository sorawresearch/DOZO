// The Resources tab of Account & access: one paged inventory of scenes, runs, scene recordings, datasets,
// training runs, VLA jobs and uploaded files, from GET /api/access/resources, with archive, restore, assign, rename,
// permanent deletion of files and file upload (POST /api/access/resources and /api/access/files, served by
// web/workspace_scope.py). Members see their active workspace; administrators see and filter every workspace.
import { navigateInApp } from "../appNavigation";
import { useCallback, useEffect, useState } from "react";
import { selectWorkspace, useAuth } from "../auth";
import { Banner, EmptyState } from "../ui";
import { LoadingTableRow } from "../ui/LoadingState";
import { Select } from "../ui/Select";
import { ActionDialog, Field } from "./ActionDialog";
import { errorText, postJson, readJson, sizeLabel, type Directory, type ManagedResource } from "./api";

/** The Resource type filter: the server's `kind` value and its label. "" lists every kind. */
const kinds = [
  ["", "All resources"],
  ["scene", "Scenes"],
  ["run", "Simulation runs"],
  ["scene-run", "Scene recordings"],
  ["dataset", "Datasets"],
  ["training", "Training runs"],
  ["vla", "VLA jobs"],
  ["file", "Files"],
];
/** The row's in-app address, or null when it has none or it points outside this origin or to another scheme. */
function resourceLink(row: ManagedResource) {
  if (!row.url) return null;
  const link = new URL(row.url, location.origin);
  if (link.origin !== location.origin || !["http:", "https:"].includes(link.protocol)) return null;
  return link.pathname + link.search + link.hash;
}

/** A resource's state in words. A scene in its library's trash is not active, though its grant is. */
const stateLabels: Record<string, string> = { active: "Active", archived: "Archived", trashed: "In trash" };

/**
 * The resource inventory of the caller's scope: the active workspace for a member, every workspace for an
 * administrator (with workspace and owner filters).
 *
 * `directory` is the administrator's account directory, used for the owner filter and for the owners a resource
 * can be assigned to; it is null for a member or while the directory is stale, which leaves those lists empty.
 *
 * The list re-reads 150 ms after the last filter keystroke and after every change. Each row's buttons come from the
 * server's `actions` for that row; Upload file appears for an editor or administrator. A member without a
 * workspace sees an empty state instead. A lost authorization clears the list and closes any open dialog.
 */
export function ResourcesPanel({ directory }: { directory: Directory | null }) {
  const { user, workspace, workspaces, admin } = useAuth();
  const [kind, setKind] = useState(""),
    [scope, setScope] = useState(""),
    [owner, setOwner] = useState(""),
    [q, setQ] = useState("");
  // The offsets of the pages visited, so Previous returns to the exact page before (pages follow the server's
  // `next_offset`). Any filter change starts again at 0.
  const [offsetHistory, setOffsetHistory] = useState([0]);
  const offset = offsetHistory[offsetHistory.length - 1];
  const setOffset = (value: number) => setOffsetHistory((history) => (value === 0 ? [0] : [...history, value]));
  type Page = { resources: ManagedResource[]; truncated: boolean; next_offset: number | null; total: number };
  // The last page with the address it answered, so a page for an older filter is never shown under a newer one.
  const [result, setResult] = useState<{url: string; page: Page} | null>(null);
  const [revision, refetch] = useState(0),
    [error, fail] = useState("");
  const [action, setAction] = useState<"archive" | "restore" | "assign" | "upload" | "rename" | "purge" | null>(
      null,
    ),
    [selected, select] = useState<ManagedResource | null>(null);
  const [targetWorkspace, setTarget] = useState(""),
    [targetOwner, setTargetOwner] = useState("");
  const [file, pickFile] = useState<File | null>(null);
  const role = workspaces.find((w) => w.id === workspace)?.role;
  const mayWrite = admin || role === "editor";
  // Assigning a record that already belongs to a workspace only changes its owner; a file or a historical record
  // may move to any workspace.
  const chooseWorkspaces =
    action === "assign" && selected?.kind !== "file" && selected?.workspace && selected.workspace !== "legacy"
      ? workspaces.filter((w) => w.id === selected.workspace)
      : workspaces;
  const closed = useCallback(() => {
    setAction(null);
    select(null);
    pickFile(null);
  }, []);
  const listQuery = new URLSearchParams();
  for (const [key, value] of Object.entries({ kind, workspace: scope, owner, q: q.trim() }))
    if (value) listQuery.set(key, value);
  const query = listQuery.toString();
  const url = "/api/access/resources?offset=" + offset + (query ? "&" + query : "");
  const data = result?.url === url ? result.page : null;
  useEffect(() => {
    const controller = new AbortController();
    fail("");
    const timer = setTimeout(() => {
      void readJson<Page>(url, {
        signal: controller.signal,
      })
        .then((list) => {
          if (!controller.signal.aborted) setResult({url, page:list});
        })
        .catch((e) => {
          if (controller.signal.aborted) return;
          if ([401, 403, 404, 410].includes(e?.httpStatus)) {
            setResult(null);
            closed();
          }
          fail(errorText(e));
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, revision, closed]);
  const targetRecord = directory?.workspaces.find((w) => w.id === targetWorkspace);
  // An owner must be an active account that can reach the target workspace: an administrator, a direct grantee or
  // a member of a granted team.
  const enabledOwners =
    directory?.accounts.filter(
      (a) =>
        a.enabled &&
        (a.admin ||
          !!targetRecord?.users[a.user] ||
          directory.teams.some((team) => targetRecord?.teams[team.id] && team.members.includes(a.user))),
    ) ?? [];
  const effectiveOwner = enabledOwners.some((a) => a.user === targetOwner)
    ? targetOwner
    : enabledOwners[0]?.user || "";
  // Open the dialog for `op` on `row` (none for an upload). An upload targets the filter's workspace, the active one or
  // the first. Any other action targets the row's own workspace, the filter's, the active one or the first offered,
  // skipping the historical one. The owner defaults to the row's owner, then the caller.
  const begin = (op: NonNullable<typeof action>, row: ManagedResource | null = null) => {
    setAction(op);
    select(row);
    pickFile(null);
    if (op === "upload") setTarget(scope || workspace || workspaces[0]?.id || "");
    else
      setTarget(
        (row?.workspace && row.workspace !== "legacy" ? row.workspace : "") ||
          (scope && scope !== "legacy" ? scope : "") ||
          (workspace && workspace !== "legacy" ? workspace : "") ||
          chooseWorkspaces[0]?.id ||
          "",
      );
    setTargetOwner(row?.owner || user || "");
  };
  // An administrator opening a record of another workspace switches to that workspace first, so the record's page
  // reads it in scope. A declined switch, such as one the operator cancels to keep an unsaved draft, stays here.
  async function openRecord(row: ManagedResource, url: string) {
    fail("");
    try {
      const target = row.workspace || "legacy";
      if (admin && target !== workspace && !(await selectWorkspace(target))) return;
      navigateInApp(url);
    } catch (e) {
      fail(errorText(e));
    }
  }
  // Submit the open dialog. An upload streams the file as the request body with its name in the query; only an
  // administrator may name another workspace or owner. Every other action posts to /api/access/resources.
  async function save(form: FormData) {
    if (action === "upload") {
      if (!file) throw Error("Choose a file to upload.");
      const params = new URLSearchParams({ name: file.name });
      if (admin && targetWorkspace) params.set("workspace", targetWorkspace);
      if (admin && effectiveOwner) params.set("owner", effectiveOwner);
      await readJson("/api/access/files?" + params, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Workcell-Action": "access" },
        body: file,
      });
    } else if (action && selected) {
      if (action === "assign" && (!targetWorkspace || !effectiveOwner))
        throw Error("Choose an owner and a workspace.");
      await postJson("/api/access/resources", {
        action,
        kind: selected.kind,
        id: selected.id,
        ...(action === "assign"
          ? { workspace: targetWorkspace, owner: effectiveOwner }
          : action === "rename"
            ? { name: form.get("name") }
            : {}),
      });
    }
    refetch((n) => n + 1);
  }
  if (!admin && !workspace)
    return (
      <EmptyState icon="folder" title="No workspace assigned">
        Your administrator can grant access directly or through a team.
      </EmptyState>
    );
  return (
    <>
      <div className="access-tools">
        <input
          className="input"
          aria-label="Find resources"
          placeholder="Find a resource…"
          value={q}
          onChange={(e) => {
            setOffset(0);
            setQ(e.target.value);
          }}
        />
        <Select
          aria-label="Resource type"
          value={kind}
          onValueChange={(v) => {
            setOffset(0);
            setKind(v);
          }}
        >
          {kinds.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </Select>
        {admin && (
          <>
            <Select
              aria-label="Filter by workspace"
              value={scope}
              onValueChange={(v) => {
                setOffset(0);
                setScope(v);
              }}
            >
              <option value="">All workspaces</option>
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </Select>
            <Select
              aria-label="Filter by owner"
              value={owner}
              onValueChange={(v) => {
                setOffset(0);
                setOwner(v);
              }}
            >
              <option value="">All owners</option>
              {directory?.accounts.map((a) => (
                <option key={a.user} value={a.user}>
                  {a.user}
                </option>
              ))}
            </Select>
          </>
        )}
        <button className="btn" onClick={() => refetch((n) => n + 1)}>
          Refresh
        </button>
        {mayWrite && (
          <button className="btn primary" onClick={() => begin("upload")}>
            Upload file
          </button>
        )}
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      {/* The table and its header stay while a page or a filter is read. */}
      {(data ? data.resources.length > 0 : !error) ? (
          <div className="table-scroll">
            <table className="data-table" aria-label="Resources">
              <thead>
                <tr>
                  <th>Resource</th>
                  <th>Type</th>
                  <th>Workspace</th>
                  <th>Owner</th>
                  <th>Status</th>
                  <th>Size</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {!data && <LoadingTableRow columns={7} label="Loading resources…" />}
                {data?.resources.map((row) => {
                  const url = resourceLink(row),
                    archived = row.state === "archived";
                  return (
                    <tr key={row.kind + ":" + row.id}>
                      <td className="access-name">
                        {url && !archived ? (
                          <a
                            href={url}
                            download={row.kind === "file" ? row.name : undefined}
                            onClick={(e) => {
                              if (row.kind !== "file" && admin && (row.workspace || "legacy") !== workspace) {
                                e.preventDefault();
                                void openRecord(row, url);
                              }
                            }}
                          >
                            {row.name}
                          </a>
                        ) : (
                          <b>{row.name}</b>
                        )}
                        <small className="mono">{row.id}</small>
                      </td>
                      <td>{row.kind}</td>
                      <td>
                        {workspaces.find((w) => w.id === row.workspace)?.name || row.workspace || "Historical"}
                      </td>
                      <td>{row.owner || "Unassigned"}</td>
                      <td>{stateLabels[row.state] ?? row.state}</td>
                      <td className="mono">{sizeLabel(row.bytes)}</td>
                      <td>
                        <div className="access-row-actions">
                          {row.actions.includes("assign") && (
                            <button className="btn sm" onClick={() => begin("assign", row)}>
                              Assign
                            </button>
                          )}
                          {row.actions.includes("purge") && (
                            <button className="btn sm danger-outline" onClick={() => begin("purge", row)}>
                              Permanently delete
                            </button>
                          )}
                          {row.actions.includes("rename") && (
                            <button className="btn sm" onClick={() => begin("rename", row)}>
                              Rename
                            </button>
                          )}
                          {row.actions.includes(archived ? "restore" : "archive") && (
                            <button
                              className="btn sm"
                              onClick={() => begin(archived ? "restore" : "archive", row)}
                            >
                              {archived ? "Restore" : "Archive"}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          data && <EmptyState icon="folder" title="No matching resources" />
        )}
      {data && (offset > 0 || data.truncated) && (
        <div className="access-actions">
          <small>
            {offset + 1}–{offset + data.resources.length} of {data.total}
          </small>
          <button
            className="btn sm"
            disabled={!offset}
            onClick={() => setOffsetHistory((history) => (history.length > 1 ? history.slice(0, -1) : [0]))}
          >
            Previous
          </button>
          <button
            className="btn sm"
            disabled={data.next_offset == null}
            onClick={() => setOffset(data.next_offset ?? offset)}
          >
            Next
          </button>
        </div>
      )}
      {action && (
        <ActionDialog
          danger={action === "purge"}
          title={
            action === "purge"
              ? "Permanently delete file?"
              : action === "upload"
                ? "Upload a file"
                : action === "assign"
                  ? "Assign resource"
                  : action === "rename"
                    ? "Rename resource"
                    : action === "archive"
                      ? "Archive resource?"
                      : "Restore resource?"
          }
          label={
            action === "purge"
              ? "Delete permanently"
              : action === "upload"
                ? "Upload file"
                : action === "assign"
                  ? "Save assignment"
                  : action === "rename"
                    ? "Save name"
                    : action === "archive"
                      ? "Archive resource"
                      : "Restore resource"
          }
          icon="folder"
          close={closed}
          submit={save}
        >
          {selected && (
            <p>
              <b>{selected.name}</b>
            </p>
          )}
          {action === "rename" && (
            <Field label="New name">
              <input className="input" name="name" defaultValue={selected?.name} required />
            </Field>
          )}
          {action === "upload" && (
            <Field label="File">
              <input
                className="input"
                type="file"
                required
                onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
              />
            </Field>
          )}
          {(action === "assign" || (action === "upload" && admin)) && (
            <>
              <Field label="Workspace">
                <Select value={targetWorkspace} onValueChange={setTarget} aria-label="Target workspace" disabled={chooseWorkspaces.length === 1}>
                  {chooseWorkspaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Owner">
                <Select value={effectiveOwner} onValueChange={setTargetOwner} aria-label="Resource owner">
                  {enabledOwners.map((a) => (
                    <option key={a.user} value={a.user}>
                      {a.user}
                    </option>
                  ))}
                </Select>
              </Field>
            </>
          )}
          {action === "purge" && (
            <p>This permanently deletes the uploaded file and its contents. It cannot be restored.</p>
          )}
          {action === "archive" && <p>The resource will remain available for administrators to restore.</p>}
        </ActionDialog>
      )}
    </>
  );
}
