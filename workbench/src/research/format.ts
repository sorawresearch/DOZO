import type { Tone } from "../ui";

export function numberLabel(value: number | null | undefined, digits = 3) {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value !== 0 && Math.abs(value) < 0.001) return value.toExponential(2);
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}
export function fractionLabel(value: number | null | undefined) {
  return value == null || !Number.isFinite(value)
    ? "—"
    : numberLabel(value * 100, 1) + "%";
}

/** Outcome codes such as grasp_passed, shown as words. */
export const humanize = (code: string) => (code.charAt(0).toUpperCase() + code.slice(1)).replaceAll("_", " ");
// ponytail: keyword match on the archive's free-form outcome codes; replace with a scored flag if the API adds one.
export function outcomeTone(code: string | null | undefined): Tone {
  if (!code) return "neutral";
  if (/fail|error/i.test(code)) return "danger";
  if (/pass|success|verified/i.test(code)) return "success";
  return "neutral";
}
