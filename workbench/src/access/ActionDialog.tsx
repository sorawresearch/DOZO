import { useState, type FormEvent, type ReactNode } from "react";
import { Banner, Dialog, type IconName } from "../ui";
import { errorText } from "./api";

/** Submit from the keyboard or footer. A rejected change leaves the draft available. */
export function ActionDialog({
  title,
  label = "Save changes",
  icon = "lock",
  danger,
  readOnly = false,
  close,
  submit,
  review,
  children,
}: {
  title: string;
  label?: string;
  icon?: IconName;
  danger?: boolean;
  readOnly?: boolean;
  close: () => void;
  review?: (form: FormData) => string | undefined;
  submit: (form: FormData) => Promise<unknown>;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState("");
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || readOnly) return;
    const data = new FormData(event.currentTarget);
    setError("");
    try {
      const message = review?.(data);
      if (message && message !== confirmation) {
        setConfirmation(message);
        return;
      }
      setBusy(true);
      await submit(data);
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      compact
      title={title}
      icon={icon}
      tone={danger ? "danger" : "accent"}
      onClose={() => {
        if (!busy) close();
      }}
    >
      <form className="access-form" onSubmit={save} onChange={() => setConfirmation("")}>
        {children}
        {readOnly && <Banner tone="warn">The latest data is unavailable. Your draft is preserved.</Banner>}
        {confirmation && <Banner tone="warn">{confirmation}</Banner>}
        {error && <Banner tone="danger">{error}</Banner>}
        <div className="access-actions">
          <button type="button" className="btn" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button className={"btn " + (danger ? "danger" : "primary")} type="submit" disabled={busy || readOnly}>
            {busy ? "Saving…" : confirmation ? "Confirm change" : label}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
