// The basic setup a new installation needs, as one ordered checklist. Read by Getting started and the Monitoring banner.
import type { Directory } from "../access/api";
import type { Settings } from "../assistant/raApi";
import type { MachinesPart } from "../compute/computeApi";
import { contextualGuide } from "../handbookLinks";
import { siteLabels } from "../site";

export type ItemState = "checking" | "done" | "todo" | "unavailable";
export type SetupItem = {
  id: "mfa" | "gpu" | "assistant" | "members" | "workcell";
  title: string; state: ItemState; detail: string; href: string; required: boolean; command?: string[];
};
/** For each reading, `undefined` means it is still loading and `null` means it failed. */
export type SetupInput = {
  signedIn: boolean; admin: boolean; mfa: boolean; workcell: boolean;
  compute: Pick<MachinesPart, "machines"> | null | undefined; ra: Settings | null | undefined; directory: Directory | null | undefined;
};

function read<T>(value: T | null | undefined, done: (value: T) => boolean, detail: [string, string], unavailable: string):
  Pick<SetupItem, "state" | "detail"> {
  if (value === undefined) return { state: "checking", detail: "Checking…" };
  if (value === null) return { state: "unavailable", detail: unavailable };
  return done(value) ? { state: "done", detail: detail[0] } : { state: "todo", detail: detail[1] };
}

export function setupItems(input: SetupInput): SetupItem[] {
  const items: SetupItem[] = [];
  if (input.signedIn) items.push({
    id: "mfa", title: "Turn on two-step verification", href: "#access", required: true,
    ...(input.mfa ? { state: "done", detail: "Your account asks for a code from your authenticator app." }
      : { state: "todo", detail: "Protect your account with an authenticator app in Account & access." }),
  });
  // An invited researcher cannot install drivers or edit the site profile; those steps name who does.
  const member = input.signedIn && !input.admin;
  items.push({
    id: "gpu", title: siteLabels.research + " reports its GPUs", href: "#compute", required: true,
    ...read(input.compute, state => state.machines.some(m => m.builtin && m.status === "online" && (m.sample?.gpus.length ?? 0) > 0),
      ["The built-in machine is online and reports its GPUs on Compute.",
        member ? "Compute does not list a GPU on the built-in machine yet. An administrator installs the NVIDIA driver; GPU training waits until then."
          : "Compute does not list a GPU on the built-in machine yet. Check the NVIDIA driver and that nvidia-smi runs."],
      "Compute could not be read."),
  });
  items.push({
    id: "assistant", title: "Turn on a research assistant provider", href: "#assistant", required: true,
    ...read(input.ra, ra => Object.values(ra.workspace.values.providers).some(p => p.enabled),
      ["A verified provider is on for this workspace.",
        "Save and verify an API key or a subscription plan in Research assistant settings, then turn it on."],
      "Research assistant settings could not be read."),
  });
  if (input.admin) items.push({
    id: "members", title: "Create a workspace and invite a member", href: "#access", required: true,
    ...read(input.directory, directory => {
      const members = new Set(directory.accounts.filter(a => a.enabled && !a.admin).map(a => a.user));
      return directory.workspaces.some(w => Object.keys(w.users).some(user => members.has(user)) ||
        directory.teams.some(team => w.teams[team.id] && team.members.some(user => members.has(user))));
    }, ["A workspace has a member account.", "Create a workspace in Account & access and grant a member account access to it."],
    "The account directory could not be read."),
  });
  if (!member) items.push({
    id: "workcell", title: "Connect an Onboard Computer (optional)", href: contextualGuide("spatial"), required: false,
    ...(input.workcell ? { state: "done", detail: "The site profile configures an Onboard Computer." } : {
      state: "todo",
      detail: "Add the Onboard Computer to the site profile on the " + siteLabels.research + ", then deploy again.",
      command: [
        "python3 scripts/setup_site.py --update --workcell-host <Onboard Computer IP> --camera-serial <serial> --arm-port arm_A=/dev/serial/by-id/<id>",
        "python3 scripts/deploy_project.py simulation --deploy",
      ],
    }),
  });
  return items;
}

/** Publish one count after all required reads settle. A failed check still needs attention. */
export function remaining(items: SetupItem[]) {
  const required = items.filter(item => item.required);
  if (required.some(item => item.state === "checking")) return undefined;
  return required.filter(item => item.state !== "done").length;
}
