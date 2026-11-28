import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import { LoadingState } from "../ui/LoadingState";
import { Icon } from "../ui";
import "./workspace.css";

export function WorkspaceTitle({
  title,
  description,
  tools,
}: {
  title: string;
  description: string;
  tools?: ReactNode;
}) {
  return (
    <header className="r-title">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {tools}
    </header>
  );
}
export function Notice({ error }: { error?: string | null }) {
  return error ? (
    <p role="alert" className="r-error">
      <Icon name="fail" size={15} />
      {error}
    </p>
  ) : null;
}
export function SearchBox({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (s: string) => void;
}) {
  return (
    <label className="r-search">
      <Icon name="search" size={15} />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
export function Loading({ text }: { text: string }) {
  return (
    <LoadingState label={text} />
  );
}
export function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="r-facts">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function useModalDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return ref;
}
export function DetailDialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useModalDialog();
  const id = useId();
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      className="r-dialog r-detail-dialog"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="r-sectionhead">
        <h2 id={id}>{title}</h2>
        <button type="button" aria-label={"Close " + title} onClick={close}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <div className="r-body">{children}</div>
    </dialog>
  );
}

export function LibraryPanel({
  label,
  count,
  icon,
  children,
}: {
  label: string;
  count?: number;
  icon: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 640px)");
    function layout() {
      if (ref.current) ref.current.open = !media.matches;
    }
    layout();
    media.addEventListener("change", layout);
    return () => media.removeEventListener("change", layout);
  }, []);
  return (
    <aside className="r-card r-library">
      <details
        ref={ref}
        onClick={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest(".r-item") &&
            window.matchMedia("(max-width: 640px)").matches
          ) {
            if (ref.current) ref.current.open = false;
            ref.current?.querySelector("summary")?.focus();
          }
        }}
      >
        <summary className="r-sectionhead">
          <span>
            {icon}
            {label}
          </span>
          <span className="r-lib-count">
            <span className="r-count">{count ?? "—"}</span>
            <Icon name="down" size={15} />
          </span>
        </summary>
        {children}
      </details>
    </aside>
  );
}
