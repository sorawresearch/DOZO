import type { ReactNode } from "react";
import "./loading.css";

/** A known count is the number of resolved records, never an estimate based on elapsed time. */
export function LoadingState({ label, completed, total }: { label: string; completed?: number; total?: number }) {
  const measured = typeof total === "number" && total > 0 && typeof completed === "number";
  return <div className="loading-state" role="status" aria-label={label}>
    <div className="loading-caption">
      <i className="loading-spinner" aria-hidden="true" />
      <span>{label}</span>
      {measured && <span className="loading-count">{completed} / {total}</span>}
    </div>
    <div className="loading-track" role="progressbar" aria-label={label}
      aria-valuemin={measured ? 0 : undefined} aria-valuemax={measured ? total : undefined}
      aria-valuenow={measured ? completed : undefined}>
      <i style={measured ? { width: (100 * completed / total) + "%" } : undefined} />
    </div>
  </div>;
}

/** Keep real column headings mounted while the first page of rows is in flight. */
export function LoadingTableRow({ columns, label }: { columns: number; label: string }) {
  return <tr><td className="loading-table-cell" colSpan={columns}><LoadingState label={label} /></td></tr>;
}

/** A page's title and frame while its code or first read arrives. */
export function PageLoading({ title, label, children }: { title: string; label?: string; children?: ReactNode }) {
  return <div className="page pending-page">
    <header className="page-header"><h1>{title}</h1></header>
    <div className="card pending-region">{children}<LoadingState label={label ?? "Opening " + title.toLowerCase() + "…"} /></div>
  </div>;
}
