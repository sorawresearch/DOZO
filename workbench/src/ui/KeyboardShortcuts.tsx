import { useEffect, useState } from "react";
import { Dialog } from "./index";

const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
// Keep in step with the handlers: PageSearch, AssistantWindow, SceneViewport, previewRenderer and AnnotationWorkspace.
const groups: [string, [string[], string][]][] = [
  ["Everywhere", [
    [[mod, "K"], "Search pages and records"],
    [[mod, "J"], "Open or minimize the research assistant"],
    [["?"], "Show keyboard shortcuts"],
    [["Esc"], "Close a dialog, a menu or the assistant window"],
  ]],
  ["Search results", [
    [["↑", "↓"], "Move between results"],
    [["Enter"], "Open the highlighted result"],
  ]],
  ["Focused 3D view", [
    [["←", "→", "↑", "↓"], "Orbit"],
    [["Shift", "Arrow"], "Pan"],
    [["+", "−"], "Zoom in or out"],
    [["Home"], "Fit the view"],
  ]],
  ["Annotation", [
    [["←", "→"], "Previous or next frame"],
    [["Shift", "←", "→"], "Move ten frames"],
    [["Space"], "Play or pause"],
    [["V"], "Select tool"],
    [["B"], "Box tool"],
    [["P"], "Point tool"],
    [["S"], "Split the segment"],
    [["K"], "Add a keyframe"],
    [["Delete"], "Remove the selection"],
    [[mod, "Enter"], "Save the labels"],
  ]],
];

const typing = "input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=combobox]";

/** "?" outside a text field lists the workbench's keyboard shortcuts. */
export function KeyboardShortcuts() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "?" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.isComposing
        || (event.target instanceof Element && event.target.closest(typing)) || document.querySelector("dialog[open], [aria-modal=true]")) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return <Dialog open={open} onClose={() => setOpen(false)} title="Keyboard shortcuts" icon="list">
    <div className="shortcut-groups">
      {groups.map(([group, keys]) => <section key={group} aria-label={group}>
        <h3 className="cap">{group}</h3>
        <dl>
          {keys.map(([combo, action]) => <div key={action}>
            <dt>{combo.map(k => <kbd key={k} className="kbd">{k}</kbd>)}</dt>
            <dd>{action}</dd>
          </div>)}
        </dl>
      </section>)}
    </div>
  </Dialog>;
}
