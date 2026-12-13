import { useLayoutEffect, useRef } from "react";
import { rememberDraftEntry } from "../appNavigation";
import { protectDraft } from "../navigationDecision";

/** Protect drafts during in-document navigation, account changes and browser unload. */
export function useDraftNavigationGuard(
  dirty: boolean, message: string, staysInEditor?: (next: URL, current: URL) => boolean, busy = false,
) {
  const release = useRef<(() => void) | null>(null);
  const stays = useRef(staysInEditor);
  useLayoutEffect(() => { stays.current = staysInEditor; });
  useLayoutEffect(() => {
    if (!dirty && !busy) return;
    rememberDraftEntry();
    const stop = protectDraft({ message, busy, stays: (next, current) => !!stays.current?.(next, current) });
    release.current = stop;
    return () => { stop(); release.current = null; };
  }, [dirty, busy, message]);

  // An acknowledged write may open the new record before React unmounts the form.
  return () => release.current?.();
}
