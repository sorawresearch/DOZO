// One way to write a time. Every time in the workbench follows Settings → Time zone (UTC by default).
// Pages write times through formatAt, formatAgo, useTimeFormat or <Time>, so a time reads the same everywhere:
// year-month-day and a 24-hour clock in every locale, with " UTC" after it while the preference is UTC. The
// preference lives in this browser (preferences.ts, `clock`). Every function here takes seconds since the Unix
// epoch, the unit most API fields use for recorded times; convert an ISO 8601 string with secondsFromIso first.
// Nothing here reads the server.
import { useMemo } from "react";
import { getPreferences, usePreferences } from "./preferences";

/**
 * datetime `2026-12-13 10:24 UTC` · seconds `2026-12-13 10:24:07 UTC` · date `2026-12-13`
 * · time `10:24 UTC` · time-seconds `10:24:07 UTC`. Local time drops the " UTC" suffix.
 *
 * - `datetime`, the default: when a record was made or changed, in lists and details.
 * - `seconds`: device and telemetry observations, and the full time in a tooltip (TimeFormat.full).
 * - `date`: a day. It never carries the suffix, even in UTC.
 * - `time`: a time of day where the date is evident, such as a chart axis or today's report.
 * - `time-seconds`: a recent reading, such as the last response the delayed-data notice received.
 */
export type TimeStyle = "datetime" | "seconds" | "date" | "time" | "time-seconds";
/**
 * Per-call overrides.
 * - `utc`: true writes UTC, false the browser's local zone. Left out, the saved preference decides.
 * - `zone`: false drops the " UTC" suffix for chart axes and tables whose header names the zone, and for the
 *   first half of a range whose second half carries it. Local times never carry a suffix.
 */
export type TimeOptions = { utc?: boolean; zone?: boolean };

// What a missing or invalid time shows: the em dash used for every missing value.
const MISSING = "—";
const two = (n: number) => String(n).padStart(2, "0");

/** The Date for `at` (seconds since the epoch), or null when `at` is missing, not a finite number, or outside the
 *  range a Date can hold. */
function instant(at: number | null | undefined): Date | null {
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  const date = new Date(at * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Whether times are written in UTC: the saved preference unless the caller decides.
 * It reads the preference at call time and subscribes to nothing, so a component that formats with it would not
 * re-render when the preference changes. Components use useTimeFormat or <Time> instead.
 */
export function utcPreferred() {
  return getPreferences().clock === "utc";
}

/**
 * Write `at` (seconds since the epoch) in one of the shared styles. A missing or invalid time is "—".
 *
 * @param at Seconds since the epoch. Fractions are allowed and cut off, never rounded up to the next second or
 *   minute. null, undefined, NaN and Infinity give "—".
 * @param style The shared style; "datetime" by default.
 * @param options `utc` overrides the saved preference; `zone: false` drops the " UTC" suffix.
 * @returns e.g. "2026-12-13 10:24 UTC", with hours from 00 to 23.
 *
 * Outside React this reads the preference at call time. Inside a component prefer useTimeFormat, which re-renders
 * the component when the preference changes.
 *
 * @example
 *   formatAt(1797157447, "seconds")                         // "2026-12-13 10:24:07 UTC"
 *   formatAt(tick, "time-seconds", { utc, zone: false })    // "10:24:07" on a chart axis
 */
export function formatAt(at: number | null | undefined, style: TimeStyle = "datetime", options: TimeOptions = {}): string {
  const date = instant(at);
  if (!date) return MISSING;
  const utc = options.utc ?? utcPreferred();
  const parts = utc
    ? [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
    : [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()];
  const [year, month, day, hour, minute, second] = parts;
  const ymd = `${year}-${two(month)}-${two(day)}`;
  if (style === "date") return ymd;
  const clock = `${two(hour)}:${two(minute)}` + (style === "seconds" || style === "time-seconds" ? `:${two(second)}` : "");
  const suffix = utc && options.zone !== false ? " UTC" : "";
  return (style === "time" || style === "time-seconds" ? clock : `${ymd} ${clock}`) + suffix;
}

/**
 * Recency: "just now", "45 s ago", "8 min ago", "3 h ago", "2 d ago", then the date. Future times read "in 8 min".
 *
 * "just now" covers 5 s on either side of `now`; each unit is rounded down; past 7 days the result is the date
 * (style "date", in the zone `options.utc` or the preference picks).
 * @param at Seconds since the epoch; missing or invalid gives "—".
 * @param now The reference, in seconds since the epoch; the browser clock at call time by default. Nothing here
 *   sets a timer: the text changes only when the caller formats again, for example on its next poll. A
 *   non-finite `now` gives "—".
 * @param options `utc` for the date shown past 7 days.
 */
export function formatAgo(at: number | null | undefined, now = Date.now() / 1000, options: Pick<TimeOptions, "utc"> = {}): string {
  if (!instant(at) || !Number.isFinite(now)) return MISSING;
  const delta = now - (at as number), span = Math.abs(delta);
  if (span < 5) return "just now";
  if (span > 7 * 86400) return formatAt(at, "date", options);
  const text = span < 60 ? Math.floor(span) + " s"
    : span < 3600 ? Math.floor(span / 60) + " min"
    : span < 86400 ? Math.floor(span / 3600) + " h"
    : Math.floor(span / 86400) + " d";
  return delta >= 0 ? text + " ago" : "in " + text;
}

/**
 * Seconds since the epoch from a recorded ISO 8601 time, or null when it does not parse.
 * The text is read by Date.parse: a time with "Z" or an offset is exact; a date alone counts as UTC midnight,
 * while a date and time without a zone count as local time. A missing or empty string gives null.
 */
export function secondsFromIso(text: string | null | undefined) {
  const ms = text ? Date.parse(text) : NaN;
  return Number.isNaN(ms) ? null : ms / 1000;
}

/** The machine-readable form for `<time dateTime>`: ISO 8601 in UTC with milliseconds
 *  ("2026-12-13T10:24:07.000Z"), or undefined for a missing or invalid time so the attribute is left out. */
export function isoAt(at: number | null | undefined) {
  return instant(at)?.toISOString();
}

/**
 * The formatter useTimeFormat returns. Call it as formatAt with the zone bound to the preference read at render:
 * `time(at, "seconds")`. An `options.utc` passed in a call still overrides the binding.
 */
export type TimeFormat = ((at: number | null | undefined, style?: TimeStyle, options?: TimeOptions) => string) & {
  /** formatAgo in the bound zone (for dates past 7 days). */
  ago: (at: number | null | undefined, now?: number) => string;
  /** The full time with seconds and zone, for a title next to a shorter time. */
  full: (at: number | null | undefined) => string;
  /** Whether this formatter writes UTC, for a header or axis title that names the zone or a chart that must
   *  redraw when it changes. */
  utc: boolean;
};

/**
 * A formatter bound to the saved preference. The component re-renders when the preference changes.
 * That includes a change saved in another tab. The returned function keeps its identity until the preference
 * changes, so it can sit in the dependencies of memos, effects and chart options without redrawing every render.
 *
 * @example
 *   const time = useTimeFormat();
 *   <td title={time.full(row.at)}>{time(row.at, "time")}</td>
 *   <span>last report {time(updatedAt, "time", { zone: false })}</span>
 */
export function useTimeFormat(): TimeFormat {
  const [{ clock }] = usePreferences();
  const utc = clock === "utc";
  return useMemo(() => Object.assign(
    (at: number | null | undefined, style?: TimeStyle, options?: TimeOptions) => formatAt(at, style, { utc, ...options }),
    {
      ago: (at: number | null | undefined, now?: number) => formatAgo(at, now, { utc }),
      full: (at: number | null | undefined) => formatAt(at, "seconds", { utc }),
      utc,
    },
  ), [utc]);
}

/**
 * A time in the shared format. `ago` shows recency against `now` (seconds, default the browser clock).
 * The element always carries the exact instant in `dateTime` and the full time in its title.
 *
 * Renders a `<time>` element; a missing or invalid time renders a bare "—" without the element. It follows the
 * time zone preference like useTimeFormat.
 *
 * @param at Seconds since the epoch.
 * @param style The shared style, "datetime" by default. Ignored with `ago`.
 * @param zone false drops the " UTC" suffix where the context already names the zone.
 * @param ago Show recency ("8 min ago") instead of the time; the title still gives the full time.
 * @param now The reference for `ago`, in seconds since the epoch. Without it the browser clock at render is used,
 *   and the text changes only when the component renders again.
 * @param className Classes on the `<time>` element.
 * @param title Replaces the full-time tooltip.
 *
 * @example
 *   <Time at={row.lastSeen} style="seconds" />   // "2026-12-13 10:24:07 UTC"
 *   <Time at={run.finished_at} ago />            // "3 h ago", titled with the full time
 */
export function Time({ at, style = "datetime", zone, ago, now, className, title }: {
  at: number | null | undefined; style?: TimeStyle; zone?: boolean; ago?: boolean; now?: number;
  className?: string; title?: string;
}) {
  const format = useTimeFormat();
  const iso = isoAt(at);
  if (!iso) return <>{MISSING}</>;
  return <time className={className} dateTime={iso} title={title ?? format.full(at)}>
    {ago ? format.ago(at, now) : format(at, style, { zone })}
  </time>;
}
