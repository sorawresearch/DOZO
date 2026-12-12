// Shared building blocks. Source: design/prototype/Components.dc.html and Feedback.dc.html.
import {
  useEffect,
  useRef,
  type ReactNode,
} from "react";
import { Icon, type IconName } from "./Icon";
import { LoadingState } from "./LoadingState";
import "./ui.css";

export { Icon, type IconName } from "./Icon";
export { Mark } from "./Mark";

export type Tone = "neutral" | "accent" | "success" | "warn" | "danger" | "info";

const statusStyles: Record<string, [string, IconName, Tone]> = {
  running: ["Running", "running", "accent"],
  starting: ["Starting", "running", "accent"],
  queued: ["Queued", "queued", "neutral"],
  waiting: ["Waiting", "queued", "neutral"],
  completed: ["Completed", "ok", "success"],
  complete: ["Completed", "ok", "success"],
  finished: ["Finished", "ok", "success"],
  succeeded: ["Succeeded", "ok", "success"],
  failed: ["Failed", "fail", "danger"],
  cancelled: ["Cancelled", "ban", "neutral"],
  interrupted: ["Interrupted", "warn", "warn"],
  unfinalized: ["Unfinalized", "warn", "warn"],
  preview: ["Preview", "eye", "neutral"],
  online: ["Online", "dot", "success"],
  ready: ["Ready", "ok", "success"],
  offline: ["No signal", "dot", "danger"],
  warning: ["Attention", "warn", "warn"],
  readonly: ["Read-only", "lock", "neutral"],
};

/** A run or device state: always icon, text and colour together. `tone` overrides the state's colour. */
export function StatusBadge({ status, label, tone: override }: { status: string; label?: string; tone?: Tone }) {
  const [text, icon, styleTone] = statusStyles[status] ?? [
    status ? status[0].toUpperCase() + status.slice(1).replaceAll("_", " ") : "Unknown",
    "dot",
    "neutral",
  ];
  const tone = override ?? styleTone;
  return (
    <span className={"badge tone-" + tone} data-status={status}>
      <Icon name={icon} size={13} stroke={1.9} />
      {label ?? text}
    </span>
  );
}
export function statusTone(status: string): Tone {
  return statusStyles[status]?.[2] ?? "neutral";
}

const bannerIcons: Record<Tone, IconName> = {
  neutral: "info",
  accent: "running",
  success: "ok",
  warn: "warn",
  danger: "fail",
  info: "info",
};

/** An inline notice that follows the content it is about. */
export function Banner({
  tone = "info",
  icon,
  children,
  action,
  role,
}: {
  tone?: Tone;
  icon?: IconName;
  children: ReactNode;
  action?: ReactNode;
  role?: "status" | "alert";
}) {
  return (
    <div className={"banner tone-" + tone} role={role ?? (tone === "danger" ? "alert" : "status")}>
      <Icon name={icon ?? bannerIcons[tone]} size={14} stroke={tone === "warn" ? 2 : 1.6} />
      <div className="banner-body">{children}</div>
      {action}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  action,
  tone = "neutral",
}: {
  icon: IconName;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  tone?: "neutral" | "accent" | "danger";
}) {
  return (
    <div className={"empty tone-" + tone}>
      <span className="empty-icon">
        <Icon name={icon} size={24} />
      </span>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Skeleton({ width, height }: { width?: string | number; height?: number }) {
  return <span className="skeleton" style={{ width, height }} aria-hidden="true" />;
}

export function PageHeader({
  title,
  eyebrow,
  back,
  children,
}: {
  title: ReactNode;
  eyebrow?: ReactNode;
  back?: { href?: string; onClick?: () => void; label: string };
  children?: ReactNode;
}) {
  return (
    <header className="page-header">
      {back &&
        (back.href ? (
          <a className="icon-btn bordered btn" href={back.href} aria-label={back.label}>
            <Icon name="left" />
          </a>
        ) : (
          <button className="icon-btn bordered" onClick={back.onClick} aria-label={back.label}>
            <Icon name="left" />
          </button>
        ))}
      <div className="page-title">
        {eyebrow && <span className="label">{eyebrow}</span>}
        <h1>{title}</h1>
      </div>
      {children && <div className="page-tools">{children}</div>}
    </header>
  );
}

/** Segmented control for two to five mutually exclusive views. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled = [],
  className = "",
}: {
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange: (value: T) => void;
  label: string;
  /** Options that cannot be chosen now. The control stays visible so the choice is discoverable. */
  disabled?: readonly T[];
  className?: string;
}) {
  return (
    <div className={("seg " + className).trim()} role="group" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" aria-pressed={id === value} disabled={disabled.includes(id)}
          onClick={() => onChange(id)}>
          {text}
        </button>
      ))}
    </div>
  );
}

/** A modal dialog on the native element, so focus and Escape behave. */
export function Dialog({
  open,
  onClose,
  title,
  subtitle,
  icon,
  tone = "accent",
  children,
  footer,
  wide,
  compact,
  alert,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: ReactNode;
  icon?: IconName;
  tone?: "accent" | "danger" | "warn";
  children?: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  compact?: boolean;
  alert?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    if (!open && node.open) node.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={"dialog" + (wide ? " wide" : "") + (compact ? " compact" : "")}
      role={alert ? "alertdialog" : "dialog"}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      {open && (
        <>
          <div className="dialog-head">
            {icon && (
              <span className={"dialog-glyph tone-" + tone}>
                <Icon name={icon} size={18} />
              </span>
            )}
            <div style={{ flex: "1 1 0", minWidth: 0 }}>
              <h2>{title}</h2>
              {subtitle && <p>{subtitle}</p>}
            </div>
            {!alert && (
              <button className="icon-btn" aria-label="Close" onClick={onClose}>
                <Icon name="close" />
              </button>
            )}
          </div>
          {children && <div className="dialog-body">{children}</div>}
          {footer && <div className="dialog-foot">{footer}</div>}
        </>
      )}
    </dialog>
  );
}

export { ToastProvider, useToast, type ToastMessage } from "./Toasts";

/** The body of one panel before its first read answers: the loading state, or the failure with a retry in that panel. */
export function PanelPending({ label, error, retry }: { label: string; error?: string; retry?: () => void }) {
  if (!error) return <LoadingState label={label} />;
  return <Banner tone="danger" action={retry && <button type="button" className="btn sm" onClick={retry}>Retry</button>}>{error}</Banner>;
}
