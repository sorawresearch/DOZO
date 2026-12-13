import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { Banner, Icon } from "../ui";

type Settings = {
  schema_version: 1;
  revision: string;
  workspace_revision?: string | null;
  dataset: {
    max_name_length: number;
    max_sources: number;
    preview_page_size: number;
  };
  training: {
    default_epochs: number;
    max_epochs: number;
    default_recipe: string;
    default_learning_rate: number;
    finetune_learning_rate: number;
    max_learning_rate: number;
  };
  ui: {
    versions_poll_ms: number;
    sources_poll_ms: number;
    jobs_poll_ms: number;
    detail_poll_ms: number;
  };
};

type Loaded = Settings & { ready: true };
/**
 * Before the workspace defaults answer a page knows only how often to read, so it mounts and starts its own reads at once.
 * The empty revision makes the server refuse a write. Forms that take limits or defaults mount once `ready` is true.
 */
type Pending = { ready: false; revision: ""; ui: Settings["ui"] };
const Context = createContext<Loaded | Pending | null>(null);

// Only the site default controls the initial reads. The workspace replaces it once authorized.
function pendingSettings(): Pending {
  // site.js carries the cadences the defaults will answer with, so the pages' reads start at their final cadence.
  const every = site.ui.catalog_poll_ms;
  return { ready: false, revision: "", ui: site.research_ui ?? { versions_poll_ms: every, sources_poll_ms: every,
    jobs_poll_ms: every, detail_poll_ms: every } };
}

export function useResearchSettings() {
  const settings = useContext(Context);
  if (!settings) throw new Error("Research settings are unavailable.");
  return settings;
}

/** For a form that mounts only after the defaults answered: its limits, defaults and the revision its write carries. */
export function useLoadedResearchSettings() {
  const settings = useResearchSettings();
  if (!settings.ready) throw new Error("The workspace defaults have not loaded.");
  return settings;
}

// Forms keep the revision they opened with. The server rejects a write when its
// current revision differs, so the user can review the latest limits before retrying.
export function ResearchSettings({ children, renderFailure }: { children: ReactNode; renderFailure?: (error: ReactNode) => ReactNode }) {
  const [pinned, setPinned] = useState<Settings | null>(null);
  // Counts the replacements of the pinned defaults. The first answer fills the mounted page in place.
  const [generation, setGeneration] = useState(0);
  const [pending] = useState(pendingSettings);
  const [attempt, retry] = useState(0);
  const {data, error, unavailable} = usePoll<Settings>("/api/research/workspace-defaults", site.ui.catalog_poll_ms, attempt);
  const valid = data?.schema_version === 1 && data.revision && data.dataset && data.training && data.ui;
  const failure = error || (data && !valid ? "Unsupported research settings format." : "");
  const settings = unavailable ? null : pinned ?? (valid ? data : null);
  const updated = !!settings && valid && (data.revision !== settings.revision || data.workspace_revision !== settings.workspace_revision);
  useEffect(() => {
    if (unavailable && pinned) setPinned(null);
    else if (valid && !pinned) setPinned(data);
  }, [data, pinned, valid, unavailable]);
  useEffect(() => {
    const reload = () => retry(n => n + 1);
    window.addEventListener("dozo:research-settings-saved", reload);
    return () => window.removeEventListener("dozo:research-settings-saved", reload);
  }, []);
  const again = <button type="button" className="text-btn tone-danger" onClick={() => retry(n => n + 1)}><Icon name="retry" size={14} /> Try again</button>;
  // Access to the workspace is gone: nothing of the page stays mounted.
  if (renderFailure && !settings && (failure || unavailable))
    return <>{renderFailure(<Banner tone="danger" action={again}>{failure || "Workspace defaults unavailable."}</Banner>)}</>;
  if (unavailable) return <Banner tone="danger" action={again}>{failure}</Banner>;
  return <Context.Provider key={generation} value={settings ? { ...settings, ready: true } : pending}>
    {failure && !settings && <Banner tone="danger" action={again}>{failure} Saving is unavailable until the workspace defaults load.</Banner>}
    {failure && settings && <Banner tone="warn" action={<button className="btn sm" onClick={() => retry(n => n + 1)}>Retry</button>}>
      {failure} Showing the last verified workspace defaults.
    </Banner>}
    {updated && <Banner tone="warn" action={<button className="btn sm" onClick={() => {
      if (valid) { setPinned(data); setGeneration(n => n + 1); }
    }}>Reload workspace defaults</button>}>
      Shared defaults have changed. Reload to apply them to this workspace and reopen any draft forms.
    </Banner>}
    {children}
  </Context.Provider>;
}
