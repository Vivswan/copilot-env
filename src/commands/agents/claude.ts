// `agent claude mcp [--remove]`: the copilot-env MCP server's machine-wide registration in Claude
// Code (its status, or its removal; src/harness/claude/mcp_registration.ts), and
// `agent profile [<name>] mcp --serve`: the server itself on stdio, what the registration spawns.
import type { Command } from "commander";
import {
  claudeJsonPath,
  inspectMcpRegistration,
  landClaudeMcpRemoval,
  type McpRegistrationStatus,
} from "../../harness/claude/mcp_registration.ts";
import { harnessEnabled, harnessOffError } from "../../harness/registry.ts";
import { colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { scannable } from "../../lib/terminal/message.ts";
import { keyValueLine } from "../../lib/terminal/wrap.ts";
import { runMcpServer } from "../../mcp/server.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { type Profile, parseProfileFlag } from "../../store/profile.ts";
import { runDryRun } from "../dry_run.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

const logger = createStderrLogger();

interface ServeArgs {
  /** The credential the server answers with; unset is the default profile. */
  profile?: string;

  /** The web-search model; unset follows the `proxy.message-websearch-model` key. */
  model?: string;
}

interface ClaudeMcpArgs {
  /** Unregister the server from Claude Code and opt out (`claude.wire-mcp false`). */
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

const STATUS_LINES: Record<McpRegistrationStatus, string> = {
  absent: "not registered",
  "ours-current": "registered (current)",
  "ours-stale": "registered by an older or moved copilot-env (a direct rewire upgrades it)",
  foreign: "a 'copilot-env' entry that is not ours (left alone)",
};

function printStatus(): void {
  const { path, status } = inspectMcpRegistration();
  const line = status === "unreadable" ? `could not read ${path}` : STATUS_LINES[status];
  logger.log(keyValueLine("Claude registration", line));
  logger.log(`  (${path})`);
  // One accessor, so value and provenance come from the same config read.
  const wireMcp = new CopilotEnvConfig().wireMcpResolved();
  logger.log(keyValueLine("claude.wire-mcp", `${wireMcp.value} (${wireMcp.source})`));
  logger.log("");
  logger.log(
    "agent profile mcp --serve   run the MCP stdio server (what registered clients spawn)",
  );
  logger.log(
    "agent claude mcp --remove   unregister from Claude Code and opt out (claude.wire-mcp false)",
  );
  logger.log("rewire: `agent init --direct` or `agent init`");
}

async function runRemove(dryRun: boolean): Promise<void> {
  if (dryRun) {
    await runDryRun(() => Promise.resolve(landClaudeMcpRemoval()));
    return;
  }
  if (landClaudeMcpRemoval()) {
    logger.log(
      scannable({
        headline: "Removed the copilot-env MCP registration.",
        evidence: [
          "managed WebSearch deny removed with it from the copilot-env-managed settings.json",
          "`claude.wire-mcp false` stored, direct rewires opted out",
        ],
      }),
    );
  } else {
    const { cyan } = paintFor(colorEnabled());
    logger.warn(
      scannable({
        headline: `the '${cyan("copilot-env")}' entry in ${cyan(claudeJsonPath())} was not removed.`,
        evidence: ["`claude.wire-mcp false` stored", "not ours, or the file unwritable"],
        lead: "Fix:",
        actions: [["remove the entry by hand", "if it is not wanted"]],
      }),
    );
  }
}

/** `agent profile [<name>] mcp --serve`: the stdio server on this profile's credential. */
async function runMcpServe(args: ServeArgs): Promise<void> {
  const { profile, model } = parseServe(args);
  await runMcpServer({ profile, model });
}

/** `agent claude mcp`: the machine-wide registration's status, or its removal. */
export async function runClaudeMcp(args: ClaudeMcpArgs): Promise<void> {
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
    "Run the copilot-env MCP server, Claude Code's web search through Copilot, on stdio under " +
      "this profile's credential: what the registered clients spawn. The machine-wide " +
      "registration is `agent claude mcp`.",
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

/** `agent claude`: what copilot-env manages machine-wide for Claude Code. */
export function registerClaudeCommand(program: Command): void {
  const claude = program
    .command("claude")
    .helpGroup(HELP_GROUPS.agents)
    .summary("Claude Code: the web-search MCP server's wiring")
    .description(
      "What copilot-env manages machine-wide for Claude Code: the copilot-env MCP server's " +
        "registration (`claude mcp`). A profile's wiring is `agent profile [<name>] <verb>`.",
    );
  claude
    .command("mcp")
    .summary("Show the MCP server's wiring, or remove it")
    .description(
      "Show how the copilot-env MCP server, Claude Code's web search through Copilot, is " +
        "registered in Claude Code (machine-wide), or remove the registration and opt out. " +
        "The server itself: `agent profile [<name>] mcp --serve`.",
    )
    .option("--remove", "Unregister the server and opt out (claude.wire-mcp false).")
    .option("--dry-run", "Preview --remove.")
    .action((opts: Opts) => {
      // Off, Claude Code's files stay as they are, the registration included.
      if (!harnessEnabled("claude")) throw harnessOffError("claude");
      return runClaudeMcp({ remove: Boolean(opts.remove), dryRun: Boolean(opts.dryRun) });
    });
}
