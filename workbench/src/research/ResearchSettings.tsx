import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { PageLoading } from "../ui/LoadingState";
import { routeById, routeFromLocation } from "../routes";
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

const Context = createContext<Settings | null>(null);

export function useResearchSettings() {
  const settings = useContext(Context);
  if (!settings) throw new Error("Research settings are unavailable.");
  return settings;
}

// Forms keep the revision they opened with. The server rejects a write when its
// current revision differs, so the user can review the latest limits before retrying.
export function ResearchSettings({ children }: { children: ReactNode }) {
  const [pinned, setPinned] = useState<Settings | null>(null);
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
  const route = routeFromLocation();
  if (!settings)
    return (
      <>
        {failure ? (
          <Banner
            tone="danger"
            action={
              <button
                type="button"
                className="text-btn tone-danger"
                onClick={() => {
                  retry((n) => n + 1);
                }}
              >
                <Icon name="retry" size={14} /> Try again
              </button>
            }
          >
            {failure}
          </Banner>
        ) : (
          <PageLoading title={route ? routeById[route].label : "Research settings"} label="Loading research settings…" />
        )}
      </>
    );
  return <Context.Provider key={settings.revision + (settings.workspace_revision ?? "")} value={settings}>
    {failure && <Banner tone="warn" action={<button className="btn sm" onClick={() => retry(n => n + 1)}>Retry</button>}>
      {failure} Showing the last verified workspace defaults.
    </Banner>}
    {updated && <Banner tone="warn" action={<button className="btn sm" onClick={() => {
      if (valid) setPinned(data);
    }}>Reload workspace defaults</button>}>
      Shared defaults have changed. Reload to apply them to this workspace and reopen any draft forms.
    </Banner>}
    {children}
  </Context.Provider>;
}
