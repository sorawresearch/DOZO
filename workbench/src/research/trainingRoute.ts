import { navigateInApp } from "../appNavigation";
import { useEffect, useState } from "react";
import type { FoundationStage } from "./vlaApi";

export type TrainingView = "overview" | "metrics" | "about" | "runs" | "foundation";
export type TrainingRoute = {
  view: TrainingView;
  model?: string;
  stage?: FoundationStage;
  job: string;
  /** The run's own page: `run` in the URL, the run without the library beside it. */
  focus?: boolean;
  compare: string;
  group: string;
  chart: string;
  version: string;
  launch: "" | "new" | "scene";
};

export function parseTrainingRoute(search: string): TrainingRoute {
  const p = new URLSearchParams(search);
  const run = p.get("run") || "";
  const job = p.get("job") || run,
    version = p.get("version") || "";
  const requested = p.get("view");
  const action = p.get("launch");
  const launch = action === "new" || action === "scene" ? action : "";
  const view: TrainingView = launch
    ? "runs"
    : requested === "overview" ||
        requested === "metrics" ||
        requested === "foundation" ||
        requested === "runs" ||
        requested === "about"
      ? requested
      : p.has("chart") || p.has("group")
        ? "metrics"
        : job || version
          ? "runs"
          : "overview";
  return {
    view,
    job,
    ...(run && view === "runs" && !launch ? { focus: true } : {}),
    version,
    compare: p.get("compare") || "",
    group: p.get("group") || "",
    chart: p.get("chart") || "",
    launch,
    ...(view === "foundation" ? {
      model: p.get("model") || "",
      stage: p.get("stage") === "pretrain" ? "pretrain" as const : "finetune" as const,
    } : {}),
  };
}

export function routeSearch(route: TrainingRoute) {
  const p = new URLSearchParams();
  // Standalone historical ?job= links point to the full record. Qualify reader links.
  if (route.view !== "overview" || route.job) p.set("view", route.view);
  if (route.view === "foundation") {
    if (route.stage) p.set("stage", route.stage);
    if (route.model) p.set("model", route.model);
  }
  for (const key of [
    "job",
    "compare",
    "group",
    "chart",
    "version",
    "launch",
  ] as const)
    if (route[key]) p.set(key === "job" && route.focus && route.view === "runs" ? "run" : key, route[key]);
  return p.toString();
}

function trainingUrl(search: string) {
  const url = new URL(location.href);
  url.search = search;
  return url;
}

export function useTrainingRoute() {
  const [route, setRoute] = useState(() => parseTrainingRoute(location.search));
  useEffect(() => {
    const restore = () => setRoute(parseTrainingRoute(location.search));
    window.addEventListener("popstate", restore);
    return () => {
      window.removeEventListener("popstate", restore);
    };
  }, []);
  function navigate(next: TrainingRoute) {
    const search = routeSearch(next);
    const url = trainingUrl(search);
    if (url.href === location.href) return;
    navigateInApp(url);
  }
  return { route, navigate };
}
