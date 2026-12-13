// The paper library card on the Model arena import page: papers archived from a source read in this
// workspace, each with its publisher link and the archived document. Reads GET /api/arena/imports/papers;
// downloads come from /api/arena/imports/papers/<id>/evidence. The card is read-only.
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, Time } from "../../ui";

/**
 * One archived paper. `captured` is the capture time in Unix seconds, `sha` the SHA-256 of the archived bytes,
 * `mime` the archived document type (PDF or HTML) and `bytes` its size.
 */
type Paper = { id: string; title: string; source: string; captured: number; sha: string; mime: string; bytes: number };
/**
 * The archived papers of the active workspace, newest capture first (the server's order).
 *
 * @param revision Bump after archiving a paper to read the list again. The list is not polled on a
 *   timer (usePoll with `live` false): a timer only retries until the first response arrives.
 */
export default function PaperLibrary({ revision }: { revision: number }) {
  const { data, error } = usePoll<{ papers: Paper[] }>("/api/arena/imports/papers", site.ui.catalog_poll_ms, revision, false);
  const papers = data?.papers;
  return <section className="card ai-card"><h3>Paper library</h3>{error && <Banner tone="danger">{error}</Banner>}
    {papers?.length ? <ul className="ai-recent">{papers.map(p => <li key={p.id}><b>{p.title}</b>
      <small>{p.mime === "application/pdf" ? "PDF" : "HTML"} · {Math.ceil(p.bytes / 1024)} KB · <Time at={p.captured} style="date" /> · {p.sha.slice(0,12)}</small>
      <div className="ai-line"><a href={p.source} target="_blank" rel="noreferrer">Publisher ↗</a>
        <a download href={"/api/arena/imports/papers/" + p.id + "/evidence"}>Download document</a></div></li>)}</ul>
      : !data ? (!error && <p className="label" role="status">Loading papers…</p>) : <p className="label">Archive a paper from a source read to keep its citation and original document.</p>}</section>;
}
