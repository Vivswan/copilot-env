// What every command file shares at the Commander boundary: the option bag, the one `--dry-run`
// wording, the value lists in the help, and the question a destructive command asks first.
import { prompt } from "../lib/terminal/prompt.ts";

export type Opts = Record<string, unknown>;

/** The one wording of `--dry-run` on every writing command (the plan is src/commands/dry_run.ts). */
export const DRY_RUN_HELP = "Show what would change and write nothing.";

/** The help groups in the order `agent --help` prints them; each is a folder of src/commands. */
export const HELP_GROUPS = {
  wire: "Wire:",
  auth: "Auth:",
  run: "Run:",
  look: "Look:",
  settings: "Settings:",
  agents: "Agents:",
  maintain: "Maintain:",
} as const;

export type HelpGroup = (typeof HELP_GROUPS)[keyof typeof HELP_GROUPS];

/** Commander indents every row to the description column as long as none starts with whitespace
 *  (that would make it print the text verbatim). */
export function valueList(lead: string, values: readonly (readonly [string, string])[]): string {
  const column = Math.max(...values.map(([name]) => name.length)) + 3;
  return [lead, ...values.map(([name, what]) => `${name.padEnd(column)}${what}`)].join("\n");
}

/** `del` and `uninstall` always ask, `add` only before a mode change, a settings import before it
 *  lands. `flag` (`--yes`, or the import's `--force`) answers it, and `--dry-run` writes nothing so
 *  it asks nothing; a script with neither is refused before anything runs. Returns the answer:
 *  true when nothing need be asked or the user said yes; each caller owns its own decline. */
export async function confirmOrRefuse(
  question: string,
  opts: { yes?: unknown; dryRun?: unknown },
  what: string,
  flag = "--yes",
): Promise<boolean> {
  if (opts.yes || opts.dryRun) return true;
  if (!process.stdin.isTTY) {
    throw new Error(`not a terminal - pass ${flag} to ${what} non-interactively`);
  }
  const confirmed = await prompt(question, { type: "confirm", initial: false });
  return confirmed === true;
}
