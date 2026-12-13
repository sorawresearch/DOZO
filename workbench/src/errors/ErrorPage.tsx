// A full-page error: what happened, what to do, copyable details, and the lab's arm acting it out.
// Design: design/prototype/ErrorPage.dc.html and Errors.dc.html. Small failures use banners and toasts instead.
import { lazy, Suspense, useState, type ReactNode } from "react";
import type { SceneKind } from "./errorScenes";
import "./errors.css";

// Keep the recovery controls available even if the optional scene chunk is missing too.
const ErrorScene = lazy(() => import("./ErrorScene").then(m => ({ default: m.ErrorScene }), () => ({
  default: ({ kind }: { kind: SceneKind; progress?: [number, number] }) => <Still kind={kind} />,
})));

function Still({ kind }: { kind: SceneKind }) {
  return <div className="err-scene" data-scene={kind}><img src={`/workbench/errors/${kind}.webp`} alt="" aria-hidden="true" /></div>;
}

export type ErrorAction = { label: string; href?: string; onClick?: () => void; primary?: boolean };

export function ErrorPage({ kind, status, title, children, actions = [], extra, details = [], standalone = false, progress }: {
  kind: SceneKind;
  /** Shown in the chip, such as "Error 404" or "Offline". */
  status: string;
  title: string;
  children: ReactNode;
  actions?: ErrorAction[];
  extra?: ReactNode;
  details?: [string, string][];
  /** Outside the workbench shell: before sign-in or when the gateway cannot be reached. */
  standalone?: boolean;
  /** `[step, steps]` for the updating scene, so its cubes match the progress bar. */
  progress?: [number, number];
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const text = [status, title, ...details.map(([k, v]) => `${k}: ${v}`), `Address: ${location.href}`, `Time: ${new Date().toISOString()}`].join("\n");
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* Clipboard blocked; the details stay visible. */ }
  };
  return (
    <section className={"err-page" + (standalone ? " standalone" : "")} data-error={kind} aria-labelledby="err-title">
      <div className="err-text">
        <span className={"err-chip k-" + kind}><i />{status}</span>
        <h1 id="err-title">{title}</h1>
        <div className="err-body">{children}</div>
        {actions.length > 0 && <div className="err-actions">
          {actions.map(a => a.href
            ? <a key={a.label} className={"btn lg" + (a.primary ? " primary" : "")} href={a.href} onClick={a.onClick}>{a.label}</a>
            : <button key={a.label} type="button" className={"btn lg" + (a.primary ? " primary" : "")} onClick={a.onClick}>{a.label}</button>)}
        </div>}
        {extra}
        {details.length > 0 && <div className="err-details">
          {details.map(([k, v]) => <span key={k}><span className="label">{k}:</span> <span className="mono">{v}</span></span>)}
          <button type="button" className="text-btn" onClick={() => void copy()}>{copied ? "Copied" : "Copy details"}</button>
        </div>}
      </div>
      <Suspense fallback={<Still kind={kind} />}><ErrorScene kind={kind} progress={progress} /></Suspense>
    </section>
  );
}
