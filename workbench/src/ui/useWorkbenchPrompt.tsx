import { useDraftNavigationGuard } from "./useDraftNavigationGuard";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Dialog, FieldError, invalidProps } from "./index";

type Question = { title: string; action: string; description?: string; initialName?: string; limit?: number; label?: string };

/** Browser confirm/prompt is suppressed inside the cross-origin Onboard Computer iframe. */
export function useWorkbenchPrompt() {
  const [question, setQuestion] = useState<Question | null>(null), [value, setValue] = useState("");
  const [error, setError] = useState("");
  const pending = useRef<((answer: string | null) => void) | null>(null);
  const form = useId();
  // A second departure must not leave an earlier answer attached to a different record.
  useDraftNavigationGuard(false, question?.title ?? "", undefined, !!question);
  useLayoutEffect(() => () => { pending.current?.(null); pending.current = null; }, []);
  function ask(q: Question) {
    if (pending.current) return Promise.resolve(null);
    setValue(q.initialName ?? ""); setError(""); setQuestion(q);
    return new Promise<string | null>(resolve => { pending.current = resolve; });
  }
  function finish(answer: string | null) {
    pending.current?.(answer); pending.current = null; setQuestion(null);
  }
  const named = question?.initialName !== undefined;
  const prompt = question && <Dialog open compact title={question.title} subtitle={question.description}
    onClose={() => finish(null)} footer={<>
      <button className="btn" onClick={() => finish(null)}>Cancel</button>
      <button form={form} type="submit" className="btn primary">{question.action}</button>
    </>}>
    <form id={form} noValidate onSubmit={e => {
      e.preventDefault();
      if (!named) return finish("yes");
      if (value.trim()) return finish(value.trim());
      setError("Enter a name.");
      e.currentTarget.querySelector("input")?.focus();
    }}>
      {named && <>
        <label className="field">{question.label ?? "New file name"}
          <input autoFocus value={value} maxLength={question.limit} {...invalidProps(form + "error", error)}
            onChange={e => { setValue(e.target.value); setError(""); }} />
        </label>
        <FieldError id={form + "error"}>{error}</FieldError>
      </>}
    </form>
  </Dialog>;
  return {ask, prompt};
}
