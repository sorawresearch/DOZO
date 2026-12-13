// The shared interface building blocks every signed-in page imports from "../ui": the page header and tabs, the
// segmented control, status badges, banners, empty and pending states, the modal dialog, field validation, toasts,
// the lazily loaded research plot, the icon set and the shared time format. Nothing here reads the server; pages pass
// in what they show. The markup pairs with the classes in ui.css (imported below) and the tokens in theme.css, and
// follows the "Keep one visual system" rules in workbench/AGENTS.md. The sketches in design/prototype
// (Components.dc.html, Feedback.dc.html) illustrate these controls; where they differ, this file and ui.css decide.
import {
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useRef,
  type ReactNode,
  type Ref,
} from "react";
import { Icon, type IconName } from "./Icon";
import { LoadingState } from "./LoadingState";
import { WindowResize } from "./WindowResize";
import type { PlotProps } from "./ResearchPlot";
import "./ui.css";

export { Icon, type IconName } from "./Icon";
export { Mark } from "./Mark";
export { Time, formatAgo, formatAt, isoAt, secondsFromIso, useTimeFormat, utcPreferred, type TimeFormat, type TimeOptions, type TimeStyle } from "./time";
export type { PlotTheme } from "./ResearchPlot";

// The engine loads once; every chart mounted after that draws in its first render.
let loadedPlot: typeof import("./ResearchPlot").ResearchPlot | undefined;

/**
 * The research chart for study, comparison, evaluation and assistant results (ECharts with the SVG renderer). Live
 * telemetry uses Charts.tsx (uPlot) instead.
 *
 * The chart host and its engine (ResearchPlot.tsx with plotEngine.ts) form one chunk that loads on the first mount,
 * so the signed-in route layouts never carry ECharts. After that the module is cached in `loadedPlot` and every
 * chart draws in its first render.
 *
 * Takes the props of the inner plot (PlotProps in ResearchPlot.tsx). While the chunk loads, a `role="status"` box of
 * the requested height ("Loading chart…") holds the layout; `height` is px at the base scale and the box follows the
 * interface scale like the chart. If the import fails, an alert with a Retry button takes its place; Retry starts a
 * new import.
 *
 * @example
 *   const option = useCallback((theme: PlotTheme) => ({ xAxis: { type: "value" }, yAxis: { type: "value" },
 *     series: [{ type: "line", data: points }] }), [points]);
 *   <ResearchPlot label="Validation loss by step" height={220} option={option} />
 */
export function ResearchPlot(props: PlotProps) {
  const [Plot, setPlot] = useState<typeof import("./ResearchPlot").ResearchPlot | null | undefined>(() => loadedPlot);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (loadedPlot) {
      setPlot(() => loadedPlot);
      return;
    }
    let active = true;
    import("./ResearchPlot").then(module => {
      loadedPlot = module.ResearchPlot;
      if (active) setPlot(() => module.ResearchPlot);
    }, () => { if (active) setPlot(null); });
    return () => { active = false; };
  }, [attempt]);
  if (Plot === null) return <p role="alert">Chart unavailable. <button className="text-btn"
    onClick={() => { setPlot(undefined); retry(n => n + 1); }}>Retry</button></p>;
  return Plot ? <Plot {...props} /> :
    <div className={props.className} role="status" style={{height: props.height / 16 + "rem"}}>Loading chart…</div>;
}

/**
 * The color role of a badge, banner, toast, empty state or dialog glyph.
 * - `neutral` and `accent` carry no state: plain information, and the accent for what is in progress or current.
 * - `success`, `warn`, `danger` and `info` mean a state (the theme.css status colors). Every component here pairs
 *   them with an icon and text, so a state never depends on color alone.
 */
export type Tone = "neutral" | "accent" | "success" | "warn" | "danger" | "info";

// The server's run, job and device states, each mapped to the label, icon and tone StatusBadge shows. Several
// spellings from different stores share one label (complete and completed). Callers also use a key here for its
// icon and tone with their own label, e.g. status "readonly" with label "Not installed", or "online" with "GPU ready".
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

/**
 * A run, job or device state as a small pill: icon, text and color always together, so the state never depends on
 * color alone.
 *
 * @param status The state as the server writes it, e.g. "running", "failed", "queued". A known state takes a fixed
 *   label, icon and tone from `statusStyles`. An unknown one shows its own name with the first letter capitalized
 *   and underscores as spaces, with a neutral dot; an empty string reads "Unknown". The raw value stays in
 *   `data-status` for tests and page styles.
 * @param label Replaces the text but keeps the state's icon, e.g. "Locked" on a "readonly" badge.
 * @param tone Replaces the state's tone (color), for a caller that knows more than the state, such as a device whose
 *   stream is silent (camera/Camera.tsx) or a state mapped by its own page (research/rsi).
 *
 * The badge has no role; screen readers read its text in place, and the icon is decorative.
 *
 * @example
 *   <StatusBadge status={run.state} />
 *   <StatusBadge status={installed ? "online" : "readonly"} label={installed ? "Installed" : "Not installed"} />
 */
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
/** The tone StatusBadge gives `status` ("neutral" for an unknown state), for a caller that colors something else in
 *  step with the badge, such as the run state value in the simulation run facts (simulation/Simulation.tsx). */
export function statusTone(status: string): Tone {
  return statusStyles[status]?.[2] ?? "neutral";
}

// The default icon for each tone, so a banner's state reads without its color.
const bannerIcons: Record<Tone, IconName> = {
  neutral: "info",
  accent: "running",
  success: "ok",
  warn: "warn",
  danger: "fail",
  info: "info",
};

/**
 * An inline notice placed in the content it is about (a panel, form or table), for a condition that lasts while that
 * content shows: a failed read with its retry, a stale value, a read-only reason. A one-off action result belongs in a
 * toast (useToast) instead.
 *
 * @param tone Defaults to "info". Each tone has a default icon; `icon` replaces it.
 * @param children The message; it may hold links or formatted text.
 * @param action An optional control at the end of the row, usually a `.btn.sm` Retry.
 * @param role Defaults to "alert" for a danger banner, announced at once, and "status", announced politely, for every
 *   other tone. Pass "status" for a danger banner that is present on load and should not interrupt.
 *
 * @example
 *   <Banner tone="warn" action={<button className="btn sm" onClick={retry}>Retry</button>}>
 *     Showing the last verified list.
 *   </Banner>
 */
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

/**
 * The body of a list, table or panel that has nothing to show: an icon in a 24px tile, a title, an optional
 * explanation and an optional action. Show it only once a read has answered. While the first read is pending use
 * PanelPending, LoadingState or Skeleton, so empty, loading and failed never look alike.
 *
 * @param icon Usually the area's route icon (routes.ts) or the record type's icon.
 * @param title One short line, rendered as an h3, e.g. "No checkpoints yet".
 * @param children One or two sentences: why it is empty, or what makes something appear.
 * @param action A button or link that creates the first item or clears a filter, or an `.empty-actions` group.
 * @param tone Tints the icon tile: "accent", or "danger" for a panel whose read failed and has nothing else to show
 *   (e.g. "Run history unavailable"). Defaults to "neutral".
 *
 * @example
 *   <EmptyState icon="checkpoint" title="No checkpoints yet" action={<a className="btn" href={href}>Train a policy</a>}>
 *     A training run saves its checkpoints here.
 *   </EmptyState>
 */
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

/**
 * A gray placeholder bar for a value that is still loading; it pulses unless the user asks for reduced motion.
 * @param width Any CSS width; a number is px. Without it the bar fills its container.
 * @param height In px; ui.css defaults to 12px, one line of small text.
 * The bar is aria-hidden, so its owner must say in text that the content is loading (a status line or a caption).
 */
export function Skeleton({ width, height }: { width?: string | number; height?: number }) {
  return <span className="skeleton" style={{ width, height }} aria-hidden="true" />;
}

/**
 * Every page opens with the same header: the title, an optional one-line description under it, and the page's
 * tools on the right. A record's own page adds a back button. The sidebar already names the page's group, so no
 * label sits above the title and no icon block sits beside it.
 *
 * Layout (ui.css `.page-header`): the title is 28px on a 36px line (`--title-line`), 24px on a 30px line on a phone,
 * and holds one position on every page. The back button and the tools center on the title's first line, so a long
 * description or a wrapped title never moves them; the tools wrap under the title when the row is full.
 *
 * @param title The page or record name, rendered as the page's h1.
 * @param description One sentence under the title (14px, muted, wrapped at 760px). Leave it out rather than repeat
 *   the title.
 * @param back The back control of a detail page. With `href` it is a link (so it also opens in a new tab); otherwise
 *   a button that calls `onClick`. `label` is its accessible name, e.g. "Back to Checkpoints"; it shows only a
 *   left chevron.
 * @param children The page tools: buttons, a Segmented, a search field. Rendered in `.page-tools` only when present.
 * @param titleRef Receives the h1. When given, the h1 also gets tabIndex -1, so the page can move focus to its title
 *   (for example after opening a record) without adding the title to the Tab order.
 *
 * @example
 *   <PageHeader title="Checkpoints" description="Trained policies, ready for evaluation.">
 *     <button className="btn primary">New evaluation</button>
 *   </PageHeader>
 *   <PageHeader title={checkpoint.name} back={{ href: routeHref("checkpoints"), label: "Back to Checkpoints" }} />
 */
export function PageHeader({
  title,
  description,
  back,
  children,
  titleRef,
}: {
  title: ReactNode;
  description?: ReactNode;
  back?: { href?: string; onClick?: () => void; label: string };
  children?: ReactNode;
  titleRef?: Ref<HTMLHeadingElement>;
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
        <h1 ref={titleRef} tabIndex={titleRef ? -1 : undefined}>{title}</h1>
        {description && <p className="page-description">{description}</p>}
      </div>
      {children && <div className="page-tools">{children}</div>}
    </header>
  );
}

/**
 * A segmented control for two to five mutually exclusive filters or modes inside a view. Use PageTabs for the views
 * of a page. Every option stays visible: options wrap onto a second row rather than scroll (ui.css `.seg`).
 *
 * Accessibility: a `role="group"` named by `label`, holding one toggle button per option; the chosen one has
 * `aria-pressed="true"`. Each enabled option is its own Tab stop and activates on click, Enter or Space.
 *
 * @example
 *   <Segmented label="Run type" value={mode} onChange={setMode}
 *     options={[["policy", "Policy"], ["control", "Control"]]}
 *     disabled={target ? [] : ["control"]} reasons={{ control: "Choose a grasp target first." }} />
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled = [],
  reasons,
  className = "",
}: {
  /** The chosen option's id. A disabled option can still be the chosen one; it stays marked. */
  value: T;
  /** `[id, content]` pairs in display order. Content is a short word or two, or an icon with visually hidden text. */
  options: readonly (readonly [T, ReactNode])[];
  /** Called with the clicked option's id, also when it is already the chosen one. Disabled options never call it. */
  onChange: (value: T) => void;
  /** The group's accessible name, e.g. "Run type". */
  label: string;
  /** Options that cannot be chosen now. The control stays visible so the choice is discoverable. */
  disabled?: readonly T[];
  /** Why a disabled option cannot be chosen, shown as its title (tooltip) only while it is disabled. Give one
   *  whenever nothing beside the control already says why. */
  reasons?: Partial<Record<T, string>>;
  /** Extra classes on the `.seg` track, for a page's own placement or width. */
  className?: string;
}) {
  return (
    <div className={("seg " + className).trim()} role="group" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" aria-pressed={id === value} disabled={disabled.includes(id)}
          title={disabled.includes(id) ? reasons?.[id] : undefined} onClick={() => onChange(id)}>
          {text}
        </button>
      ))}
    </div>
  );
}

/**
 * Tabs between the views of one page: underlined, under the page header. Segmented stays for filters and modes.
 * The current view has an accent underline and bold text (ui.css `.line-tabs`), so it does not rely on color alone.
 * Where each view has its own address, a `.line-tabs` row of links with `aria-current="page"` gives the same look.
 *
 * Accessibility: a `role="group"` named by `label`, holding toggle buttons; the current view has
 * `aria-pressed="true"`. The buttons are not ARIA tabs, so there is no arrow-key movement: each is its own Tab stop.
 *
 * @example
 *   <PageTabs label="Studies view" value={view} onChange={switchView}
 *     options={[["phases", "Phases"], ["registry", "Registry"]] as const} />
 */
export function PageTabs<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  /** The current view's id. */
  value: T;
  /** `[id, content]` pairs in display order; content is the view's name, optionally with a count. */
  options: readonly (readonly [T, ReactNode])[];
  /** Called with the clicked view's id. Pages usually also write the view into the address (e.g. `?tab=`), so a
   *  reload or a shared link reopens it. */
  onChange: (value: T) => void;
  /** The group's accessible name. */
  label: string;
}) {
  return (
    <div className="line-tabs" role="group" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" aria-pressed={id === value} onClick={() => onChange(id)}>
          {text}
        </button>
      ))}
    </div>
  );
}

// Where Dialog puts focus first: an enabled field, then any enabled control. Hidden inputs, disabled controls and
// tabindex="-1" elements are skipped, and Dialog also skips elements that are not rendered (checkVisibility).
const firstField = "input:not([type=hidden]):not(:disabled), select:not(:disabled):not([aria-hidden=true]), button[role=combobox]:not(:disabled), textarea:not(:disabled), [contenteditable=true]";
const focusable = firstField + ", button:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])";

/**
 * A modal dialog on the native element, so focus and Escape behave. Focus starts on an `autoFocus` control,
 * else the first field, else the first control in the body, else the dialog itself; never on Close.
 * Only windows get the resize handle: by default a wide dialog without a footer (a viewer, not a form).
 *
 * The dialog opens with showModal(), so the page behind is inert and focus stays inside. It closes the native element
 * before React removes it, so the browser returns focus to the control that opened it.
 *
 * Dismissal: Escape, the Close button and a click on the backdrop all call `onClose`. The dialog stays open until the
 * owner sets `open` to false, so the owner can keep it while a save is pending or ask about a dirty draft first.
 *
 * Accessibility: role "dialog" (or "alertdialog" with `alert`), named by its title (the h2) and described by the
 * subtitle. Toasts move into the front dialog while it is open (Toasts.tsx), so they stay visible and reachable.
 *
 * @param open Whether it is shown. The head, body and footer mount only while open, so a closed dialog keeps no body
 *   state.
 * @param onClose A dismissal request from Escape, Close or the backdrop.
 * @param title The h2 and the accessible name.
 * @param subtitle One line under the title, also the accessible description.
 * @param icon A glyph tile before the title, tinted by `tone` ("accent" by default, or "warn" or "danger").
 * @param children The body. It scrolls when taller than the window while the head and footer stay put.
 * @param footer The action row, usually Cancel and then the main action on the right.
 * @param wide 880px instead of 560px, for viewers, tables and logs.
 * @param compact Drops the dividers for short content such as a confirmation or a device's history.
 * @param alert An alertdialog without a Close button, for a decision (ConfirmAction): the footer's actions, Escape
 *   and the backdrop remain.
 * @param resizable Adds the window resize handle (WindowResize). It defaults to on for a wide dialog without a footer;
 *   forms, confirmations and the command palette go without.
 *
 * @example
 *   <Dialog open={renaming} onClose={() => setRenaming(false)} title="Rename dataset"
 *     footer={<><button className="btn" onClick={() => setRenaming(false)}>Cancel</button>
 *       <button className="btn primary" type="submit" form="rename">Save</button></>}>
 *     <form id="rename" onSubmit={save}>…</form>
 *   </Dialog>
 */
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
  resizable = !!wide && !footer,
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
  resizable?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  // The content mounts after showModal(), so React's autoFocus reaches a rendered element.
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!open || !node) return;
    node.showModal();
    setShown(true);
    // Close before React removes a conditional dialog so the browser restores focus to its opener.
    return () => {
      node.close();
      setShown(false);
    };
  }, [open]);
  // Once the content has mounted, place focus unless an autoFocus control in the body already holds it. Focus on the
  // dialog itself or in its head (where the browser may have put it on Close) does not count as placed.
  useLayoutEffect(() => {
    const node = ref.current, active = document.activeElement;
    if (!shown || !node || (active !== node && node.contains(active) && !node.querySelector(".dialog-head")?.contains(active))) return;
    const first = (selector: string) => [...node.querySelectorAll<HTMLElement>(".dialog-body :is(" + selector + ")")]
      .find(element => element.checkVisibility());
    (first(firstField) ?? first(focusable) ?? node).focus();
  }, [shown]);
  return (
    <dialog
      ref={ref}
      className={"dialog" + (wide ? " wide" : "") + (compact ? " compact" : "")}
      role={alert ? "alertdialog" : "dialog"}
      aria-modal={open || undefined}
      aria-label={title}
      aria-labelledby={id + "title"}
      aria-describedby={subtitle ? id + "subtitle" : undefined}
      tabIndex={-1}
      // Escape: the owner decides whether to close, so the browser must not close the element on its own.
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      // A click on the backdrop targets the dialog element itself; clicks inside land on its content.
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      {open && shown && (
        <>
          <div className="dialog-head">
            {icon && (
              <span className={"dialog-glyph tone-" + tone}>
                <Icon name={icon} size={18} />
              </span>
            )}
            <div style={{ flex: "1 1 0", minWidth: 0 }}>
              <h2 id={id + "title"}>{title}</h2>
              {subtitle && <p id={id + "subtitle"}>{subtitle}</p>}
            </div>
            {!alert && (
              <button className="icon-btn" aria-label="Close" onClick={onClose}>
                <Icon name="close" />
              </button>
            )}
          </div>
          {children && <div className="dialog-body">{children}</div>}
          {footer && <div className="dialog-foot">{footer}</div>}
          {resizable && children && <WindowResize />}
        </>
      )}
    </dialog>
  );
}

/**
 * Validation beside a field. Render the message right after the field's label, outside it so the field keeps its name,
 * and spread `invalidProps` on the control:
 *   const error = useId();
 *   <label className="field">Name <input {...invalidProps(error, errors.name)} /></label>
 *   <FieldError id={error}>{errors.name}</FieldError>
 * Keep the submit button enabled, show the message on submit and move focus to the first invalid field.
 *
 * @param id The id the control's `aria-describedby` points at: pass the same id to `invalidProps`.
 * @param children The message. Nothing renders while it is empty, so the component can stay in place.
 * Renders `p.field-error` with a fail icon and role="alert".
 */
export function FieldError({ id, children }: { id: string; children?: ReactNode }) {
  // An alert, so a message that appears on submit is announced as well as described.
  return children ? <p className="field-error" id={id} role="alert"><Icon name="fail" size={14} />{children}</p> : null;
}
/**
 * The ARIA attributes to spread on a validated control: `aria-invalid` while `error` is set, and `aria-describedby`
 * listing the FieldError `id` (while invalid) followed by `describedBy`, the ids of any other descriptions such as a
 * hint. Each attribute is left out when it has nothing to say, so a valid control carries no empty attribute.
 * @param id The FieldError's id.
 * @param error The current message; any truthy value marks the control invalid.
 * @param describedBy Space-separated ids that describe the control whether or not it is invalid.
 */
export function invalidProps(id: string, error: ReactNode, describedBy?: string) {
  return {
    "aria-invalid": error ? true : undefined,
    "aria-describedby": [error ? id : "", describedBy ?? ""].filter(Boolean).join(" ") || undefined,
  };
}

export { ToastProvider, carryNotice, useToast, type ToastMessage } from "./Toasts";

/**
 * The body of one panel before its first read answers: the loading state, or the failure with a retry in that panel.
 * Use it only until the panel has data; after that the panel keeps showing its last good value through refreshes and
 * reports a later failure beside it.
 * @param label What is loading, shown and announced by LoadingState, e.g. "Loading checkpoints…".
 * @param error The failure message. When set, a danger Banner replaces the loading state.
 * @param retry Reads again. Without it the Banner has no Retry button.
 */
export function PanelPending({ label, error, retry }: { label: string; error?: string; retry?: () => void }) {
  if (!error) return <LoadingState label={label} />;
  return <Banner tone="danger" action={retry && <button type="button" className="btn sm" onClick={retry}>Retry</button>}>{error}</Banner>;
}
