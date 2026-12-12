import { PageHeader, StatusBadge } from "../ui";
import { useSetupItems } from "./SetupBanner";
import type { ItemState } from "./checklist";

const badges: Record<ItemState, [string, string, "success" | "warn" | "neutral"]> = {
  checking: ["waiting", "Checking", "neutral"],
  done: ["completed", "Done", "success"], todo: ["waiting", "To do", "warn"], unavailable: ["unknown", "Unavailable", "neutral"],
};

export default function GettingStartedPage() {
  const items = useSetupItems();
  return <div className="page start-page">
    <PageHeader title="Getting started" eyebrow="Basic setup" />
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
  </div>;
}
