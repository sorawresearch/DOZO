import type { PerspectiveCamera, Vector3 } from "three";

// Keep device labels readable at any zoom. Unplaced and out-of-view devices
// share a small stack inside the map, without assigning them world coordinates.
export function deviceMarker(overlay: HTMLElement, id: string, name: string) {
  const element = document.createElement("div");
  element.className = "scene-marker";
  element.hidden = true;
  element.dataset.device = id;
  element.setAttribute("role", "group");
  element.setAttribute("aria-label", name);
  const heading = document.createElement("strong");
  const detail = document.createElement("small");
  element.append(heading, detail);
  overlay.append(element);

  function update(camera: PerspectiveCamera, position: Vector3 | null, status: string, note: string) {
    if (element.hidden) return;
    const screen = position?.project(camera);
    const anchored = screen && screen.z > -1 && screen.z < 1 && Math.abs(screen.x) < 1 && Math.abs(screen.y) < 1;
    element.classList.toggle("anchored", !!anchored);
    if (anchored) {
      const x = (50 + screen.x * 50) + "cqw", y = (50 - screen.y * 50) + "cqh";
      if (element.style.getPropertyValue("--map-x") !== x) element.style.setProperty("--map-x", x);
      if (element.style.getPropertyValue("--map-y") !== y) element.style.setProperty("--map-y", y);
    }
    const title = name + " · " + status;
    if (heading.textContent !== title) heading.textContent = title;
    const subtitle = position && !anchored ? [note, "Outside view"].filter(Boolean).join(" · ") : note;
    if (detail.textContent !== subtitle) detail.textContent = subtitle;
    if (element.dataset.state !== status) element.dataset.state = status;
  }
  return {element, update};
}
