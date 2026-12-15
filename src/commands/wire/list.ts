// `agent profile [<name>] show`, `agent list`, and bare `agent profile`: one profile's row as
// key/value lines, or every profile's as a table, each read off the store slot and a daemon probe.
import type { Command } from "commander";
import { consola } from "consola";
import { COPILOT_LAUNCHER, managedLaunchers } from "../../harness/registry.ts";
import { colorEnabled, dim, statusPaint } from "../../lib/terminal/ansi.ts";
import { printKeyValue, printWrapped } from "../../lib/terminal/message.ts";
import { formatTable } from "../../lib/terminal/table.ts";
import { terminalWidth } from "../../lib/terminal/wrap.ts";
import { type ProxyStatus, proxyStatus } from "../../proxy/daemon.ts";
import {
  allProfileNames,
  assertKnownProfile,
  CopilotEnvState,
  credentialProvider,
  type ProfileMode,
} from "../../store/env_state.ts";
import { DEFAULT_PROFILE_NAME, type Profile, profileLabel } from "../../store/profile.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "./profile.ts";

/** The managed plain launchers as a backticked slash list, each with `suffix` after its name; the
 *  Copilot CLI's stays out, since it selects no profile. */
function launcherList(suffix = ""): string {
  return managedLaunchers()
    .filter((launcher) => !launcher.relaxed)
    .filter((launcher) => launcher.cli !== COPILOT_LAUNCHER.cli)
    .map((launcher) => `\`${launcher.name}${suffix}\``)
    .join(" / ");
}

/** The daemon cell of `show` and the list. A direct profile has no daemon: "-", never a blank that
 *  reads as missing data. */
function daemonCell(daemon: ProxyStatus | null): string {
  if (daemon === null) return "-";
  if (daemon.up) return `up (port ${daemon.port})`;
  return "down";
}

/** One profile's row of the list, as key/value lines: the same words. */
async function showProfile(profile: Profile): Promise<void> {
  if (profile !== null) assertKnownProfile(profile);
  const slot = new CopilotEnvState().readProfileSlot(profile);
  const daemon = slot.mode === "proxy" ? await proxyStatus(profile) : null;
  printWrapped(profileLabel(profile));
  printKeyValue("  mode", slot.mode ?? "incomplete");
  printKeyValue("  provider", credentialProvider(slot.credential) ?? "no credential");
  printKeyValue("  daemon", daemonCell(daemon));
}

/** `daemon` is null for a direct profile, which has none. */
interface ProfileListRow {
  name: string;
  provider: string | null;
  mode: ProfileMode | null;
  daemon: ProxyStatus | null;
}

export function renderProfileTable(
  rows: ProfileListRow[],
  width: number | null = terminalWidth(),
  color = colorEnabled(),
): string {
  const status = (word: string): string => statusPaint(word, color);
  const cells = rows.map((r) => [
    r.name,
    status(r.mode ?? "incomplete"),
    status(r.provider ?? "no credential"),
    status(daemonCell(r.daemon)),
  ]);
  return formatTable(cells, {
    header: ["NAME", "MODE", "PROVIDER", "DAEMON"],
    indent: "     ",
    width,
    color,
  }).join("\n");
}

export async function listProfiles(): Promise<void> {
  const state = new CopilotEnvState();
  // The default is a profile too: a row as soon as its slot carries anything.
  const defaultSlot = state.readProfileSlot(null);
  const profiles: Profile[] = [
    ...(defaultSlot.mode !== null || defaultSlot.credential.kind !== "none" ? [null] : []),
    ...allProfileNames(),
  ];
  if (profiles.length === 0) {
    consola.info("No profiles yet. Create one: `agent profile <name> add --direct|--proxy`.");
  } else {
    // Concurrent probes: each can spend the full connect timeout on a wedged daemon, and paid
    // serially that would make the list crawl once a couple of profiles are down.
    const rows: ProfileListRow[] = await Promise.all(
      profiles.map(async (profile): Promise<ProfileListRow> => {
        const slot = state.readProfileSlot(profile);
        const daemon = slot.mode === "proxy" ? await proxyStatus(profile) : null;
        return {
          name: profile ?? DEFAULT_PROFILE_NAME,
          provider: credentialProvider(slot.credential),
          mode: slot.mode,
          daemon,
        };
      }),
    );
    // One message, so consola stamps one prefix instead of one per row; no launch hint with no
    // managed launcher to name.
    const commands = launcherList(" --profile <name>")
      .replaceAll("`", "")
      .replaceAll(" / ", "  /  ");
    const hint = commands === "" ? "" : `\n\n${dim(`   Launch one:  ${commands}`)}`;
    consola.info(
      `${rows.length} profile${rows.length === 1 ? "" : "s"}:\n\n${renderProfileTable(rows)}${hint}\n`,
    );
  }
}

export function registerShowVerb({ minted, verb, refuseStrayWords }: ProfileVerbContext): void {
  verb(
    HELP_GROUPS.wire,
    "show",
    "Show its mode, provider, and daemon status",
    "Show this profile's mode, provider, and daemon status.",
  ).action((_opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "show");
    return showProfile(minted());
  });
}

/** listProfiles prints one row per profile. */
export function registerListCommand(program: Command): void {
  program
    .command("list")
    .helpGroup(HELP_GROUPS.wire)
    .summary("List profiles: mode, provider, daemon status")
    .description(
      "List every profile: mode, provider, daemon status. Bare `agent profile` prints the same.",
    )
    .action(() => listProfiles());
}
