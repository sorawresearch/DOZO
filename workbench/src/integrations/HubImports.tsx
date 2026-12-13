import { useDeferredValue, useState } from "react";
import { ActionDialog, Field } from "../access/ActionDialog";
import { errorText, sizeLabel } from "../access/api";
import { usePoll } from "../data";
import { handbookHref } from "../handbookLinks";
import { routeHref } from "../routes";
import { site } from "../site";
import { Banner, Dialog, EmptyState, PanelPending, StatusBadge } from "../ui";
import { Select } from "../ui/Select";
import {
  adaptersPath,
  importsPath,
  change,
  type Imports,
  type ImportDetail,
  type ImportRow,
} from "./api";

const transferring = (state: string) =>
  ["downloading", "queued"].includes(state);

function InspectImport({
  selected,
  editable,
  registryDelayed,
  close,
  refresh,
  registered,
}: {
  selected: ImportRow;
  editable: boolean;
  registryDelayed: boolean;
  close: () => void;
  refresh: () => void;
  registered: () => void;
}) {
  const id = selected.id;
  const path = importsPath + "/" + encodeURIComponent(id);
  const [revision, reload] = useState(0);
  const [filter, setFilter] = useState(""),
    [filePage, setFilePage] = useState(0);
  const pageSize = site.ui.history_page_size;
  const query = new URLSearchParams({
    limit: String(pageSize),
    offset: String(filePage * pageSize),
    q: useDeferredValue(filter),
  });
  const { data, error, delayed } = usePoll<ImportDetail>(
    path + "?" + query.toString(),
    site.ui.launch_poll_ms,
    revision,
    transferring(selected.state),
  );
  const row = data?.import ?? selected;
  const files = data?.files ?? [];
  const lastPage = Math.max(
    0,
    Math.ceil((data?.matched_files ?? 0) / pageSize) - 1,
  );
  const [chosen, choose] = useState(""),
    [problem, setProblem] = useState(""),
    [busy, setBusy] = useState(false);
  const [removing, remove] = useState(false);
  const writable = editable && !registryDelayed && !!data && !error && !delayed;
  async function run(action: "delete" | "cancel" | "register") {
    if (!writable) return;
    setProblem("");
    setBusy(true);
    try {
      if (action === "register") {
        await change(adaptersPath, { import_id: id, path: chosen });
        registered();
        return;
      }
      await change(path + "/" + action, {});
      refresh();
      if (action === "delete") close();
      else reload((r) => r + 1);
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (error && !data) return <Dialog open title="Import unavailable" onClose={close}><Banner tone="warn">{error}</Banner></Dialog>;
  return (
    <Dialog
      open
      wide
      title="Import details"
      subtitle={row?.repository}
      onClose={close}
    >
      <div className="int-stack">
        {(error || delayed || problem) && (
          <Banner tone="danger">{problem || (data ? "Showing the last verified import details." : error)}</Banner>
        )}
        {row && (
          <>
            <div className="int-toolbar">
              <StatusBadge status={row.state} />
              <span>
                {row.kind} · {sizeLabel(row.downloaded_bytes)} /{" "}
                {sizeLabel(row.total_bytes)}
              </span>
            </div>
            <dl className="int-meta">
              <dt>Revision</dt>
              <dd>{row.revision}</dd>
              <dt>Pinned commit</dt>
              <dd>{row.commit || "Resolving…"}</dd>
              {row.local_path && (
                <>
                  <dt>Research storage</dt>
                  <dd>{row.local_path}</dd>
                </>
              )}
            </dl>
            {row.error && <Banner tone="warn">{row.error}</Banner>}
            {row.state === "ready" && (
              <section>
                <h3>Verified files ({row.file_count})</h3>
                <Field label="Find a file">
                  <input
                    className="input"
                    value={filter}
                    placeholder="File name or path"
                    onChange={(e) => {
                      setFilter(e.target.value);
                      setFilePage(0);
                    }}
                  />
                </Field>
                <div className="int-files">
                  {files.map((f) => (
                    <div key={f.path}>
                      <a
                        href={path + "/file?path=" + encodeURIComponent(f.path)}
                        download
                      >
                        {f.path}
                      </a>
                      <small>{sizeLabel(f.size)}</small>
                      <details>
                        <summary>SHA-256</summary>
                        <code>{f.sha256}</code>
                      </details>
                    </div>
                  ))}
                </div>
                {data && !files.length && <p>No matching files.</p>}
                {lastPage > 0 && (
                  <div className="int-toolbar">
                    <button
                      className="btn"
                      disabled={!filePage}
                      onClick={() => setFilePage(filePage - 1)}
                    >
                      Previous
                    </button>
                    <span>
                      Page {filePage + 1} of {lastPage + 1}
                    </span>
                    <button
                      className="btn"
                      disabled={filePage === lastPage}
                      onClick={() => setFilePage(filePage + 1)}
                    >
                      Next
                    </button>
                  </div>
                )}
              </section>
            )}
            {editable && row.kind === "model" && row.state === "ready" && (
              <div className="int-stack">
                <Field label="DOZO adapter manifest in this import">
                  <input
                    className="input"
                    placeholder="adapter.json"
                    value={chosen}
                    onChange={(e) => choose(e.target.value)}
                  />
                </Field>
                <div>
                  <button
                    className="btn"
                    disabled={!chosen.endsWith(".json") || busy || !writable}
                    onClick={() => run("register")}
                  >
                    Register from import
                  </button>
                </div>
              </div>
            )}
            {row.kind === "dataset" && row.state === "ready" && (
              <div className="int-next" role="note">
                <span>Next: to fine-tune a foundation model on this dataset, choose the model under Foundation models and use Register a dataset.</span>
                <a className="btn primary sm" href={routeHref("foundation")}>Open Foundation models</a>
              </div>
            )}
            {editable && (
              <div>
                {transferring(row.state) ? (
                  <button
                    className="btn"
                    disabled={busy || !writable}
                    onClick={() => run("cancel")}
                  >
                    Cancel transfer
                  </button>
                ) : removing ? (
                  <>
                    <span>Delete the local files and this import record? </span>
                    <button
                      className="btn danger"
                      disabled={busy || !writable}
                      onClick={() => run("delete")}
                    >
                      Confirm deletion
                    </button>
                  </>
                ) : (
                  <button
                    className="btn"
                    disabled={busy || !writable}
                    onClick={() => remove(true)}
                  >
                    Delete import
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

export function HubImports({ registered }: { registered: () => void }) {
  // A link that asks for a dataset import (?import=dataset) opens the import form with Dataset chosen.
  const requested = new URLSearchParams(location.search).get("import") === "dataset";
  const [revision, reload] = useState(0),
    [adding, add] = useState(requested),
    [picked, pick] = useState<ImportRow | null>(null);
  const [kind, setKind] = useState(requested ? "dataset" : "model");
  const { data, error, delayed } = usePoll<Imports>(
    importsPath,
    site.ui.launch_poll_ms,
    revision,
  );
  const current = data?.imports.find(row => row.id === picked?.id);
  const mayEdit = !!data?.can_edit && !delayed && !error;
  const refresh = () => reload((r) => r + 1);
  return (
    <div className="int-stack">
      <div className="int-toolbar">
        <h2>Hugging Face imports</h2>
        {data?.can_edit && (
          <button className="btn primary" disabled={!mayEdit} onClick={() => add(true)}>
            Import from Hugging Face
          </button>
        )}
      </div>
      {(error || delayed) && data && <Banner tone="warn">Showing the last verified imports.</Banner>}
      {data && !data.imports.length && (
        <EmptyState icon="data" title="No imports yet">
          Choose a public model or dataset to download to this workspace on the
          Simulation Computer.
        </EmptyState>
      )}
      <div className="int-list">
        {!data && <PanelPending label="Loading imports…" error={error} retry={() => reload((n) => n + 1)} />}
        {data?.imports.map((item) => (
          <button className="int-row" key={item.id} onClick={() => pick(item)}>
            <span>
              <strong>{item.repository}</strong>
              <small>
                {item.revision} ·{" "}
                {item.commit?.slice(0, 12) || "Pending commit"}
              </small>
            </span>
            <span>{item.kind}</span>
            <small>
              {sizeLabel(item.downloaded_bytes)} / {sizeLabel(item.total_bytes)}
            </small>
            <StatusBadge status={item.state} />
          </button>
        ))}
      </div>
      {adding && data?.can_edit && (
        <ActionDialog readOnly={!mayEdit}
          title="Import from Hugging Face"
          label="Start import"
          icon="data"
          close={() => add(false)}
          submit={async (f) => {
            const files = String(f.get("files"))
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            const row = await change<{ import: ImportRow }>(importsPath, {
              kind,
              repository: String(f.get("repository")).trim(),
              revision: String(f.get("revision")).trim() || "main",
              files,
            });
            refresh();
            pick(row.import);
          }}
        >
          <Field label="Repository type">
            <Select
              value={kind}
              onValueChange={setKind}
              aria-label="Repository type"
            >
              <option value="model">Model</option>
              <option value="dataset">Dataset</option>
            </Select>
          </Field>
          {kind === "dataset" && <p>Check the <a href={handbookHref("foundation", "en", "register-a-dataset-and-tune-a-run")}
            target="_blank" rel="noreferrer">dataset format for your model</a> before downloading. Register the import under Foundation models.</p>}
          <Field label="Repository ID">
            <input
              className="input"
              name="repository"
              required
              placeholder="organization/repository"
              autoComplete="off"
              aria-describedby="hub-repository-hint"
            />
          </Field>
          {/* Exact IDs only: the Hugging Face provider resolves one revision and has no search endpoint. */}
          <p className="label" id="hub-repository-hint">
            Copy the exact ID from the repository's Hugging Face page, for example openvla/openvla-7b.
          </p>
          <Field label="Branch, tag or commit">
            <input className="input" name="revision" defaultValue="main" />
          </Field>
          <Field label="File paths (optional)">
            <textarea
              className="input"
              name="files"
              rows={4}
              placeholder="One exact repository path per line"
            />
          </Field>
          <p>
            Leave file paths empty to import all supported data files. Downloads
            continue after you close this page.
          </p>
        </ActionDialog>
      )}
      {current && (
        <InspectImport
          selected={current}
          editable={!!data?.can_edit}
          registryDelayed={!!error || delayed}
          close={() => pick(null)}
          refresh={refresh}
          registered={registered}
        />
      )}
    </div>
  );
}
