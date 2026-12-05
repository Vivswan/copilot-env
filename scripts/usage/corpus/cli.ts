// Arguments, the usage contract, the label-only runtime log, and the ledger of every file the
// driver writes or removes (reported in the summary line).
import { writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { Command } from "commander";

interface Args {
  out: string;
  real: boolean;
}

const program = new Command()
  .name("bun run usage:corpus")
  .usage("--out <dir> [--real]")
  .description(
    [
      "Runs the installed claude and codex CLIs (both required) through five scripted turns each",
      "against the fake inference backend, under a throwaway HOME kept at <dir>/home, then writes",
      "scrubbed copies to <dir>/claude/projects and <dir>/codex/sessions. The last stdout line is",
      'one JSON object with at least {"files":N,"lines":N,"usageLines":{"claude":N,"codex":N}};',
      "everything else goes to stderr (bun's own run banner included; 'bun run --silent' drops it).",
      "<dir> must not exist yet or must be empty.",
    ].join(" "),
  )
  .requiredOption("--out <dir>", "the corpus root; absent, or an empty directory")
  .option(
    "--real",
    "skip the fake and use the credentials the environment already has: it SPENDS REAL TOKENS",
  )
  .showHelpAfterError();

/** The driver's own refusals: commander prints the message, then the help, and exits 2. */
export function die(message: string): never {
  return program.error(`usage_corpus: ${message}`, { exitCode: 2 });
}

export function parseArgs(argv: string[]): Args {
  const opts = program.parse(argv, { from: "user" }).opts<{ out: string; real?: boolean }>();
  // Absolute: the children run with cwd inside it and would resolve a relative HOME there.
  return { out: resolve(opts.out), real: opts.real === true };
}

/** Labels only: no paths, prompts, ids or child output ever reach the runtime log. */
export function log(label: string): void {
  console.error(`[usage-corpus] ${label}`);
}

/** Every file this driver writes or removes, `<out>`-relative, reported in the summary line. */
export const ledger = { written: [] as string[], removed: [] as string[], out: "" };

export function writeFile(path: string, data: string | Uint8Array): void {
  writeFileSync(path, data);
  ledger.written.push(relative(ledger.out, path).replaceAll("\\", "/"));
}
