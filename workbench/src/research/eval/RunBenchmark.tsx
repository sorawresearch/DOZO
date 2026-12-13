// The Run task benchmark dialog for one checkpoint. A checkpoint's page and Model arena's lab tab open it; the Run
// benchmark links on Benchmarks lead to that lab tab with the checkpoint chosen.
import { navigateInApp } from "../../appNavigation";
import { Banner, Dialog } from "../../ui";
import { ResearchSettings, useResearchSettings } from "../ResearchSettings";
import { VlaLaunch } from "../VlaLaunch";
import { runPageHref, useVlaIndex } from "./evalData";

type Props = { checkpoint: string; suite?: string; close: () => void };

function Launch({ checkpoint, suite, close }: Props) {
  const index = useVlaIndex();
  const settings = useResearchSettings();
  if (!index.data || !settings.revision)
    return <Dialog open title="Run task benchmark" onClose={close}>
      {index.error ? <Banner tone="danger">{index.error}</Banner> : "Loading compatible checkpoints and GPU allocation…"}
    </Dialog>;
  const scoped = suite ? { ...index.data, suites: index.data.suites.filter(s => s.id === suite) } : index.data;
  return <VlaLaunch kind="benchmark" index={scoped} parent={checkpoint} suite={suite} revision={settings.revision}
    close={close} saved={job => { close(); navigateInApp(runPageHref(job.id)); }} />;
}

export function RunBenchmark(props: Props) {
  return <ResearchSettings renderFailure={error => <Dialog open title="Run task benchmark" onClose={props.close}>{error}</Dialog>}>
    <Launch {...props} />
  </ResearchSettings>;
}
