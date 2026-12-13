// Small presentational pieces shared by research views: an inline error, a search field, a loading line, a fact
// list, a native modal dialog and a collapsible library panel. They read no server data and hold no state beyond
// focus and disclosure. Importing this module loads workspace.css, which styles their `r-` classes.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import { LoadingState } from "../ui/LoadingState";
import { WindowResize } from "../ui/WindowResize";
import { Icon } from "../ui";
import "./workspace.css";

/**
 * An inline error line inside a panel, announced as an alert. Renders nothing for an empty or missing message,
 * so a caller can pass the read's `error` as is. Action errors belong in Toasts instead.
 */
export function Notice({ error }: { error?: string | null }) {
  return error ? (
    <p role="alert" className="r-error">
      <Icon name="fail" size={15} />
      {error}
    </p>
  ) : null;
}
/**
 * A controlled search field with a leading icon.
 *
 * @param label Used as both the accessible name and the placeholder.
 * @param value The current query.
 * @param onChange Receives the raw text on every keystroke; trimming and matching are up to the caller.
 */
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
/** The shared loading state with `text` as its label, for a panel whose read is pending. */
export function Loading({ text }: { text: string }) {
  return (
    <LoadingState label={text} />
  );
}
/** A row of labeled values (a description list). `items` are [label, value] pairs; labels must be unique (they are the keys). */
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

/**
 * Opens a native `<dialog>` as a modal for as long as the calling component is mounted. Attach the returned ref
 * to the dialog. On mount it remembers the focused element and calls showModal(); on unmount it closes the
 * dialog and returns focus to that element if it is still in the document.
 */
export function useModalDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  // A layout effect opens the dialog before paint, so it never flashes inline, and captures the opener before
  // showModal() moves focus into the dialog.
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
/**
 * A resizable modal for reading a record's details (Version details on a dataset version). The caller mounts it
 * to open it and unmounts it to close it.
 *
 * @param title The heading, which also labels the dialog and its Close button.
 * @param close Called by Close and by Escape. Escape's default close is prevented so the caller's state stays
 *   the single source of whether the dialog is open.
 * @param children The body, which scrolls inside the dialog.
 */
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
      <WindowResize />
    </dialog>
  );
}

/**
 * A list of records in a card that collapses on a phone. It starts open on wider windows and closed at 640 px or
 * narrower, follows the window across that breakpoint, and on a phone closes again once a row (`.r-item`) is
 * chosen, returning focus to its summary so the chosen record is in view.
 *
 * @param label The panel heading.
 * @param count The number of records in the summary; undefined shows "—" while the list is unknown.
 * @param icon The icon before the heading.
 * @param children The list, whose rows carry the `r-item` class.
 */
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
