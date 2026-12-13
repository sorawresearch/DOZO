import { Simulation } from "./Simulation";
import SceneStudio from "../studio/SceneStudio";

// History traversal can change location before the user decides whether to leave a draft.
export default function SimulationPage({ viewQuery }: { viewQuery: string }) {
  const query = new URLSearchParams(viewQuery);
  return query.get("studio") === "scene" ? <SceneStudio /> : <Simulation linkedId={query.get("run") ?? ""} />;
}
