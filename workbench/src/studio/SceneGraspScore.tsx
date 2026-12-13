import { useEffect, useState } from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { Icon } from "../ui";
import { ChartInspector } from "../ui/ChartInspector";
import { experimentNames, sceneApi, sceneRequest, type SceneRun } from "./sceneApi";
import { graspTask } from "./worldTransfer";

// The admitted plan pins the protocol a run was scored against.
type Plan = {
  settings: { physics_hz: number };
  grasp: {
    motion: { hold_seconds: number };
    evaluation: { min_lift_mm: number; min_bilateral_fraction: number; max_table_contact_steps: number };
  };
};
// One native physics step: world Z of the cube center in meters, pads touching it (0 to 2), support contact.
type Sample = [number, number, boolean];
type Hold = { hz: number; lift: number[]; bilateral: boolean[] };

const pct = (v?: number) => (typeof v === "number" ? (100 * v).toFixed(1) + "%" : "—");
const lift = (v?: number) => (typeof v === "number" ? v.toFixed(1) + " mm" : "—");

/** Rebuild the scored hold window from the native trace and check it reproduces the recorded minimum. */
function holdWindow(text: string, plan: Plan, minimum: number): Hold | null {
  let initial: number | null = null;
  const samples: Sample[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { grasp_initial?: Sample; grasp_samples?: Sample[] };
    if (row.grasp_initial && initial === null) initial = row.grasp_initial[0];
    if (row.grasp_samples) samples.push(...row.grasp_samples);
  }
  const hz = plan.settings.physics_hz;
  const size = Math.ceil(plan.grasp.motion.hold_seconds * hz);
  if (initial === null || samples.length < size) return null;
  const last = samples.slice(-size);
  const heights = last.map((s) => 1000 * (s[0] - initial!));
  if (Math.abs(Math.min(...heights) - minimum) > 1e-6) return null;
  return { hz, lift: heights, bilateral: last.map((s) => s[1] === 2) };
}

function HoldStrip({ hold, threshold }: { hold: Hold; threshold?: number }) {
  const [w, h, top, bottom] = [340, 74, 6, 50];
  const n = hold.lift.length;
  const high = Math.max(...hold.lift, (threshold ?? 0) * 1.25, 1);
  const low = Math.min(0, ...hold.lift);
  const y = (mm: number) => bottom - ((mm - low) / (high - low)) * (bottom - top);
  const x = (i: number) => (i / Math.max(n - 1, 1)) * w;
  const path = hold.lift.map((v, i) => (i ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1)).join("");
  // Merge consecutive steps with the same contact state into one segment.
  const segments: [number, number, boolean][] = [];
  hold.bilateral.forEach((both, i) => {
    const prev = segments[segments.length - 1];
    if (prev && prev[2] === both) prev[1] = i + 1;
    else segments.push([i, i + 1, both]);
  });
  const share = hold.bilateral.filter(Boolean).length / n;
  return (
    <ChartInspector items={hold.lift} position={(_, i) => x(i) / w}
      label={`Lift at each of ${n} steps, lowest ${Math.min(...hold.lift).toFixed(1)} mm; two-finger contact on ${(100 * share).toFixed(1)}% of steps`}
      describe={(v, i) => `Step ${i + 1} of ${n} · Lift ${lift(v)}\nTwo-finger contact ${hold.bilateral[i] ? "yes" : "no"}`}>
    <svg className="sr-strip" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      {threshold !== undefined && <>
        <line x1="0" x2={w} y1={y(threshold)} y2={y(threshold)} className="sr-strip-threshold" />
        <text x={w - 2} y={y(threshold) - 4} textAnchor="end" className="sr-strip-text">{threshold} mm</text>
      </>}
      <path d={path} className="sr-strip-lift" />
      {segments.map(([a, b, both]) => (
        <rect key={a} x={(a / n) * w} y="62" width={Math.max(((b - a) / n) * w - 0.5, 0.5)} height="8" rx="1"
          className={both ? "sr-strip-on" : "sr-strip-off"} />
      ))}
    </svg>
    </ChartInspector>
  );
}

export function GraspScore({ run }: { run: SceneRun }) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [hold, setHold] = useState<Hold | null>(null);
  const finished = run.state === "completed";
  const minimum = run.metrics?.minimum_hold_lift_mm;
  useEffect(() => {
    setPlan(null);
    setHold(null);
    if (!run.plan) return;
    const ctrl = new AbortController();
    (async () => {
      const pinned = await sceneRequest<Plan>(run.plan!, undefined, undefined, ctrl.signal);
      if (ctrl.signal.aborted) return;
      setPlan(pinned);
      if (!finished || !run.trace || typeof minimum !== "number") return;
      const response = await fetch(run.trace, { signal: ctrl.signal, cache: "no-store" });
      if (!response.ok) return;
      const text = await response.text();
      if (!ctrl.signal.aborted) setHold(holdWindow(text, pinned, minimum));
    })().catch(() => {
      // The tiles remain available from the run record; the protocol and strip are supplementary.
    });
    return () => ctrl.abort();
  }, [run.id, run.plan, run.trace, finished, minimum]);
  const m = run.metrics ?? {};
  const rule = plan?.grasp.evaluation;
  const verdict = m.task_success === true ? ["Pass", "pass", "ok"] as const
    : m.task_success === false ? ["Fail", "fail", "fail"] as const
    : finished ? ["No verdict", "none", "warn"] as const : ["Measuring", "none", "running"] as const;
  const sealed = run.evaluation_protocol ? "sealed" : experimentNames[run.mode];
  return (
    <section className={"card sr-card sr-score v-" + verdict[1]} aria-label="Grasp score">
      <header className="sr-row">
        <h3>Grasp score</h3>
        <span className="mono label">{run.id.slice(-8)} · {sealed}</span>
        <span className="spacer" />
        <span className={"sr-chip v-" + verdict[1]}><Icon name={verdict[2]} size={12} />{verdict[0]}</span>
      </header>
      <div className="sr-tiles">
        <div><span className="label">Lowest held lift</span><span className="mono">{lift(m.minimum_hold_lift_mm)}</span>
          {rule && <span className="label">needs ≥ {rule.min_lift_mm}</span>}</div>
        <div><span className="label">Two-finger contact</span><span className="mono">{pct(m.bilateral_hold_fraction)}</span>
          {rule && <span className="label">needs ≥ {Number((100 * rule.min_bilateral_fraction).toFixed(1))}%</span>}</div>
        <div><span className="label">Table contacts</span><span className="mono">{m.table_contact_steps ?? "—"}</span>
          {rule && <span className="label">{rule.max_table_contact_steps ? "needs ≤ " + rule.max_table_contact_steps : "needs 0"}</span>}</div>
      </div>
      {!finished && <p className="label">Lift and contact measurements appear after the final hold.</p>}
      {hold && (
        <div className="sr-strip-wrap">
          <span className="label">
            Final {(hold.lift.length / hold.hz).toFixed(1)} s, every physics step ({hold.lift.length} at {hold.hz} Hz) · lift and two-finger contact
          </span>
          <HoldStrip hold={hold} threshold={rule?.min_lift_mm} />
        </div>
      )}
    </section>
  );
}

/** Compare the newest expert grasp demonstration with the newest open-jaw control of this scene. */
export function OpenJawComparison({ runs }: { runs: SceneRun[] }) {
  const done = runs.filter((r) => r.state === "completed" && r.task_id === graspTask);
  const control = done.find((r) => r.mode === "control");
  const expert = done.find((r) => r.mode === "demonstrate" && r.demonstrations);
  const detail = usePoll<SceneRun>(expert ? sceneApi + "/runs/" + encodeURIComponent(expert.id) : null,
    site.ui.tasks_poll_ms, 0, false);
  if (!control && !expert) return null;
  const episodes = detail.data?.id === expert?.id ? (detail.data?.episodes ?? []).filter((e) => e.grasp) : [];
  const values = (key: "minimum_hold_lift_mm" | "bilateral_hold_fraction") =>
    episodes.map((e) => e.grasp?.[key]).filter((v): v is number => typeof v === "number");
  const passed = episodes.filter((e) => e.grasp?.task_success === true).length;
  const lifts = values("minimum_hold_lift_mm"), contacts = values("bilateral_hold_fraction");
  return (
    <section className="card sr-card" aria-label="Open-jaw control">
      <header className="sr-row"><h3>Open-jaw control</h3><span className="label">same expert path, fingers left open</span></header>
      <div className="sr-pair">
        <div>
          <div className="sr-row"><b>Expert demonstration</b><span className="spacer" />
            {episodes.length > 0 && <span className={"sr-chip v-" + (passed === episodes.length ? "pass" : "fail")}>{passed} of {episodes.length}</span>}</div>
          {expert ? <>
            <div className="sr-kv"><span>Lowest lift</span><span className="mono">{lifts.length ? lift(Math.min(...lifts)) : "—"}</span></div>
            <div className="sr-kv"><span>Lowest contact</span><span className="mono">{contacts.length ? pct(Math.min(...contacts)) : "—"}</span></div>
            <span className="mono label">{expert.id.slice(-8)}</span>
          </> : <span className="label">Record grasp demonstrations in this scene.</span>}
        </div>
        <div>
          <div className="sr-row"><b>Open-jaw control</b><span className="spacer" />
            {typeof control?.metrics?.task_success === "boolean" &&
              <span className={"sr-chip v-" + (control.metrics.task_success ? "pass" : "fail")}>{control.metrics.task_success ? "Pass" : "Fail"}</span>}</div>
          {control ? <>
            <div className="sr-kv"><span>Lift</span><span className="mono">{lift(control.metrics?.minimum_hold_lift_mm)}</span></div>
            <div className="sr-kv"><span>Contact</span><span className="mono">{pct(control.metrics?.bilateral_hold_fraction)}</span></div>
            <span className="mono label">{control.id.slice(-8)}</span>
          </> : <span className="label">Choose Open-jaw and run the control.</span>}
        </div>
      </div>
      <p className="label">The control shows that a pass needs a closed grasp. It publishes its score and replay and creates no training data.</p>
    </section>
  );
}
