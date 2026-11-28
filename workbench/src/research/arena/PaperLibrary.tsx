import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner } from "../../ui";

type Paper = { id: string; title: string; source: string; captured: number; sha: string; mime: string; bytes: number };
export default function PaperLibrary({ revision }: { revision: number }) {
  const { data, error } = usePoll<{ papers: Paper[] }>("/api/arena/imports/papers", site.ui.catalog_poll_ms, revision, false);
  const papers = data?.papers;
  return <section className="card ai-card"><h3>Paper library</h3>{error && <Banner tone="danger">{error}</Banner>}
    {papers?.length ? <ul className="ai-recent">{papers.map(p => <li key={p.id}><b>{p.title}</b>
      <small>{p.mime === "application/pdf" ? "PDF" : "HTML"} · {Math.ceil(p.bytes / 1024)} KB · {new Date(p.captured * 1000).toLocaleDateString()} · {p.sha.slice(0,12)}</small>
      <div className="ai-line"><a href={p.source} target="_blank" rel="noreferrer">Publisher ↗</a>
        <a download href={"/api/arena/imports/papers/" + p.id + "/evidence"}>Download document</a></div></li>)}</ul>
      : !data ? (!error && <p className="label" role="status">Loading papers…</p>) : <p className="label">Archive a paper from a source read to keep its citation and original document.</p>}</section>;
}
