import { useId } from "react";
import { Select } from "../ui/Select";
import type { ModelChoice } from "./raApi";

const budgets = [4, 8, 16, 32, 64, 128, 256, 512, 1000, 2000, 4000, 8000].map(k => k * 1000);

export function tokens(n: number) {
  const unit = n >= 1_000_000 ? 1_000_000 : n >= 1_000 ? 1_000 : 1;
  return Number((n / unit).toFixed(2)) + (unit === 1_000_000 ? "M" : unit === 1_000 ? "K" : "");
}

/** A personal upper bound. Auto leaves the provider's original settings intact. */
export function ContextWindow({ choice, maximum, onChange, label = "Context window", disabled, inline }: {
  choice: ModelChoice; maximum: number | null; onChange: (next: ModelChoice) => void; label?: string; disabled?: boolean; inline?: boolean;
}) {
  const group = useId();
  const { context_window: current, ...rest } = choice;
  const value = current && maximum ? Math.min(current, maximum) : current;
  const sizes = budgets.filter(n => !maximum || n < maximum);
  if (maximum && maximum >= 1_000) sizes.push(maximum);
  if (value && value >= 1_000 && !sizes.includes(value)) sizes.push(value);
  const auto = maximum ? "Auto · " + tokens(maximum) : "Auto";
  const hint = maximum ? "Model limit " + maximum.toLocaleString("en-US") + " tokens." : "Model limit unknown.";
  const saved = current && value !== current ? " Saved " + tokens(current) + ", limited by this model." : "";
  const title = hint + saved + " Smaller windows use fewer previous turns. Saved messages stay in the conversation.";
  sizes.sort((a, b) => a - b);
  const update = (v: string) => onChange(v ? { ...rest, context_window: Number(v) } : rest);
  if (inline) return <div className="ra-budgets" role="radiogroup" aria-label={label} title={title}>
    <span>Context</span>
    {(["", ...sizes] as const).map(size => <label key={size}>
      <input type="radio" name={group} checked={(value ?? "") === size} disabled={disabled || !sizes.length}
        value={size} onChange={e => update(e.target.value)} />
      {size ? tokens(size) : auto}
    </label>)}
  </div>;
  return <div className="ra-context-window" title={title}>
    <span>Context window</span>
    <Select aria-label={label} value={value ?? ""} disabled={disabled || !sizes.length}
      onValueChange={update}>
      <option value="">{auto}</option>
      {sizes.map(n => <option key={n} value={n}>{tokens(n)}</option>)}
    </Select>
  </div>;
}
