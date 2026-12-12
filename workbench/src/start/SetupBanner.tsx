import { useEffect, useState } from "react";
import { readJson, type Directory } from "../access/api";
import { useSettings } from "../assistant/raApi";
import { useAuth } from "../auth";
import { useMachines } from "../compute/computeApi";
import { workcellConfigured } from "../site";
import { remaining, setupItems, type SetupItem } from "./checklist";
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
  const ra = useSettings();
  const directory = useDirectory(auth.admin);
  return setupItems({
    signedIn, admin: auth.admin, mfa: auth.mfa_enabled, workcell: workcellConfigured,
    compute: compute.data ?? (compute.error ? null : undefined),
    ra: ra.data ?? (ra.error ? null : undefined),
    directory,
  });
}

/** One line on Home and Monitoring while a required setup step is left. Installation setup is an administrator's job. */
export function SetupBanner() {
  const { admin, status } = useAuth();
  const left = remaining(useSetupItems());
  if (left === 0 || !(admin || status === "open")) return null;
  if (left === undefined) return <div className="setup-banner" role="status">Checking setup…</div>;
  return <div className="setup-banner" role="status">
    <span>{left} setup step{left === 1 ? "" : "s"} left</span>
    <a href="#start">Open Getting started</a>
  </div>;
}
