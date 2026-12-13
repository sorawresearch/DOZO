// Getting started (#start): what each area of the workbench is for, the common paths through it, and for whoever
// administers this installation, the setup checklist. The area and path cards read nothing from the server; they
// filter static copy by the same route rules as the sidebar. Only the checklist reads (see SetupChecklist). main.tsx
// loads this page lazily for the "start" route, and the setup banner on Home links here.
import { useAuth, useWorkcellAccess } from "../auth";
import { navRoute, routeAvailable, routeById, routeHref, type RouteId } from "../routes";
import { site, siteLabels, workcellConfigured } from "../site";
import { PageHeader, StatusBadge } from "../ui";
import { useSetupItems } from "./SetupBanner";
import type { ItemState } from "./checklist";

// Each checklist state as [StatusBadge status, visible label, tone]. The status picks the icon; the label and tone
// override the badge's own text and color, so "To do" reads as a warning while "Unavailable" stays neutral.
const badges: Record<ItemState, [string, string, "success" | "warn" | "neutral"]> = {
  checking: ["waiting", "Checking", "neutral"],
  done: ["completed", "Done", "success"], todo: ["waiting", "To do", "warn"], unavailable: ["unknown", "Unavailable", "neutral"],
};

// One card per sidebar group, in sidebar order. `group` is only the React key: the card's heading comes from the
// first page's navigation group, so it follows a renamed group (Workcell becomes Monitoring without an Onboard
// Computer). A card whose pages are all hidden is left out.
const areas: [group: string, text: string, pages: RouteId[]][] = [
  ["Simulation", "Launch a simulated task, build a scene with a robot and record demonstrations, then review each run.", ["simulation", "editor", "runs"]],
  ["Data", "Turn finished runs into versioned datasets with a fixed split, and label or augment them.", ["data"]],
  ["Training", "Train a policy or a dynamics model, follow its curves and keep its checkpoints.", ["training", "trainingRuns", "foundation"]],
  ["Evaluation", "Benchmark checkpoints, compare them on one suite and find published results.", ["benchmarks", "checkpoints", "compare", "arena"]],
  ["Workcell", "Watch the cameras, arm and computers of the physical workcell.", ["spatial", "monitoring", "depth", "hardware"]],
  ["Loops", "Run several stages as one experiment: world transfer, studies and recursive self-improvement.", ["transfer", "studies", "rsi"]],
  ["Platform", "The research assistant, integrations, every job of this workspace and the machines that run them.", ["assistant", "integrations", "jobs", "compute"]],
];

// Common tasks, each with links to the pages that carry it out. Like the areas, a path with no visible page is hidden.
const paths: [title: string, text: string, pages: RouteId[]][] = [
  ["Evaluate a checkpoint", "Choose a checkpoint and a benchmark suite, run it and read the score with its episodes.", ["benchmarks", "checkpoints"]],
  ["Compare models", "Put fine-tuned policies side by side on the same suite, or compare published scores.", ["compare", "arena"]],
  ["Build a dataset", "Select finished runs from one data channel and save a dataset version with its split.", ["data"]],
  ["Train a policy", "Start a training run from a dataset version or a scene recording, then follow it to a checkpoint.", ["trainingRuns", "foundation"]],
  ["Run a study", "Register a study recipe and run its phases, from a pilot to a sealed phase, with every output kept.", ["studies"]],
  ["Use the assistant", "Ask about the page you are on, review results or draft a workspace script. Open it from the top bar.", ["assistant"]],
];

/**
 * The Getting started page. Every link goes through `routeHref`, so it opens the page as the sidebar would, and only
 * pages this account can see are linked. The setup checklist mounts only for an administrator, or for an open
 * installation without accounts, because its reads need administrator access.
 */
export default function GettingStartedPage() {
  const { status, admin, workspace } = useAuth();
  const workcell = useWorkcellAccess();
  // The same rules as the sidebar: an uninstalled page, the workcell pages and the assistant can be absent.
  const shown = (id: RouteId) => routeAvailable(id, site.research_components, workcellConfigured)
    && (routeById[id].group !== "Workcell" || workcell)
    && (id !== "assistant" || (status === "signed-in" && !!workspace && site.research_components?.assistant !== false));
  const links = (pages: RouteId[]) => <div className="start-links">
    {pages.filter(shown).map(id => <a key={id} href={routeHref(id)}>{navRoute(id, workcellConfigured).label}</a>)}
  </div>;
  // Whoever administers this installation sees its setup checklist; an open local install has no other account.
  const administers = status === "open" || (status === "signed-in" && admin);
  return <div className="page start-page">
    <PageHeader title="Getting started" />
    <p className="start-intro">The sidebar groups the workbench by area. Start wherever your work starts; every record links to the records it came from.</p>
    <section aria-labelledby="start-areas">
      <h2 id="start-areas">What each area is for</h2>
      <ul className="start-grid">
        {areas.filter(([, , pages]) => pages.some(shown)).map(([group, text, pages]) => {
          const name = navRoute(pages[0], workcellConfigured).group;
          // Without an Onboard Computer the Workcell group monitors the Simulation Computer instead.
          const about = name === "Monitoring" ? `Watch the CPU, GPUs, network and disk of the ${siteLabels.research}.` : text;
          return <li key={group} className="setup-item"><strong>{name}</strong><p>{about}</p>{links(pages)}</li>;
        })}
      </ul>
    </section>
    <section aria-labelledby="start-paths">
      <h2 id="start-paths">Common paths</h2>
      <ul className="start-grid">
        {paths.filter(([, , pages]) => pages.some(shown)).map(([title, text, pages]) =>
          <li key={title} className="setup-item"><strong>{title}</strong><p>{text}</p>{links(pages)}</li>)}
      </ul>
    </section>
    {administers && <SetupChecklist />}
  </div>;
}

/** Reads machines (/api/compute/state?part=machines), assistant settings (/api/ra/settings) and, for a platform
 *  administrator, the account directory (/api/admin/directory), so it mounts only for an administrator. Each item
 *  shows its state as a labeled badge; an optional item that is still to do stays neutral rather than a warning.
 *  The workcell item links to the handbook guide; every other item links to the page where the step is done. */
function SetupChecklist() {
  const items = useSetupItems();
  return <section aria-labelledby="start-setup">
    <h2 id="start-setup">Finish the basic setup</h2>
    <ol className="setup-list" aria-label="Setup checklist">
      {items.map(item => {
        const [status, label, tone] = badges[item.state];
        return <li key={item.id} className="setup-item" data-state={item.state}>
          <div className="setup-head">
            <strong>{item.title}{!item.required && " (optional)"}</strong>
            <StatusBadge status={status} label={label} tone={!item.required && item.state === "todo" ? "neutral" : tone} />
          </div>
          <p>{item.detail}</p>
          {item.command && <pre className="mono">{item.command.join("\n")}</pre>}
          <a href={item.href}>{item.id === "workcell" ? "Read the workcell guide" : "Open " + {
            mfa: "Account & access", gpu: "Compute", assistant: "Research assistant", members: "Account & access",
          }[item.id]}</a>
        </li>;
      })}
    </ol>
  </section>;
}
