// Counts in operator copy. Interpolate a count with plural(), so one reads "1 device" and any other number
// "3 devices" on every page, toast and status line (workbench/AGENTS.md, Terms).
/** A count with its noun: plural(1, "device") is "1 device", plural(3, "device") is "3 devices", and a missing
 *  count is "— devices". Pass `many` for an irregular plural, as in plural(n, "policy", "policies").
 *
 *  @param n The count. Only exactly 1 takes the singular, so 0 and fractions read as plural ("0 devices",
 *    "1.5 hours"). It is written with the browser's digit grouping ("1,234 devices"). null or undefined means not
 *    known yet and gives the em dash with the plural noun.
 *  @param one The singular noun, as it should read.
 *  @param many The plural noun; `one` + "s" by default.
 *  @returns The count and noun separated by a space. A line of counts that should line up goes in a `.tabular`
 *    element. */
export const plural = (n: number | null | undefined, one: string, many = one + "s") =>
  n == null ? "— " + many : n.toLocaleString() + " " + (n === 1 ? one : many);
