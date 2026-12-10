// A harness's rendering: the file copilot-env stores for a profile under its own root home (agy's
// gateway environment, grok's credential), read back three-way by `agent profile env`, the start,
// and health with no request and no resolve; and the picker verdict every one of those paths takes
// once, for a harness whose model list copilot-env renders.
import { dirname } from "node:path";
import type * as v from "valibot";
import { safeParse } from "valibot";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import * as fs from "../../lib/fs/facade.ts";
import { type WriteKind, writeReportLine } from "../../lib/fs/report_write.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { parseJsonRecord, stableStringify } from "../../lib/text/json.ts";
import type { Profile } from "../../store/profile.ts";
import { credentialRefusalRemedy, type DirectIdentityRefusal } from "./direct.ts";

// Narration goes to stderr; a command's stdout is its report's or the shell's to eval.
const logger = createStderrLogger();

/** The rendering file three-way, as the inspectors and the readers classify it. */
export type RenderingRead<T> =
  | { kind: "env"; env: T }
  | { kind: "absent" }
  | { kind: "malformed" }
  | { kind: "unreadable" };

/** A read that is not a rendering of `schema` is malformed, an unreadable file stays unreadable:
 *  the inspectors keep the two apart, and neither is ever "absent". */
export function parseRendering<T>(
  read: TextReadResult,
  schema: v.GenericSchema<unknown, T>,
): RenderingRead<T> {
  if (read.kind === "unreadable") return { kind: "unreadable" };
  if (read.kind === "absent") return { kind: "absent" };
  const doc = parseJsonRecord(read.text);
  if (doc === null) return { kind: "malformed" };
  const parsed = safeParse(schema, doc);
  return parsed.success ? { kind: "env", env: parsed.output } : { kind: "malformed" };
}

/** The rendering at `path`, read through the facade (a dry run's plan answers). */
export function readRendering<T>(
  path: string,
  schema: v.GenericSchema<unknown, T>,
): RenderingRead<T> {
  return parseRendering(fs.readTextResult(path), schema);
}

/** Owner-only, as the store files are: a credential value sits in it; `secretKeys` names the
 *  keys a dry run prints redacted. */
export function writeRendering(
  path: string,
  env: Record<string, unknown>,
  secretKeys: readonly string[],
): void {
  fs.mkdir(dirname(path));
  fs.writeText(path, `${JSON.stringify(env, null, 2)}\n`, { mode: 0o600, secretKeys });
}

/** The rendering sits inside copilot-env's own home, which the write ledger keeps quiet, so the
 *  write owner names it: what the user asked to render (init, add, sync) is said, created or
 *  rewritten or unchanged, under the agent's heading. A dry run's plan names it instead, and the
 *  launcher's reuse of a stored rendering says nothing before the start it precedes (the owner
 *  calls this on a refresh alone). */
export function reportRendering<T extends Record<string, unknown>>(
  previous: RenderingRead<T>,
  next: T,
  file: { path: string; label: string; mode: string },
): void {
  if (fs.dryRunActive()) return;
  let verdict: WriteKind = "rewritten";
  if (previous.kind === "absent") verdict = "created";
  else if (previous.kind === "env" && stableStringify(previous.env) === stableStringify(next)) {
    verdict = "unchanged";
  }
  logger.log(`  ${writeReportLine(verdict, file.path, `${file.label} env, ${file.mode} mode`)}`);
}

/** A rendering's picker, decided ONCE for every path that hands the CLI a rendering (the start,
 *  the live probe, `agent profile env`, the health row, `--check`): ready with its ids, or empty
 *  with the fetch that fills it and the key that names it. */
export type PickerReadiness =
  | { kind: "ready"; models: string[] }
  | { kind: "empty"; line: string; repair: string; alternative: string };

/** The harness's own words for an empty picker: its label, what the CLI then does, the sync that
 *  fills the picker, and the key that names it. */
export interface PickerWords {
  label: string;
  evidence: string;
  repair: string;
  alternative: string;
}

export function pickerReadiness(models: readonly string[], words: PickerWords): PickerReadiness {
  if (models.length > 0) return { kind: "ready", models: [...models] };
  return {
    kind: "empty",
    line: `the ${words.label} picker is empty: ${words.evidence}; run \`${words.repair}\``,
    repair: words.repair,
    alternative: words.alternative,
  };
}

/** What a write's pass met, for the line it says (unfilledPickerLine). */
export interface PickerPass {
  /** An explicit pass; the quiet reuse says nothing of a picker said at its own write. */
  refresh: boolean;

  /** The refusal the identity resolution met, or null. */
  refusal: DirectIdentityRefusal | null;

  /** The profile and the harness's sync, which the credential refusal's remedy names. */
  profile: Profile;

  /** The harness's own re-render command (`agent profile [<name>] sync --<id>`). */
  sync: string;
}

/** The line a write says for a picker it could not fill, once per write: the credential refusal
 *  with its remedy (nothing was fetched), the identity refusal (the catalog was never asked),
 *  else the empty picker on an explicit pass (the quiet reuse re-renders a picker said at its
 *  own write, and the start that asks for it refuses with the same repair); null when nothing is
 *  due. */
export function unfilledPickerLine(picker: PickerReadiness, pass: PickerPass): string | null {
  if (pass.refusal?.kind === "credential") {
    return `${pass.refusal.reason}; run ${credentialRefusalRemedy(pass.profile, pass.sync)}.`;
  }
  if (pass.refusal !== null) return `${pass.refusal.reason}.`;
  if (picker.kind === "empty" && pass.refresh) return `${picker.line}.`;
  return null;
}
