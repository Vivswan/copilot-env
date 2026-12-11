// CLI over generateUsageTree (test/usage/generator/generator.ts); prints one JSON summary line.
// `firstDay`/`lastDay` are the UTC calendar days the tree's events span, inclusive, so a
// consumer can size `agent cost --days` (a host west of UTC allows one extra day).
import { Command, InvalidArgumentError } from "commander";
import { localDayKey } from "../../src/usage/day_key.ts";
import {
  DEFAULT_DAYS,
  DEFAULT_END,
  generateUsageTree,
} from "../../test/usage/generator/generator.ts";

interface Args {
  out: string;
  mb: number;
  seed: number;
  days: number;
  end: string;
  adversarial: boolean;
}

/** A finite number, or an integer when `integer`; anything else is the flag's refusal. */
function number(integer: boolean): (value: string) => number {
  return (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || (integer && !Number.isInteger(n))) {
      throw new InvalidArgumentError(integer ? "needs an integer" : "needs a number");
    }
    return n;
  };
}

function parseArgs(argv: string[]): Args {
  return new Command()
    .name("bun scripts/usage/fixtures.ts")
    .usage("--out DIR --mb N --seed N [--days N] [--end ISO] [--no-adversarial]")
    .description(
      [
        "Writes <DIR>/.codex/sessions/..., <DIR>/.claude/projects/..., the Antigravity brain",
        "<DIR>/.gemini/antigravity-cli/brain/..., grok's sessions <DIR>/.grok/sessions/..., and",
        "OpenCode's database <DIR>/.local/share/opencode/opencode.db, totalling about N MiB (the",
        "brain, the sessions, and the database on top, their shares), deterministic for a given",
        "seed. Point agent cost at the tree with HOME=<DIR> CODEX_HOME=<DIR>/.codex",
        "CLAUDE_CONFIG_DIR=<DIR>/.claude GROK_HOME=<DIR>/.grok",
        "OPENCODE_DB=<DIR>/.local/share/opencode/opencode.db COPILOT_API_HOME=<DIR>/.copilot-env.",
      ].join(" "),
    )
    .requiredOption("--out <dir>", "the tree's root")
    .requiredOption("--mb <n>", "the tree's size in MiB", number(false))
    .requiredOption("--seed <n>", "the generator's seed", number(true))
    .option("--days <n>", "calendar days the sessions spread over", number(true), DEFAULT_DAYS)
    .option("--end <iso>", "the instant the window ends at", DEFAULT_END)
    .option(
      "--no-adversarial",
      "plain trees: no torn tail, needles, archives, forks, repeated counts, or cross-file resumes (long in-session gaps still occur)",
    )
    .showHelpAfterError()
    .parse(argv, { from: "user" })
    .opts<Args>();
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = performance.now();
  const tree = await generateUsageTree({
    root: args.out,
    mb: args.mb,
    seed: args.seed,
    days: args.days,
    end: args.end,
    adversarial: args.adversarial,
  });
  const bytes = tree.files.reduce((sum, file) => sum + file.bytes, 0);
  console.log(
    JSON.stringify({
      root: tree.root,
      files: tree.files.length,
      bytes,
      mb: args.mb,
      seed: args.seed,
      firstDay: localDayKey(tree.firstEventMs, "UTC"),
      lastDay: localDayKey(tree.lastEventMs, "UTC"),
      seconds: Math.round((performance.now() - startedAt) / 10) / 100,
    }),
  );
}

await main();
