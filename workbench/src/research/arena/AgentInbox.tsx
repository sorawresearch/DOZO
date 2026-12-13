// Human review of external evidence. Credentials never enter browser storage or public configuration.
// The "External agent submissions" disclosure on the Model arena import page. External evaluators post
// results with a workspace submission credential; each arrives here as a receipt that a workspace editor
// accepts or rejects with a note before it can appear in the overview matrix. Editors also issue and
// revoke those credentials. Reads (only while the disclosure is open): GET /api/arena/imports/submissions,
// paged with ?before=<cursor>, and for editors GET /api/arena/imports/credentials. Writes: POST
// /api/arena/imports/credentials/issue, credentials/revoke and submissions/review. The server scopes all
// of them to the active workspace and requires editor access for credentials and reviews.
import { useEffect, useState } from "react";
import { temporaryReadFailure } from "../../catalogReads";
import { Banner, Time } from "../../ui";
import { arenaGet, arenaWrite } from "./arenaApi";
import { arenaHref } from "./arenaModel";
import { plural } from "../../ui/plural";

/**
 * A submission credential as listed to an editor (their own; an administrator sees every credential of the
 * workspace). `expires` is Unix seconds and `revoked` is 1 once revoked, else 0. The secret is never listed.
 */
type Credential = { id: string; name: string; owner: string; expires: number; revoked: number };
/**
 * One external submission as stored by the server: who sent it with which credential (`created_at` in
 * Unix seconds), its review `state` (for example "pending_review"), the reviewer's note, the imported board
 * it landed on, the submitted artifact's identity and the measurement it claims.
 */
type Receipt = {
  id: string; credential_id: string; state: string; created_by: string; created_at: number; reviewer: string | null; note: string | null; board_id: string | null;
  submission: { kind: string; model_id: string; checkpoint_revision: string; artifact_sha256: string; evaluator_revision?: string; protocol_id?: string; protocol_sha256?: string };
  measurement: { model: string; value: number; unit: string; protocol: string; locator?: string; source_url?: string; successes?: number; episodes?: number };
};

/** One page of receipts; `next_cursor` is passed back as ?before= to read older ones, null on the last page. */
type Page = { submissions: Receipt[]; next_cursor: string | null };

/**
 * The submissions inbox and credential manager.
 *
 * @param canEdit Whether the member may edit this workspace: shows the review controls and the
 *   credential section, and reads the credential list. Losing it clears credentials and any shown secret.
 * @param refresh Re-reads the arena after a review so an accepted result reaches the matrix.
 *
 * A newly issued credential secret lives only in component state: it is shown once and cleared when either
 * disclosure closes, after a revoke, when edit access is lost, or when a read fails for a reason other than
 * a temporary outage.
 */
export default function AgentInbox({ canEdit, refresh }: { canEdit: boolean; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [tokens, setTokens] = useState<Credential[]>([]);
  // null until the first page arrives, and again after a non-temporary read failure.
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [secret, setSecret] = useState("");
  const [name, setName] = useState("");
  // Review notes per receipt ID; a decision needs a non-empty note.
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // Bumped after every write and by Refresh inbox to read the first page again.
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!canEdit) { setTokens([]); setSecret(""); }
    if (!open) return;
    // Abort on close, access change or a newer version, and ignore a late answer to an aborted read.
    const controller = new AbortController();
    Promise.all([
      arenaGet<Page>("submissions", controller.signal),
      canEdit ? arenaGet<{ credentials: Credential[] }>("credentials", controller.signal) : Promise.resolve({ credentials: [] }),
    ]).then(([r, t]) => { if (!controller.signal.aborted) { setError(""); setReceipts(r.submissions); setNext(r.next_cursor); setTokens(t.credentials); } })
      .catch(e => {
        if (controller.signal.aborted) return;
        // A temporary outage keeps the last list on screen; anything else (access loss, a removed
        // workspace) clears every protected value.
        if (!temporaryReadFailure(e)) { setReceipts(null); setTokens([]); setNext(null); setSecret(""); setNotes({}); }
        setError(String(e.message));
      });
    return () => controller.abort();
  }, [canEdit, open, version]);
  /** Run one write, then re-read the first page; a failure is shown in the card's banner. */
  async function mutate(operation: () => Promise<void>) {
    setError(""); setBusy(true);
    try { await operation(); setVersion(n => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : "Request failed."); }
    finally { setBusy(false); }
  }
  /** Issue a credential under the typed name; the response carries the secret, shown once. */
  const issue = () => mutate(async () => {
    const response = await arenaWrite<{ token: string }>("/api/arena/imports/credentials/issue", { name: name.trim() });
    setSecret(response.token); setName("");
  });
  return <details className="card ai-card" onToggle={e => { setOpen(e.currentTarget.open); if (!e.currentTarget.open) setSecret(""); }}>
    <summary>External agent submissions</summary>
    {open && <>
      <p className="label">External evaluators upload evidence. A workspace editor checks each submission before it appears in the matrix.</p>
      {error && <Banner tone="danger">{error}</Banner>}
      <button type="button" className="btn sm" onClick={() => setVersion(n => n + 1)}>Refresh inbox</button>
      <ul className="ai-recent">{receipts?.map(r => <li key={r.id}><details>
        <summary>{r.measurement.model} · {r.measurement.value} {r.measurement.unit} · {r.state.replaceAll("_", " ")}</summary>
        <p>{r.submission.kind === "published_claim" ? "Publisher claim" : "External evaluation"} · {r.submission.checkpoint_revision}</p>
        <p>{r.measurement.protocol} {r.measurement.locator}</p>
        {r.measurement.episodes != null && <p>{r.measurement.successes} successes / {plural(r.measurement.episodes, "trial")}</p>}
        <p>{r.created_by} · <Time at={r.created_at} /> · credential {r.credential_id.slice(0, 8)}</p>
        {r.submission.protocol_id && <p className="label">{r.submission.protocol_id} · protocol {r.submission.protocol_sha256}<br />Evaluator {r.submission.evaluator_revision}</p>}
        <p className="label">SHA-256 <code style={{ overflowWrap: "anywhere" }}>{r.submission.artifact_sha256}</code></p>
        <div className="ai-line"><a href={"/api/arena/imports/submissions/" + r.id + "/evidence"} download>Download evidence</a>
          {r.measurement.source_url && <a href={r.measurement.source_url} target="_blank" rel="noreferrer">Publisher ↗</a>}
          {r.board_id && <a href={arenaHref("imports", {board: r.board_id})}>Open leaderboard</a>}</div>
        {r.note && <p>Reviewed by {r.reviewer} · {r.note}</p>}
        {/* Editors decide pending receipts. Accept and Reject stay disabled until the note has text, because the server records the note with the decision. */}
        {canEdit && r.state === "pending_review" && <><label className="ai-field">Review note<input className="input" value={notes[r.id] ?? ""} maxLength={320}
          onChange={e => setNotes(n => ({ ...n, [r.id]: e.target.value }))} /></label><div className="ai-line">
          {(["accept", "reject"] as const).map(decision => <button className="btn sm" type="button" key={decision} disabled={busy || !notes[r.id]?.trim()}
            onClick={() => void mutate(async () => { await arenaWrite("/api/arena/imports/submissions/review", {id:r.id, decision, note: notes[r.id]}); refresh(); })}>
            {decision === "accept" ? "Accept result" : "Reject result"}</button>)}</div></>}
      </details></li>)}</ul>
      {/* The next older page is appended below; a receipt already listed is not added twice. */}
      {next && <button type="button" className="btn sm" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const page = await arenaGet<Page>("submissions?before=" + encodeURIComponent(next));
          setReceipts(previous => [...(previous ?? []), ...page.submissions.filter(r => !previous?.some(p => p.id === r.id))]);
          setNext(page.next_cursor);
        } catch (e) {
          if (!temporaryReadFailure(e)) { setReceipts(null); setNext(null); setTokens([]); setSecret(""); setNotes({}); }
          setError(e instanceof Error ? e.message : "Unable to load more submissions.");
        }
        finally { setBusy(false); }
      }}>Older submissions</button>}
      {!receipts && !error && <p className="label" role="status">Loading submissions…</p>}
      {receipts?.length === 0 && <p className="label">No external submissions.</p>}
      {/* Editors only. Closing this disclosure hides the one-time secret; Revoke appears only for a credential that is neither revoked nor expired. */}
      {canEdit && <details onToggle={e => { if (!e.currentTarget.open) setSecret(""); }}><summary>Submission credentials</summary>
        <p className="label">Create a credential for one evaluator. It grants submission access in this workspace.</p>
        <label className="ai-field">Credential name<input className="input" value={name} maxLength={80} onChange={e => setName(e.target.value)} /></label>
        <button className="btn sm" type="button" disabled={busy || !name.trim()} onClick={() => void issue()}>Issue credential</button>
        {secret && <label className="ai-field">Copy once and store securely<input className="input" value={secret} readOnly onFocus={e => e.target.select()} /></label>}
        <ul className="ai-recent">{tokens.map(t => <li key={t.id}>{t.name} · {t.owner}
          <small>{t.revoked ? "Revoked" : <>Expires <Time at={t.expires} /></>}</small>
          {!t.revoked && t.expires * 1000 > Date.now() && <button className="btn sm" type="button" disabled={busy}
            onClick={() => void mutate(async () => { await arenaWrite("/api/arena/imports/credentials/revoke", {id:t.id}); setSecret(""); })}>Revoke</button>}</li>)}</ul>
      </details>}
    </>}
  </details>;
}
