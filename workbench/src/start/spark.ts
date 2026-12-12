// The path of a Home sparkline, kept apart from the widgets so a test can load it without the app.
/** A point at x in [0, 1] across the box; a null value is a missing sample. */
export type SparkPoint = { x: number; v: number | null };
/** Evenly spaced points by index, for a series without gaps. */
export const evenly = (values: number[]): SparkPoint[] => values.map((v, k) => ({ x: values.length > 1 ? k / (values.length - 1) : 0, v }));
/** The path of one line over [0, max]. A null value ends the line and the next value starts a new segment; a segment of one point is not drawn. */
export function sparkPath(points: SparkPoint[], max = 100): string {
  const segments: string[][] = [[]];
  for (const { x, v } of points) {
    if (v == null) { segments.push([]); continue; }
    segments.at(-1)!.push(`${(x * 100).toFixed(2)} ${(39 - Math.min(1, v / max) * 37).toFixed(2)}`);
  }
  return segments.filter(seg => seg.length > 1).map(seg => "M" + seg.join(" L")).join(" ");
}
