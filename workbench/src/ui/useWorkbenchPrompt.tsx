import { useId, useRef, useState } from "react";
import { Dialog } from "./index";

type Question = { title: string; action: string; description?: string; initialName?: string; limit?: number; label?: string };

/** Browser confirm/prompt is suppressed inside the cross-origin Jetson iframe. */
export function useWorkbenchPrompt() {
  const [question, setQuestion] = useState<Question | null>(null), [value, setValue] = useState("");
  const pending = useRef<((answer: string | null) => void) | null>(null);
  const form = useId();
  function ask(q: Question) {
    if (pending.current) return Promise.resolve(null);
    setValue(q.initialName ?? ""); setQuestion(q);
    return new Promise<string | null>(resolve => { pending.current = resolve; });
  }
  function finish(answer: string | null) {
    pending.current?.(answer); pending.current = null; setQuestion(null);
  }
  const prompt = question && <Dialog open compact title={question.title} subtitle={question.description}
    onClose={() => finish(null)} footer={<>
      <button className="btn" onClick={() => finish(null)}>Cancel</button>
      <button form={form} type="submit" className="btn primary"
        disabled={question.initialName !== undefined && !value.trim()}>{question.action}</button>
    </>}>
    <form id={form} onSubmit={e => { e.preventDefault(); finish(question.initialName === undefined ? "yes" : value.trim()); }}>
      {question.initialName !== undefined && <label className="field">{question.label ?? "New file name"}
        <input autoFocus value={value} maxLength={question.limit} onChange={e => setValue(e.target.value)} />
      </label>}
    </form>
  </Dialog>;
  return {ask, prompt};
}
