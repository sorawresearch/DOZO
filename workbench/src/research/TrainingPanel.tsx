import { useState, type ReactNode } from "react";
import { loadSetting, saveSetting } from "../data";
import { Dialog, Icon } from "../ui";

const panelNames = {
  library: "Run library",
  metrics: "Training metrics",
  evaluation: "Action evaluation",
  benchmarks: "Task benchmarks",
};
export type PanelKey = keyof typeof panelNames;
export function useTrainingPanels() {
  const [hidden, setHidden] = useState<PanelKey[]>(() => {
    const stored = loadSetting<unknown>("dozo.training.hidden", []);
    return Array.isArray(stored)
      ? stored.filter((k) => Object.hasOwn(panelNames, k))
      : [];
  });
  function toggle(key: PanelKey) {
    setHidden((before) => {
      const next = before.includes(key)
        ? before.filter((k) => key !== k)
        : [...before, key];
      saveSetting("dozo.training.hidden", next);
      return next;
    });
  }
  return { visible: (key: PanelKey) => !hidden.includes(key), toggle };
}

/** Restores panels hidden from Manage runs. */
export function PanelChooser({
  panels,
}: {
  panels: ReturnType<typeof useTrainingPanels>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn ghost sm" onClick={() => setOpen(true)}>
        <Icon name="panel" size={14} />
        Panels
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Training panels"
        icon="panel"
        footer={
          <button type="button" className="btn primary" onClick={() => setOpen(false)}>
            Done
          </button>
        }
      >
        <fieldset className="tl-checks">
          <legend className="label">Visible panels</legend>
          {Object.entries(panelNames).map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={panels.visible(key as PanelKey)}
                onChange={() => panels.toggle(key as PanelKey)}
              />
              {label}
            </label>
          ))}
        </fieldset>
      </Dialog>
    </>
  );
}

export function ClosePanel({
  title,
  close,
}: {
  title: string;
  close: () => void;
}) {
  return (
    <button
      type="button"
      className="btn icon-btn"
      title={"Hide " + title}
      aria-label={"Hide " + title}
      onClick={close}
    >
      <Icon name="close" size={14} />
    </button>
  );
}

/** A hideable card in a run inspector. */
export function TrainingPanel({
  title,
  icon,
  caption,
  close,
  tools,
  children,
}: {
  title: string;
  icon?: ReactNode;
  caption?: ReactNode;
  close?: () => void;
  tools?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="card tl-panel" aria-label={title}>
      <header className="tl-panel-head">
        {icon && <span className="tl-panel-icon">{icon}</span>}
        <h2 className="h2">{title}</h2>
        {caption && <span className="label">{caption}</span>}
        <span className="spacer" />
        {tools}
        {close && <ClosePanel title={title} close={close} />}
      </header>
      {children}
    </section>
  );
}
