// A hint that spells an agent flag the CLI no longer has (`agent profile sync --codex`, `agent init
// --claude`) parses nowhere: the wiring verbs take no agent flag since `<id>.enabled` became the
// selection. The individual assertions on repair commands match substrings, so only this census
// catches such a spelling coming back, in a literal or built from a harness id.
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { HARNESS_IDS } from "../../src/harness/harness.ts";
import { PROJECT_ROOT } from "../../src/lib/self/root.ts";
import { expect, test } from "../helpers/testing.ts";
import { tsFilesUnder } from "./tree.ts";

const SRC = join(PROJECT_ROOT, "src");

/** A wiring verb, literal (`sync --`) or built (`"sync")} --`), followed by an agent flag, literal
 *  (`--codex`) or built from a harness id (a hole naming a harness, an agent, or an id, as every
 *  such builder did): all four pairings. A mode flag built the same way (`--${mode}`) is not one. */
const FLAG = `--(?:(?:${HARNESS_IDS.join("|")})\\b|\\$\\{[^}]*(?:harness|agent|id)\\b[^}]*\\})`;
const STALE_HINT = new RegExp(
  `\\b(?:sync|init|add) ${FLAG}|"(?:sync|init|add)"\\)\\} ${FLAG}|\\$\\{sync\\} ${FLAG}`,
);

/** The lines of a file that spell a stale hint, named by path and line. */
function staleHints(file: string): string[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line, i) =>
      STALE_HINT.test(line) ? [`${relative(PROJECT_ROOT, file)}:${i + 1}: ${line.trim()}`] : [],
    );
}

test("no source line spells a wiring verb with an agent flag", () => {
  expect(tsFilesUnder(SRC).flatMap(staleHints)).toEqual([]);
  // Negative controls: the census sees both spellings, and leaves a target flag alone.
  expect("run `agent profile sync --codex` first".match(STALE_HINT)?.[0]).toBe("sync --codex");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under lint; the template is the input, not ours
  const built = '`${agentProfileVerbCommand(profile, "sync")} --${harness}`';
  expect(built.match(STALE_HINT)?.[0]).toBe(built.slice(built.indexOf('"sync'), -1));
  // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under lint; the template is the input, not ours
  const mixedFlag = "`agent profile sync --${agent}`";
  expect(mixedFlag.match(STALE_HINT)?.[0]).toBe(mixedFlag.slice("`agent profile ".length, -1));
  // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under lint; the template is the input, not ours
  const modeFlag = "`agent init --${mode}`";
  expect(modeFlag.match(STALE_HINT)).toBeNull();
  // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under lint; the template is the input, not ours
  const mixedVerb = '`${agentProfileVerbCommand(profile, "sync")} --grok`';
  expect(mixedVerb.match(STALE_HINT)?.[0]).toBe('"sync")} --grok');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under lint; the template is the input, not ours
  const heldVerb = "`${sync} --${id}`";
  expect(heldVerb.match(STALE_HINT)?.[0]).toBe(heldVerb.slice(1, -1));
  expect("agent profile set identity x --codex".match(STALE_HINT)).toBeNull();
});
