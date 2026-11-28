import { useState } from "react";
import { Select } from "../ui/Select";
import { asBase64, type WorldEvent } from "./worldTransfer";

export function PhysicalAssessment({
  path,
  trialId,
  assessment,
  canReview,
  disabled,
  maxBytes,
  submit,
}: {
  path: string;
  trialId: string;
  assessment?: WorldEvent["receipt"];
  canReview: boolean;
  disabled: boolean;
  maxBytes: number;
  submit: (build: () => Promise<object>) => void;
}) {
  const [verdict, setVerdict] = useState(""),
    [notes, setNotes] = useState("");
  const [evidence, setEvidence] = useState<File | null>(null);
  if (assessment)
    return (
      <div>
        <strong>Operator-reviewed result · {assessment.verdict}</strong>
        <p className="label">{assessment.note}</p>
        <a
          className="btn sm"
          href={path + "/trials/" + encodeURIComponent(trialId) + "/evidence.png"}
          target="_blank"
          rel="noreferrer"
        >
          View physical evidence
        </a>
      </div>
    );
  if (!canReview) return null;
  return (
    <details>
      <summary>Record physical assessment</summary>
      <form
        className="world-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!evidence || disabled || !verdict || !notes.trim()) return;
          submit(async () => {
            if (evidence.size > maxBytes) throw Error("Evidence image exceeds the configured capture limit.");
            return { verdict, note: notes.trim(), evidence_png: await asBase64(evidence) };
          });
        }}
      >
        <label className="field">
          Physical outcome
          <Select aria-label="Physical outcome" value={verdict} onValueChange={setVerdict} disabled={disabled}>
            <option value="">Select an outcome</option>
            <option value="success">Success</option>
            <option value="failure">Failure</option>
            <option value="inconclusive">Inconclusive</option>
          </Select>
        </label>
        <label className="field">
          Evidence note
          <textarea required value={notes} disabled={disabled} onChange={(e) => setNotes(e.target.value)} />
        </label>
        <label className="field">
          Independent evidence PNG
          <input
            required
            type="file"
            accept=".png,image/png"
            disabled={disabled}
            onChange={(e) => setEvidence(e.target.files?.[0] || null)}
          />
        </label>
        <button className="btn sm" disabled={disabled || !verdict || !notes.trim() || !evidence}>
          Save operator assessment
        </button>
      </form>
    </details>
  );
}
