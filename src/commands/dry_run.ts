// The command-layer face of a dry run: runs the command's own landing on the fs seam's overlay
// (every write plans, every read sees the plan) and prints the plan on stdout: the tree diff, led
// by the writes disclosed for the processes the command would spawn. One printer for every
// `--dry-run`, so a command's preview and its real writes come from the same code path.
import { type FileChange, underDryRunMarker, withDryRun } from "../lib/fs/dry_run.ts";
import { type DisclosedWrite, renderDryRun } from "../lib/fs/dry_run_report.ts";
import { terminalWidth, wrapLine } from "../lib/terminal/wrap.ts";

/** What a handler says once its writes landed, held back until the dispatcher knows they did: a
 *  dry run prints the plan and drops the narration, so no handler carries a mode flag. */
export type Narration = () => void;

/** How a rendered diff row wraps: its first-line indent, the hang of its continuation lines, and
 *  the text after the indent. */
interface DiffRowShape {
  indent: string;
  hang: string;
  text: string;
}

/** A diff row keeps its `+`/`-` marker in the indent, so a wrapped row never sheds it onto a line
 *  of its own; an attribute row hangs under its key. */
function diffRowShape(line: string): DiffRowShape {
  const marker = /^ {2}([+-]) ?/.exec(line);
  if (marker !== null) {
    return { indent: `    ${marker[1]} `, hang: "      ", text: line.slice(marker[0].length) };
  }
  if (line.startsWith("  ")) {
    return { indent: "    ", hang: "      ", text: line.trimStart() };
  }
  return { indent: "  ", hang: "    ", text: line.trimStart() };
}

/** What a run prints under its header, as withDryRun hands it back. */
interface Plan {
  changes: readonly FileChange[];
  disclosed: readonly DisclosedWrite[];
}

function printChanges(header: string, plan: Plan): void {
  const width = terminalWidth();
  console.log(header);
  // A path or a value wider than the line is one word: wrapLine splits it at the width.
  for (const line of renderDryRun(plan.changes, plan.disclosed)) {
    const { indent, hang, text } = diffRowShape(line);
    for (const wrapped of wrapLine(text, width, indent, hang)) console.log(wrapped);
  }
}

/** The command's stderr narration still runs (the probes it needs, the lines it says); the plan is
 *  the stdout, file by file and attribute by attribute, wrapped to the terminal like every other
 *  table (an attribute row hangs under its key; a long path or value splits at the width). Every
 *  process the body spawns (a probe's agent CLI, whose auth helper is this CLI again) inherits the
 *  run's marker and lands nothing either. */
export async function runDryRun(body: () => Promise<unknown>): Promise<void> {
  const run = await underDryRunMarker(() => withDryRun(body));
  if (run.status === "failed") {
    // A body that fails partway (a probe, an agent wiring) has landed what precedes the failure in
    // the real command too, so the changes planned so far print before the failure propagates. A
    // refusal before any landing (no credential, a missing flag) has nothing to preview: the error
    // alone is the output, as in the real run.
    if (run.changes.length > 0 || run.disclosed.length > 0) {
      printChanges("DRY RUN: nothing was written. Before it failed, the command would have:", run);
    }
    throw run.error;
  }
  printChanges("DRY RUN: nothing was written. The command would:", run);
}
