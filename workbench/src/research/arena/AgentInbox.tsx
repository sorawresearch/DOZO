// Human review of external evidence. Credentials never enter browser storage or public configuration.
import { useEffect, useState } from "react";
import { temporaryReadFailure } from "../../catalogReads";
import { Banner } from "../../ui";
import { arenaGet, arenaWrite } from "./arenaApi";
import { arenaHref } from "./arenaModel";

type Credential = { id: string; name: string; owner: string; expires: number; revoked: number };
type Receipt = {
  id: string; credential_id: string; state: string; created_by: string; created_at: number; reviewer: string | null; note: string | null; board_id: string | null;
  submission: { kind: string; model_id: string; checkpoint_revision: string; artifact_sha256: string; evaluator_revision?: string; protocol_id?: string; protocol_sha256?: string };
  measurement: { model: string; value: number; unit: string; protocol: string; locator?: string; source_url?: string; successes?: number; episodes?: number };
};

type Page = { submissions: Receipt[]; next_cursor: string | null };

export default function AgentInbox({ canEdit, refresh }: { canEdit: boolean; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [tokens, setTokens] = useState<Credential[]>([]);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [secret, setSecret] = useState("");
  const [name, setName] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!canEdit) { setTokens([]); setSecret(""); }
    if (!open) return;
    const controller = new AbortController();
    Promise.all([
      arenaGet<Page>("submissions", controller.signal),
      canEdit ? arenaGet<{ credentials: Credential[] }>("credentials", controller.signal) : Promise.resolve({ credentials: [] }),
    ]).then(([r, t]) => { if (!controller.signal.aborted) { setError(""); setReceipts(r.submissions); setNext(r.next_cursor); setTokens(t.credentials); } })
      .catch(e => {
        if (controller.signal.aborted) return;
        if (!temporaryReadFailure(e)) { setReceipts(null); setTokens([]); setNext(null); setSecret(""); setNotes({}); }
        setError(String(e.message));
      });
    return () => controller.abort();
  }, [canEdit, open, version]);
  async function mutate(operation: () => Promise<void>) {
    setError(""); setBusy(true);
    try { await operation(); setVersion(n => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : "Request failed."); }
    finally { setBusy(false); }
  }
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
        {r.measurement.episodes != null && <p>{r.measurement.successes} successes / {r.measurement.episodes} trials</p>}
        <p>{r.created_by} · {new Date(r.created_at * 1000).toLocaleString()} · credential {r.credential_id.slice(0, 8)}</p>
        {r.submission.protocol_id && <p className="label">{r.submission.protocol_id} · protocol {r.submission.protocol_sha256}<br />Evaluator {r.submission.evaluator_revision}</p>}
        <p className="label">SHA-256 <code style={{ overflowWrap: "anywhere" }}>{r.submission.artifact_sha256}</code></p>
        <div className="ai-line"><a href={"/api/arena/imports/submissions/" + r.id + "/evidence"} download>Download evidence</a>
          {r.measurement.source_url && <a href={r.measurement.source_url} target="_blank" rel="noreferrer">Publisher ↗</a>}
          {r.board_id && <a href={arenaHref("imports", {board: r.board_id})}>Open leaderboard</a>}</div>
        {r.note && <p>Reviewed by {r.reviewer} · {r.note}</p>}
        {canEdit && r.state === "pending_review" && <><label className="ai-field">Review note<input className="input" value={notes[r.id] ?? ""} maxLength={320}
          onChange={e => setNotes(n => ({ ...n, [r.id]: e.target.value }))} /></label><div className="ai-line">
          {(["accept", "reject"] as const).map(decision => <button className="btn sm" type="button" key={decision} disabled={busy || !notes[r.id]?.trim()}
            onClick={() => void mutate(async () => { await arenaWrite("/api/arena/imports/submissions/review", {id:r.id, decision, note: notes[r.id]}); refresh(); })}>
            {decision === "accept" ? "Accept result" : "Reject result"}</button>)}</div></>}
      </details></li>)}</ul>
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
      {canEdit && <details onToggle={e => { if (!e.currentTarget.open) setSecret(""); }}><summary>Submission credentials</summary>
        <p className="label">Create a credential for one evaluator. It grants submission access in this workspace.</p>
        <label className="ai-field">Credential name<input className="input" value={name} maxLength={80} onChange={e => setName(e.target.value)} /></label>
        <button className="btn sm" type="button" disabled={busy || !name.trim()} onClick={() => void issue()}>Issue credential</button>
        {secret && <label className="ai-field">Copy once and store securely<input className="input" value={secret} readOnly onFocus={e => e.target.select()} /></label>}
        <ul className="ai-recent">{tokens.map(t => <li key={t.id}>{t.name} · {t.owner}
          <small>{t.revoked ? "Revoked" : "Expires " + new Date(t.expires * 1000).toLocaleString()}</small>
          {!t.revoked && t.expires * 1000 > Date.now() && <button className="btn sm" type="button" disabled={busy}
            onClick={() => void mutate(async () => { await arenaWrite("/api/arena/imports/credentials/revoke", {id:t.id}); setSecret(""); })}>Revoke</button>}</li>)}</ul>
      </details>}
    </>}
  </details>;
}
