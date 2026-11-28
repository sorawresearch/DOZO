import catalog from "../handbook/catalog.json";
import type { RouteId } from "./routes";

export type GuideLanguage = "en" | "zh-CN";
export function handbookHref(topic = "start", lang: GuideLanguage = "en", section = "") {
  const params = new URLSearchParams({topic, lang});
  if (section) params.set("section", section);
  return "/workbench/?" + params + "#handbook";
}

export function contextualGuide(route: RouteId | null) {
  const page = catalog.find(entry => entry.routes.some(id => id === route));
  const language = new URLSearchParams(location.search).get("lang") === "zh-CN" ? "zh-CN" : "en";
  return "/docs/" + language + "/" + (page?.slug ?? "start") + ".html";
}
