import { useLayoutEffect, useState, type ReactNode, type ButtonHTMLAttributes } from "react";
import { showDecisions, type Decision } from "../navigationDecision";
import { Dialog } from "./index";

/** Keep the safe choice first for keyboard users. Escape and the backdrop also cancel. */
export function ConfirmAction({ title, children, action = "Discard changes", cancel = "Keep editing", onCancel, onConfirm }: {
  title: string; children?: ReactNode; action?: string; cancel?: string; onCancel: () => void; onConfirm: () => void;
}) {
  return <Dialog open compact alert icon="warn" tone="warn" title={title} onClose={onCancel} footer={<>
    <button type="button" className="btn" autoFocus onClick={onCancel}>{cancel}</button>
    <button type="button" className="btn danger" onClick={onConfirm}>{action}</button>
  </>}>{children}</Dialog>;
}

/** Keep the decision with its trigger so loss of write access or a changed record removes both. */
export function ConfirmButton({ question, detail, action, cancel, onConfirm, children, ...button }: ButtonHTMLAttributes<HTMLButtonElement> & {
  question: string; detail: string; action: string; cancel?: string; onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-haspopup="dialog" {...button} onClick={() => setOpen(true)}>{children}</button>
    {open && <ConfirmAction title={question} action={action} cancel={cancel ?? "Cancel"} onCancel={() => setOpen(false)}
      onConfirm={() => { setOpen(false); if (!button.disabled) onConfirm(); }}>{detail}</ConfirmAction>}
  </>;
}

export function NavigationConfirmations() {
  const [decision, setDecision] = useState<Decision | null>(null);
  useLayoutEffect(() => showDecisions(setDecision), []);
  if (!decision) return null;
  const { messages, finish } = decision;
  return <ConfirmAction title={messages.length === 1 ? messages[0] : "Discard all unsaved changes?"}
    onCancel={() => finish(false)} onConfirm={() => finish(true)}>
    {messages.length > 1 ? messages.map((message, index) => <p key={index}>{message}</p>)
      : <p>Changes you have not saved are lost.</p>}
  </ConfirmAction>;
}
