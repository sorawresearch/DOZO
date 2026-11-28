import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";

const sameSceneEditor = (next: URL, current: URL) =>
  next.hash === current.hash && next.searchParams.get("studio") === "scene" &&
  next.searchParams.get("scene") === current.searchParams.get("scene");

export function useSceneNavigationGuard(dirty: boolean) {
  useDraftNavigationGuard(dirty, "Discard unsaved scene changes?", sameSceneEditor);
}
