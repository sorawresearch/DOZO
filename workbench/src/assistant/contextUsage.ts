import type { ModelChoice, RAEvent } from "./raApi";

type ContextUsage = { limit: number | null } & (
  | { state: "empty"; used: 0; input: null; output: null }
  | { state: "unknown" | "changed"; used: null; input: null; output: null }
  | { state: "measured"; used: number; input: number; output: number }
);

/** Each call, including a tool continuation, reports its own input prefix and output. */
export function contextUsage(events: readonly RAEvent[], choice: ModelChoice, maximum: number | null): ContextUsage {
  const budget = choice.context_window;
  const limit = budget ? Math.min(budget, maximum ?? budget) : maximum;
  if (!events.length) return { state: "empty", used: 0, input: null, output: null, limit };

  // The running event records the selected model even when the provider replies with an alias.
  let call: Extract<RAEvent, { type: "assistant" }> | undefined;
  let selected: ModelChoice | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "user") break;
    if (event.type === "turn" && event.state === "running") {
      selected = event.model;
      break;
    }
    if (event.type === "assistant" && !call) call = event;
  }
  const unknown = { state: "unknown", used: null, input: null, output: null, limit } as const;
  if (!call?.usage || call.error || call.stop === "error" || call.stop === "aborted") return unknown;
  const { input, output } = call.usage;
  // The server projects missing token counts as zero. A submitted prompt always has input.
  if (!Number.isSafeInteger(input) || input <= 0 || !Number.isSafeInteger(output) || output < 0 ||
      !Number.isSafeInteger(input + output)) return unknown;

  if (!selected && call.provider && call.model) selected = { provider: call.provider, model: call.model };
  if (!selected) return unknown;
  if (selected.provider !== choice.provider || selected.model !== choice.model ||
      selected.endpoint !== choice.endpoint || selected.context_window !== budget) return { ...unknown, state: "changed" };
  return { state: "measured", used: input + output, input, output, limit };
}
