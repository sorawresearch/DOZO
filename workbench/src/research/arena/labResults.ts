// Lab rankings compare the latest measurement per checkpoint within a sealed evaluation protocol.
import type { LabResult } from "./arenaApi";
import { rankWithTies } from "./arenaModel";

export function runHref(runId: string) {
  return location.pathname + "?view=runs&job=" + encodeURIComponent(runId) + "#training";
}

export function latestLabMeasurements(rows: LabResult[]) {
  const latest = new Map<string, LabResult>();
  for (const row of rows) {
    const previous = latest.get(row.checkpoint);
    if (!previous || (row.at ?? 0) > (previous.at ?? 0)
      || ((row.at ?? 0) === (previous.at ?? 0) && row.run_id > previous.run_id)) {
      latest.set(row.checkpoint, row);
    }
  }
  return latest;
}

export function labCohorts(rows: LabResult[]) {
  const groups = new Map<string, LabResult[]>();
  for (const row of rows) {
    const key = row.comparable && row.protocol_id
      ? JSON.stringify([row.suite, row.protocol_id, row.metric, row.unit ?? "%", row.higher_is_better !== false])
      : "unmatched";
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

export function rankLabCohort(rows: LabResult[]) {
  return rankWithTies([...latestLabMeasurements(rows).values()].map(row => ({id:row.run_id, value:row.value})), rows[0]?.higher_is_better !== false);
}
