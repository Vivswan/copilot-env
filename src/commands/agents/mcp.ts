// `agent mcp [--remove]`: the copilot-env MCP server's registration in every managed agent (its
// status per agent, or its removal; src/harness/<id>/mcp_registration.ts), and
// `agent profile [<name>] mcp --serve`: the server itself on stdio, what the registrations spawn.
import type { Command } from "commander";
import { HARNESS_IDS, type Harness, wireMcpKey } from "../../harness/harness.ts";
import { enabledHarnesses, noAgentOnError } from "../../harness/registry.ts";
import type {
  McpRegistrationStatus,
  McpRemoval,
  McpRemovalOutcome,
} from "../../harness/wiring/mcp_entry.ts";
import { colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { caught, scannable } from "../../lib/terminal/message.ts";
import { keyValueLine } from "../../lib/terminal/wrap.ts";
import { runMcpServer } from "../../mcp/server.ts";
import { CopilotEnvConfig, type GlobalPatch } from "../../store/env_config.ts";
import { type Profile, parseProfileFlag } from "../../store/profile.ts";
import { runDryRun } from "../dry_run.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

/** The status and the removal report go to stderr, so stdout stays empty. */
const logger = createStderrLogger();

/** The line every removal report ends on: the keys went first. */
const OPT_OUT_STORED = "`<agent>.wire-mcp false` stored for every agent, direct rewires opted out";

/** The status line per verdict, one spelling for every agent's row. */
const STATUS_LINES: Record<McpRegistrationStatus, string> = {
  absent: "not registered",
  "ours-current": "registered (current)",
  "ours-stale": "registered by an older or moved copilot-env (a direct rewire upgrades it)",
  foreign: "a 'copilot-env' entry that is not ours (left alone)",
};

interface ServeArgs {
  /** The credential the server answers with; unset is the default profile. */
  profile?: string;

  /** The web-search model; unset follows the `proxy.message-websearch-model` key. */
  model?: string;
}

interface McpArgs {
  /** Unregister the server from every managed agent and opt out (`<agent>.wire-mcp false`). */
  remove?: boolean;

  /** Preview --remove: the status writes nothing. */
  dryRun?: boolean;
}

/** `--model` must name a model when given. */
function parseServe(args: ServeArgs): { profile: Profile; model?: string } {
  const profile: Profile = parseProfileFlag(args.profile);
  const model = args.model?.trim() ?? "";
  if (args.model !== undefined && model === "") {
    throw new Error("--model expects a non-empty model id");
  }
  return { profile, model: model === "" ? undefined : model };
}

/** The managed agents, or the refusal a pass over none gives. */
function managedHarnesses(): Harness[] {
  const managed = enabledHarnesses();
  if (managed.length === 0) throw noAgentOnError();
  return managed;
}

/** Every `<agent>.wire-mcp` stored off, so a later direct write respects it whatever agents are on. */
function storeWireMcpOff(): void {
  const patch: GlobalPatch = {};
  for (const id of HARNESS_IDS) patch[wireMcpKey(id)] = false;
  new CopilotEnvConfig().set(patch);
}

/** One agent's rows: the registration's verdict, its file, and its key with where the value came
 *  from (one accessor, so value and provenance come from the same config read). */
function printHarnessStatus(harness: Harness, config: CopilotEnvConfig): void {
  const { path, status } = harness.mcp.inspect();
  const line = status === "unreadable" ? `could not read ${path}` : STATUS_LINES[status];
  const key = wireMcpKey(harness.id);
  const wireMcp = config.wireMcpResolved(key);
  logger.log(keyValueLine(`${harness.label} registration`, line));
  logger.log(`  (${path})`);
  logger.log(`  ${keyValueLine(key, `${wireMcp.value} (${wireMcp.source})`)}`);
}

function printStatus(): void {
  const config = new CopilotEnvConfig();
  for (const harness of managedHarnesses()) printHarnessStatus(harness, config);
  logger.log("");
  logger.log(
    "agent profile mcp --serve   run the MCP stdio server (what registered clients spawn)",
  );
  logger.log(
    "agent mcp --remove          unregister from every managed agent and opt out (<agent>.wire-mcp false)",
  );
  logger.log("rewire: `agent init --direct` or `agent init`");
}

/** One agent's take-back and the file it was judged at. */
interface HarnessRemoval {
  harness: Harness;
  path: string;
}

/** The managed agents by what their take-back found. */
type RemovalsByOutcome = Record<McpRemovalOutcome, HarnessRemoval[]>;

/** The keys go first, then each managed agent's registrar takes ours out (Claude's carries the
 *  WebSearch deny with it). One agent's refusal (a file that cannot be read) is its own row, never
 *  the end of the pass. With every agent off the keys are stored all the same. */
function landMcpRemoval(): RemovalsByOutcome {
  storeWireMcpOff();
  const removals: RemovalsByOutcome = { removed: [], absent: [], foreign: [], failed: [] };
  for (const harness of enabledHarnesses()) {
    let removal: McpRemoval;
    try {
      removal = harness.mcp.remove();
    } catch (e) {
      logger.warn(caught(e, (message) => `${harness.label}: ${message}`));
      removal = { outcome: "failed", path: harness.mcp.path() };
    }
    removals[removal.outcome].push({ harness, path: removal.path });
  }
  return removals;
}

function labels(rows: readonly HarnessRemoval[]): string {
  return rows.map((row) => row.harness.label).join(", ");
}

/** What stands after the pass, the fact first: the agents it took ours out of, the agents that held
 *  nothing of ours, then one warning per agent whose entry stayed. */
function reportRemoval(removals: RemovalsByOutcome): void {
  const { removed, absent, foreign, failed } = removals;
  if (removed.length === 0 && absent.length === 0 && foreign.length === 0 && failed.length === 0) {
    logger.log(scannable({ headline: "Every agent is off.", evidence: [OPT_OUT_STORED] }));
    return;
  }
  let headline = "No copilot-env MCP registration to remove.";
  if (removed.length > 0) headline = "Removed the copilot-env MCP registration.";
  else if (failed.length > 0)
    headline = "The copilot-env MCP registration was not fully taken back.";
  else if (foreign.length > 0) headline = "The copilot-env MCP registration stayed where it was.";
  logger.log(
    scannable({
      headline,
      evidence: [
        ...(removed.length > 0 ? [`from ${labels(removed)}`] : []),
        ...(absent.length > 0 ? [`nothing of ours in ${labels(absent)}`] : []),
        OPT_OUT_STORED,
      ],
    }),
  );
  const { cyan } = paintFor(colorEnabled());
  for (const { path } of foreign) {
    logger.warn(
      scannable({
        headline: `the '${cyan("copilot-env")}' entry in ${cyan(path)} was not removed.`,
        evidence: ["not ours; left alone", "`<agent>.wire-mcp false` stored"],
        lead: "Fix:",
        actions: [["remove the entry by hand", "if it is not wanted"]],
      }),
    );
  }
  // A failure's diagnostic was warned during the pass, before the headline and other agents' rows,
  // by the registrar or the catch above; the row names the agent so the two meet.
  for (const { harness } of failed) {
    logger.warn(
      scannable({
        headline: `${harness.label}: the copilot-env MCP registration was not taken back.`,
        evidence: [
          "its warning above says what stood in the way",
          "`<agent>.wire-mcp false` stored",
        ],
        lead: "Fix:",
        actions: [["repair what it names", "then run `agent mcp --remove` again"]],
      }),
    );
  }
}

async function runRemove(dryRun: boolean): Promise<void> {
  if (dryRun) {
    await runDryRun(() => Promise.resolve(landMcpRemoval()));
    return;
  }
  reportRemoval(landMcpRemoval());
}

/** `agent profile [<name>] mcp --serve`: the stdio server on this profile's credential. */
async function runMcpServe(args: ServeArgs): Promise<void> {
  const { profile, model } = parseServe(args);
  await runMcpServer({ profile, model });
}

/** `agent mcp`: every managed agent's registration status, or the removal. */
export async function runMcp(args: McpArgs): Promise<void> {
  if (args.dryRun && !args.remove) {
    throw new Error("--dry-run previews --remove (the status writes nothing)");
  }
  if (args.remove) {
    await runRemove(Boolean(args.dryRun));
    return;
  }
  printStatus();
}

export function registerMcpVerb({ rawProfile, verb, refuseStrayWords }: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  verb(
    HELP_GROUPS.agents,
    "mcp",
    "Run the web-search MCP server on stdio",
    "Run the copilot-env MCP server, web search through Copilot, on stdio under this profile's " +
      "credential: what the registered agents spawn. The registrations themselves are `agent mcp`.",
  )
    .requiredOption("--serve", "Run the MCP server on stdio.")
    .option("--model <id>", "The web-search model.")
    .action((opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "mcp");
      return runMcpServe({
        profile,
        model: opts.model === undefined ? undefined : String(opts.model),
      });
    });
}

/** `agent mcp`: the web-search MCP server's registration in every managed agent. */
export function registerMcpCommand(program: Command): void {
  program
    .command("mcp")
    .helpGroup(HELP_GROUPS.agents)
    .summary("Show or remove the web-search MCP wiring")
    .description(
      "Show how the copilot-env MCP server, web search through Copilot, is registered in each " +
        "managed agent's own config (a Direct default registers it while `<agent>.wire-mcp` is on), " +
        "or remove every registration and opt out. The server itself: `agent profile [<name>] mcp --serve`.",
    )
    .option(
      "--remove",
      "Unregister the server from every managed agent and opt out (<agent>.wire-mcp false).",
    )
    .option("--dry-run", "Preview --remove.")
    .action((opts: Opts) => runMcp({ remove: Boolean(opts.remove), dryRun: Boolean(opts.dryRun) }));
}
