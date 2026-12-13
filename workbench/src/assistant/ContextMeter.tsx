import type { RefObject } from "react";
import { tokens } from "./ContextWindow";
import { contextUsage } from "./contextUsage";
import type { ModelChoice, RAEvent } from "./raApi";

function percent(used: number | null, limit: number | null) {
  if (used == null || !limit) return null;
  const value = used / limit * 100;
  return value > 0 && value < 1 ? "<1%" : value < 100 && value > 99 ? ">99%" : Math.round(value) + "%";
}

function arc(count: number, start: number, limit: number) {
  const length = Math.min(100, 100 * count / limit);
  return <circle cx="12" cy="12" r="9" pathLength="100" strokeDasharray={length + " 100"}
    strokeDashoffset={-100 * start / limit} />;
}

export function ContextMeter({ events, choice, maximum, open, toggle, trigger, panel, id, onAdjust }: {
  events: readonly RAEvent[] | null; choice: ModelChoice; maximum: number | null;
  open: boolean; toggle: () => void; trigger: RefObject<HTMLButtonElement | null>;
  panel: RefObject<HTMLElement | null>; id: string; onAdjust?: () => void;
}) {
  const usage = events ? contextUsage(events, choice, maximum) : null;
  const used = usage?.used ?? null;
  const limit = usage?.limit ?? null;
  const input = usage?.input ?? 0;
  const output = usage?.output ?? 0;
  const ratio = percent(used, limit);
  const count = used === null ? "Usage unavailable" : used.toLocaleString("en-US") + " tokens";
  const summary = "Context usage · " + (ratio ? ratio + " · " : "") + count + (limit ? " of " + tokens(limit) : "");
  // A solid track and a printed share, so an unmeasured ring never reads as a loading spinner.
  const ring = <svg className="ra-context-ring" viewBox="0 0 24 24" fill="none" strokeWidth={3} aria-hidden="true">
    <circle cx="12" cy="12" r="9" stroke="var(--stroke)" />
    {limit && usage?.state === "measured" && <g transform="rotate(-90 12 12)">
      <g stroke="var(--accent)">{arc(input, 0, limit)}</g>
      <g stroke="var(--series-2)">{arc(Math.min(output, Math.max(0, limit - input)), input, limit)}</g>
    </g>}
  </svg>;

  return <>
    <button className="ra-context-trigger" ref={trigger} type="button" aria-expanded={open}
      aria-controls={open ? id : undefined} title={summary} aria-label={summary} onClick={toggle}>
      {ring}<span className="ra-context-share" aria-hidden="true">{ratio ?? "—"}</span>
    </button>
    {open && <section ref={panel} id={id} popover="manual" tabIndex={-1} aria-label="Context usage"
      className="ra-composer-popover ra-context-panel" data-used={used ?? undefined} data-limit={limit ?? undefined}>
      <header>{ring}<strong>Context usage</strong><b>{ratio ?? "—"}</b></header>
      <p>{used === null ? "Usage unavailable" : used.toLocaleString("en-US")} {limit
        ? <span>of {limit.toLocaleString("en-US")} tokens</span> : <span>{used !== null && "tokens · "}Limit unknown</span>}</p>
      {usage?.state === "measured" ? <>
        <dl>
          <div><dt>Input</dt><dd>{input.toLocaleString("en-US")}</dd></div>
          <div><dt>Output</dt><dd>{output.toLocaleString("en-US")}</dd></div>
          {limit && <div><dt>Remaining</dt><dd>{Math.max(0, limit - usage.used).toLocaleString("en-US")}</dd></div>}
        </dl>
        <small>Last model call, including cached input. Excludes your unsent draft.</small>
      </> : <small>{!usage ? "Reading the conversation…" : usage.state === "changed"
        ? "The model or context limit changed. Usage updates after the next reply."
        : usage.state === "empty" ? "No messages yet. Usage updates after a model call."
        : "No token counts are available for the latest call."}</small>}
      <button type="button" className="ra-link" disabled={!onAdjust} onClick={onAdjust}>Model and context settings</button>
    </section>}
  </>;
}
