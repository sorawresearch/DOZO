import { lazy, Suspense } from "react";
import { Simulation } from "./Simulation";

const SceneStudio = lazy(() => import("../studio/SceneStudio"));
export default function SimulationPage() {
  return new URLSearchParams(location.search).get("studio") === "scene" ? (
    <Suspense
      fallback={
        <p className="page" role="status">
          Loading scene editor…
        </p>
      }
    >
      <SceneStudio />
    </Suspense>
  ) : (
    <Simulation />
  );
}
