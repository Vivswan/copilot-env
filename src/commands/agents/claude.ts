// `agent profile [<name>] mcp`: the copilot-env MCP server (Claude Code's web search through
// Copilot): its machine-wide registration's status, the server itself on stdio, or its removal
// (src/harness/claude/mcp_registration.ts).
import type { Command } from "commander";
import {
  claudeJsonPath,
  inspectMcpRegistration,
  landClaudeMcpRemoval,
  type McpRegistrationStatus,
} from "../../harness/claude/mcp_registration.ts";
import { colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { scannable } from "../../lib/terminal/message.ts";
import { keyValueLine } from "../../lib/terminal/wrap.ts";
import { runMcpServer } from "../../mcp/server.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { type Profile, parseProfileFlag } from "../../store/profile.ts";
import { runDryRun } from "../dry_run.ts";
import type { Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

const logger = createStderrLogger();

interface McpArgs {
  serve?: boolean;
  remove?: boolean;
  profile?: string;
  model?: string;
  dryRun?: boolean;
}

type McpAction =
  | { kind: "status" }
  | { kind: "serve"; profile: Profile; model?: string }
  | { kind: "remove"; dryRun: boolean };

/** `--remove` takes the machine-global wiring down, so a profile name or a model is a mistake. */
function parseMcpRemove(args: McpArgs): McpAction {
  if (args.profile !== undefined) {
    throw new Error(
      "--remove takes no profile name: it removes the machine-global Claude wiring " +
        "(`agent profile mcp --remove`)",
    );
  }
  if (args.model !== undefined) {
    throw new Error("--remove takes no --model (it removes the machine-global Claude wiring)");
  }
  return { kind: "remove", dryRun: Boolean(args.dryRun) };
}

function parseMcpServe(args: McpArgs): McpAction {
  const name: Profile = parseProfileFlag(args.profile);
  const model = args.model?.trim() ?? "";
  if (args.model !== undefined && model === "") {
    throw new Error("--model expects a non-empty model id");
  }
  return {
    kind: "serve",
    profile: name,
    model: model === "" ? undefined : model,
  };
}

function parseMcpAction(args: McpArgs): McpAction {
  if (args.serve && args.remove) {
    throw new Error("--serve and --remove are mutually exclusive");
  }
  if (args.dryRun && !args.remove) {
    throw new Error("--dry-run previews --remove (status and --serve write nothing)");
  }
  if (args.remove) return parseMcpRemove(args);
  if (args.serve) return parseMcpServe(args);
  if (args.profile !== undefined || args.model !== undefined) {
    throw new Error(
      "a profile name and --model apply to --serve (the stdio server); bare `agent profile " +
        "mcp` prints the machine-global status",
    );
  }
  return { kind: "status" };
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
    "agent profile mcp --remove  unregister from Claude Code and opt out (claude.wire-mcp false)",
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

export async function runMcp(args: McpArgs): Promise<void> {
  const action = parseMcpAction(args);
  if (action.kind === "status") {
    printStatus();
    return;
  }
  if (action.kind === "serve") {
    await runMcpServer({ profile: action.profile, model: action.model });
    return;
  }
  await runRemove(action.dryRun);
}

function addMcpOptions(cmd: Command): Command {
  return cmd
    .option("--serve", "Run the MCP server on stdio.")
    .option("--remove", "Unregister the server (no profile name).")
    .option("--model <id>", "Web-search model for --serve.")
    .option("--dry-run", "Preview --remove.");
}

function mcpAction(opts: Opts, profile: string | undefined): Promise<void> {
  return runMcp({
    serve: Boolean(opts.serve),
    remove: Boolean(opts.remove),
    profile,
    model: opts.model === undefined ? undefined : String(opts.model),
    dryRun: Boolean(opts.dryRun),
  });
}

export function registerMcpVerb({ rawProfile, verb, refuseStrayWords }: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  addMcpOptions(
    verb(
      "mcp",
      "Show or run the web-search MCP server",
      "Show how the copilot-env MCP server, Claude Code's web search through Copilot, is " +
        "wired; run it, or remove it. The registration is machine-wide.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "mcp");
    return mcpAction(opts, profile);
  });
}
