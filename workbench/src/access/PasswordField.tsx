import { useId, useState } from "react";
import { useAuth } from "../auth";
import { Icon } from "../ui";
import { useFieldError } from "./ActionDialog";
import "./password.css";

export function PasswordField({
  label,
  name,
  current = false,
  required = true,
}: {
  label: string;
  name: string;
  current?: boolean;
  required?: boolean;
}) {
  const { password_limits: limits } = useAuth();
  const id = useId();
  const [visible, show] = useState(false);
  const error = useFieldError(name);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="access-password">
        <input
          id={id}
          className="input"
          type={visible ? "text" : "password"}
          name={name}
          autoComplete={current ? "current-password" : "new-password"}
          minLength={current ? undefined : limits?.min}
          maxLength={limits?.max}
          required={required}
        />
        <button
          type="button"
          className="icon-btn"
          aria-controls={id}
          aria-label={(visible ? "Hide " : "Show ") + label.toLowerCase()}
          aria-pressed={visible}
          onClick={() => show(!visible)}
        >
          <Icon name={visible ? "eye-off" : "eye"} size={17} />
        </button>
      </div>
      {error && <small className="field-error" id={error.id}>{error.message}</small>}
    </div>
  );
}

export function PasswordHint() {
  const { password_limits: limits } = useAuth();
  return limits ? (
    <p className="label">
      Use {limits.min}–{limits.max} characters.
    </p>
  ) : null;
}

export function verifyPasswordPair(form: FormData, primary: string, repeat: string) {
  if (form.get(primary) !== form.get(repeat)) throw Object.assign(Error("The new passwords must match."), { field: repeat });
}
