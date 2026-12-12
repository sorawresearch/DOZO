import { useEffect, useState } from "react";
import { readJson, type Directory } from "../access/api";
import { useSettings } from "../assistant/raApi";
import { useAuth } from "../auth";
import { useMachines } from "../compute/computeApi";
import { site, workcellConfigured } from "../site";
import { setupItems, type SetupItem } from "./checklist";
import "./start.css";

function useDirectory(enabled: boolean) {
  const [directory, setDirectory] = useState<Directory | null | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    readJson<Directory>("/api/admin/directory", { signal: controller.signal })
      .then(setDirectory, () => { if (!controller.signal.aborted) setDirectory(null); });
    return () => controller.abort();
  }, [enabled]);
  return directory;
}

export function useSetupItems(): SetupItem[] {
  const auth = useAuth();
  const signedIn = auth.status === "signed-in";
  const compute = useMachines();
  const assistant = site.research_components?.assistant !== false;
  const ra = useSettings(assistant);
  const directory = useDirectory(auth.admin);
  return setupItems({
    signedIn, admin: auth.admin, mfa: auth.mfa_enabled, workcell: workcellConfigured, assistant,
    compute: compute.data ?? (compute.error ? null : undefined),
    ra: ra.data ?? (ra.error ? null : undefined),
    directory,
  });
}

/** Only the account check is required. Optional services are read on Getting started. */
export function SetupBanner() {
  const auth = useAuth();
  if (auth.status !== "signed-in" || !auth.admin || auth.mfa_enabled) return null;
  return <div className="setup-banner" role="status">
    <span>1 setup step left</span>
    <a href="#start">Open Getting started</a>
  </div>;
}
