// Getting started checks account security and the optional features of this installation.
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
  signedIn: boolean; admin: boolean; mfa: boolean; workcell: boolean; assistant: boolean;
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
    id: "gpu", title: siteLabels.research + " reports its GPUs", href: "#compute", required: false,
    ...read(input.compute, state => state.machines.some(m => m.builtin && m.status === "online" && (m.sample?.gpus.length ?? 0) > 0),
      ["The built-in machine is online and reports its GPUs on Compute.",
        member ? "CPU jobs can run without a GPU. Ask an administrator about local GPU training."
          : "CPU jobs can run without a GPU. For local GPU training, check the NVIDIA driver and run nvidia-smi."],
      "Compute could not be read."),
  });
  if (input.assistant) items.push({
    id: "assistant", title: "Turn on a research assistant provider", href: "#assistant", required: false,
    ...read(input.ra, ra => Object.values(ra.workspace.values.providers).some(p => p.enabled),
      ["A verified provider is on for this workspace.",
        "An editor can verify an API key, local server or subscription plan in Research assistant settings and turn it on."],
      "Research assistant settings could not be read."),
  });
  if (input.admin) items.push({
    id: "members", title: "Create a workspace and invite a member", href: "#access", required: false,
    ...read(input.directory, directory => {
      const members = new Set(directory.accounts.filter(a => a.enabled && !a.admin).map(a => a.user));
      return directory.workspaces.some(w => Object.keys(w.users).some(user => members.has(user)) ||
        directory.teams.some(team => w.teams[team.id] && team.members.some(user => members.has(user))));
    }, ["A workspace has a member account.", "Create a workspace in Account & access and grant a member account access to it."],
    "The account directory could not be read."),
  });
  if (!member) items.push({
    id: "workcell", title: "Connect an Onboard Computer", href: contextualGuide("spatial"), required: false,
    ...(input.workcell ? { state: "done", detail: siteLabels.workcell + " is configured in the site profile." } : {
      state: "todo",
      detail: "Set STATION_IPV4 to the station address and run this command in the checkout. Install the updated configs/project/site.local.json on each affected host, validate it and restart the affected services. An upgrade keeps the installed profile.",
      command: ['python3 scripts/setup_site.py --update --workcell-host "$STATION_IPV4"'],
    }),
  });
  return items;
}
