import { createContext, isValidElement, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useToast, Banner, Dialog, type IconName } from "../ui";
import { errorText } from "./api";

// Inline field messages for the access dialogs: a field shows its own message below the control, read by
// assistive technology through aria-describedby. A form built on the shared FieldError and invalidProps wires each
// control itself; this dialog instead finds its controls by `name` and sets aria-invalid and aria-describedby on
// them, so callers only use Field, PasswordField and errors that carry a `field` name.
const FieldErrors = createContext<{ id: string; errors: Record<string, string> }>({ id: "", errors: {} });

/** The message for a named field of the surrounding ActionDialog, if it has one. */
export function useFieldError(name: string | undefined) {
  const { id, errors } = useContext(FieldErrors);
  return name && errors[name] ? { id: id + "-" + name, message: errors[name] } : null;
}

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const controls = (form: HTMLFormElement) => Array.from(form.elements).filter((el): el is Control =>
  (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) && !!el.name);

function problem(input: Control) {
  const v = input.validity;
  if (v.valueMissing) return "Fill in this field.";
  if (v.tooShort && input instanceof HTMLInputElement) return `Use at least ${input.minLength} characters.`;
  if (v.tooLong && input instanceof HTMLInputElement) return `Use at most ${input.maxLength} characters.`;
  if (v.patternMismatch) return input.title || "Check the format of this value.";
  return input.validationMessage;
}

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
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const [confirmation, setConfirmation] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const focusError = useRef(false);
  const id = useId(), form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!form.current) return;
    let first: Control | undefined;
    for (const control of controls(form.current)) {
      const described = id + "-" + control.name;
      if (errors[control.name]) {
        first ??= control;
        control.setAttribute("aria-invalid", "true");
        control.setAttribute("aria-describedby", described);
      } else if (control.getAttribute("aria-describedby") === described) {
        control.removeAttribute("aria-invalid");
        control.removeAttribute("aria-describedby");
      }
    }
    if (focusError.current) first?.focus();
    focusError.current = false;
  }, [errors, id]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || readOnly) return;
    const element = event.currentTarget;
    const found: Record<string, string> = {};
    for (const control of controls(element))
      if (!control.disabled && !control.checkValidity()) found[control.name] ??= problem(control);
    focusError.current = true;
    setErrors(found);
    if (Object.keys(found).length) return;
    const data = new FormData(element);
    try {
      const message = review?.(data);
      if (message && message !== confirmation) {
        setConfirmation(message);
        return;
      }
      setBusy(true);
      if (await submit(data) !== false) close();
    } catch (e) {
      const field = (e as { field?: unknown })?.field;
      if (typeof field === "string" && controls(element).some(control => control.name === field)) { focusError.current = true; setErrors({ [field]: errorText(e) }); }
      else toast({ tone: "danger", title: errorText(e) });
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
      <FieldErrors.Provider value={{ id, errors }}>
        <form ref={form} className="access-form" noValidate onSubmit={save} onChange={(e) => {
          setConfirmation("");
          const name = (e.target as Partial<Control>).name;
          if (name && errors[name]) setErrors(({ [name]: _, ...rest }) => rest);
        }}>
          {children}
          {readOnly && <Banner tone="warn">The latest data is unavailable. Your draft is preserved.</Banner>}
          {confirmation && <Banner tone="warn">{confirmation}</Banner>}
          <div className="access-actions">
            <button type="button" className="btn" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className={"btn " + (danger ? "danger" : "primary")} type="submit" disabled={busy || readOnly}>
              {busy ? "Saving…" : confirmation ? "Confirm change" : label}
            </button>
          </div>
        </form>
      </FieldErrors.Provider>
    </Dialog>
  );
}

/** A labeled control. Its message, if the form rejected it, shows below the control. */
export function Field({ label, children }: { label: string; children: ReactNode }) {
  const error = useFieldError(isValidElement<{ name?: string }>(children) ? children.props.name : undefined);
  return (
    <>
      <label className="field">
        <span>{label}</span>
        {children}
      </label>
      {error && <small className="field-error" id={error.id}>{error.message}</small>}
    </>
  );
}
