import { useLayoutEffect, type RefObject } from "react";

export type Picker = "model" | "context" | null;

/** Keep the panel in the form's focus order but above the transcript and any clipping containers. */
export function useComposerPopover(
  picker: Picker, setPicker: (next: Picker) => void,
  triggerRef: RefObject<HTMLButtonElement | null>, panelRef: RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    if (!picker) return;
    const trigger = triggerRef.current!, panel = panelRef.current!;
    const field = trigger.closest(".ra-message-field")!;
    const viewport = window.visualViewport;
    const margin = 8;
    // The content's height when the panel opens. Later changes, such as typing a search, do not flip it.
    let need: number | undefined;
    function place() {
      const rect = trigger.getBoundingClientRect();
      const top = (viewport?.offsetTop ?? 0) + margin;
      const left = (viewport?.offsetLeft ?? 0) + margin;
      const bottom = top + (viewport?.height ?? innerHeight) - 2 * margin;
      const right = left + (viewport?.width ?? innerWidth) - 2 * margin;
      // The on-screen keyboard can push the anchor outside the visual viewport
      // while the user is still typing in Search models.
      const searching = panel.querySelector('input[type="search"]:focus');
      if (!rect.width || (!searching && (rect.bottom < top || rect.top > bottom))) {
        setPicker(null);
        return;
      }
      // Leave a short draft visible when there is room. A very tall draft or
      // the on-screen keyboard may leave more space on the other side.
      const box = field.getBoundingClientRect();
      const below = Math.max(top, box.bottom + margin);
      const space = Math.min(bottom, box.top - margin) - top;
      const minimum = panel.querySelector(".ra-model-list") || picker === "context" ? 210 : 150;
      need ??= panel.scrollHeight;
      // Open on the side with more room when the content does not fit above.
      const down = (space < minimum || need > space) && bottom - below > space;
      const above = Math.min(bottom, (space < 150 ? rect.top : box.top) - margin);
      const height = Math.max(1, down ? bottom - below : above - top);
      panel.style.maxWidth = (right - left) + "px";
      panel.style.maxHeight = height + "px";
      panel.toggleAttribute("data-short", height < 295);
      panel.style.left = Math.max(left, Math.min(rect.right, right) - panel.offsetWidth) + "px";
      // Anchor the edge next to the field, so content that arrives later grows away from it.
      panel.style.top = down ? below + "px" : "";
      panel.style.bottom = down ? "" : document.documentElement.clientHeight - above + "px";
      // A mobile toolbar can make the fixed-position box taller than clientHeight. Correct by what was measured.
      const off = down ? 0 : panel.getBoundingClientRect().bottom - above;
      if (Math.abs(off) > 0.5) panel.style.bottom = parseFloat(panel.style.bottom) + off + "px";
    }
    function outside(event: Event) {
      const target = event.target;
      if (!(target instanceof Node) || panel.contains(target) || trigger.contains(target)) return;
      if (target instanceof Element && target.closest("button:disabled")) return;
      setPicker(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setPicker(null);
      trigger.focus({ preventScroll: true });
    }
    panel.showPopover();
    place();
    const resize = new ResizeObserver(place);
    for (const el of [trigger, field, panel]) resize.observe(el);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    document.addEventListener("keydown", escape);
    document.addEventListener("click", outside, true);
    document.addEventListener("focusin", outside);
    const search = panel.querySelector<HTMLInputElement>('input[type="search"]');
    const focus = window.matchMedia("(pointer: coarse)").matches ? panel : search ?? panel;
    focus.focus({ preventScroll: true });
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
      document.removeEventListener("keydown", escape);
      document.removeEventListener("click", outside, true);
      document.removeEventListener("focusin", outside);
      if (panel.matches(":popover-open")) panel.hidePopover();
    };
  }, [picker, setPicker, triggerRef, panelRef]);
}
