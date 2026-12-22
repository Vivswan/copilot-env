// Every mention of a config key must be the registry's spelling. Three ways a stale name slips in
// after a rename, all caught here rather than by a reader:
//   an `agent config set|unset|get <key>` or `agent profile [<name>] set|unset|get <key>` hint
//     spelled by hand -> must go through configSetCommand / configDelCommand / configGetCommand (typed key)
//   a dotted key named bare in a string ("(daemon.auto-start on)")   -> must be a registry key
//   a retired spelling cited anywhere, comments included             -> the migration's table says which
// The registry file owns the descriptions, so it is exempt from the string scans.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { PROJECT_ROOT } from "../../src/lib/self/root.ts";
import { PREFERENCE_RENAMES } from "../../src/migrations/4.0.9.ts";
import { CONFIG_REGISTRY } from "../../src/store/config_registry.ts";
import { expect, test } from "../helpers/testing.ts";
import { tsFilesUnder as sourceFiles } from "./tree.ts";

/** The scanned tree: every string literal under it is read, bar the registry's own file and import specifiers. */
const SRC = join(PROJECT_ROOT, "src");

/** Owns the key descriptions, so the string scans skip it. */
const REGISTRY_FILE = join(SRC, "store", "config_registry.ts");

/** Non-keys under a key group's prefix (file names, health check ids); a new key never lands here, a new name does. */
const NOT_KEYS = new Set([
  "daemon.lock",
  "update.lock",
  "claude.ai",
  "claude.json",
  "claude.exe",
  "codex.exe",
  "grok.exe",
  "grok.exe.old",
  "grok.fish",
  "opencode.exe",
  "opencode.json",
  "opencode.jsonc",
  "opencode.db",
  "opencode.log",
  "opencode.log.trim",
  "probe.key",
  "antigravity.mcp",
  "claude.mcp",
  "codex.mcp",
  "grok.mcp",
  "opencode.mcp",
  "claude.live",
  "codex.live",
  "proxy.package",
  "proxy.resolved",
]);

/** The string and template literals of a file, `${...}` holes removed, full-line comments and
 *  import/export specifiers (module paths such as `./daemon.ts`) dropped. */
function stringLiterals(source: string): string[] {
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .filter((line) => !/^\s*(import|export)\b.*\bfrom\s+["']/.test(line))
    .filter((line) => !/^\s*\}\s*from\s+["']/.test(line))
    .join("\n");
  const literals = code.match(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? [];
  return literals.map((lit) => lit.slice(1, -1).replace(/\$\{[^}]*\}/g, " "));
}

/** Every registered key; a dotted token in neither this nor NOT_KEYS is an offence. */
const KEYS: ReadonlySet<string> = new Set(CONFIG_REGISTRY.map((def) => def.key));

/** The prefixes before the first dot of the dotted keys; an undotted key such as `identity` yields none. */
const GROUPS = [...new Set(CONFIG_REGISTRY.map((def) => def.key.split(".")[0]))].filter((group) =>
  CONFIG_REGISTRY.some((def) => def.key.startsWith(`${group}.`)),
);

/** A dotted token under a known group, as a key cited bare in a string; one right after a `/` is a URL's host, not a key. */
const DOTTED_KEY_SHAPE = new RegExp(
  `(?<![/.])\\b(?:${GROUPS.join("|")})\\.[a-z][a-z-]*(?:\\.[a-z][a-z-]*)*\\b`,
  "g",
);

/** `agent config [set|unset|get] <key> ...` or `agent profile [<name>] set|unset|get <key> ...`, hand-spelled. */
const HAND_SPELLED_HINT =
  /agent (?:config (?:(?:set|unset|get) )?|profile(?: (?:[a-z0-9][a-z0-9-]*|<name>|\[<name>\]))? +(?:set|unset|get) )(?!<|(?:set|unset|get)\b)[a-z][a-z0-9.-]*/g;

/** "the <key> config key", "`<key>` config key", or a dotted/dashed "<key> config key". */
const KEY_MENTION = /(?:(?:the |`)([a-z][a-z0-9.-]*)`?|([a-z0-9]+(?:[.-][a-z0-9]+)+)) config key/g;

/** The offences in one string literal of the file at `where`. */
function literalOffences(where: string, literal: string): string[] {
  const offences: string[] = [];
  // In HAND_SPELLED_HINT a `<placeholder>`, a bare verb, or a verb menu (`set|unset|get`) is not a
  // key, and the profile name may be a template hole (blanked to a space by stringLiterals) or the
  // documented `<name>` / `[<name>]` placeholder, so any run of spaces precedes the verb.
  for (const hint of literal.match(HAND_SPELLED_HINT) ?? []) {
    offences.push(`${where}: hand-spelled hint \`${hint}\` (use configSetCommand and friends)`);
  }
  for (const token of literal.match(DOTTED_KEY_SHAPE) ?? []) {
    if (KEYS.has(token) || NOT_KEYS.has(token)) continue;
    offences.push(`${where}: \`${token}\` is not a registry key`);
  }
  for (const mention of literal.matchAll(KEY_MENTION)) {
    const token = mention[1] ?? mention[2] ?? "";
    if (KEYS.has(token)) continue;
    offences.push(`${where}: "${token} config key" names no registry key`);
  }
  return offences;
}

/** Every hand-spelled hint or unknown key a source file's string literals carry, naming the file. */
function keySpellingOffences(file: string): string[] {
  const where = relative(PROJECT_ROOT, file);
  return stringLiterals(readFileSync(file, "utf8")).flatMap((literal) =>
    literalOffences(where, literal),
  );
}

test("no source string spells an `agent config` hint by hand or names a dotted key the registry lacks", () => {
  const scanned = sourceFiles(SRC).filter((file) => file !== REGISTRY_FILE);
  expect(scanned.flatMap(keySpellingOffences)).toEqual([]);
  // Negative controls: the scan sees what it is meant to see.
  expect(
    stringLiterals('x("agent config set daemon.port 4242")').join("").match(HAND_SPELLED_HINT),
  ).toEqual(["agent config set daemon.port"]);
  expect(
    '"agent profile work set identity copilot-developer-cli"'.match(HAND_SPELLED_HINT),
  ).toEqual(["agent profile work set identity"]);
  expect('"agent profile 2work set identity auto"'.match(HAND_SPELLED_HINT)).toEqual([
    "agent profile 2work set identity",
  ]);
  expect('"agent profile [<name>] set identity auto"'.match(HAND_SPELLED_HINT)).toEqual([
    "agent profile [<name>] set identity",
  ]);
  expect('"agent profile <name> unset identity"'.match(HAND_SPELLED_HINT)).toEqual([
    "agent profile <name> unset identity",
  ]);
  expect(
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under lint; the template is the input, not ours
    stringLiterals("w(`agent profile ${profile} set identity auto`)")
      .join("")
      .match(HAND_SPELLED_HINT),
  ).toEqual(["agent profile   set identity"]);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under lint; the template is the input, not ours
  expect(stringLiterals("y(`(${key} on)`)").join("").match(DOTTED_KEY_SHAPE)).toBeNull();
  expect(stringLiterals('z("(daemon.auto-stop on)")').join("").match(DOTTED_KEY_SHAPE)).toEqual([
    "daemon.auto-stop",
  ]);
  expect(KEYS.has("daemon.auto-stop")).toBe(false);
  expect('"https://antigravity.google/cli/install.sh"'.match(DOTTED_KEY_SHAPE)).toBeNull();
  expect('"pinned via `agent config integration-id`"'.match(HAND_SPELLED_HINT)).toEqual([
    "agent config integration-id",
  ]);
  expect('"usage: agent config set <key> <value>"'.match(HAND_SPELLED_HINT)).toBeNull();
  expect(
    '"agent profile [<name>] set|unset|get; agent config get"'.match(HAND_SPELLED_HINT),
  ).toBeNull();
  expect('"agent profile work add --proxy"'.match(HAND_SPELLED_HINT)).toBeNull();
  expect(
    [...'"the `launchers` config key"'.matchAll(KEY_MENTION)].map((m) => m[1] ?? m[2]),
  ).toEqual(["launchers"]);
  expect([...'"unknown config key"'.matchAll(KEY_MENTION)]).toEqual([]);
});

/** Every file under src/ except src/migrations/, the one directory where the old spellings live. */
function everyFile(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (path !== join(SRC, "migrations")) out.push(...everyFile(path));
    } else out.push(path);
  }
  return out;
}

/** The 4.0.9 migration's old spellings, from its table; one it kept (`passthrough`, `static-key`) is not old. */
const OLD_KEY_NAMES = PREFERENCE_RENAMES.filter(([, cli, key]) => cli !== key).map(
  ([, cli]) => cli,
);

/** A retired key in backticks, alone or with one value word, escaped or not, or after a --set/--del/--get flag. */
const OLD_KEY_CITATION = new RegExp(
  `\\\\?\`(?:${OLD_KEY_NAMES.map(RegExp.escape).join("|")})( [\\w-]+)?\\\\?\`` +
    `|--(?:set|del|get) (?:${OLD_KEY_NAMES.map(RegExp.escape).join("|")})\\b`,
  "g",
);

test("no source file, comments included, cites a config key by a spelling the 4.0.9 migration retired", () => {
  const offences: string[] = [];
  for (const file of everyFile(SRC)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      for (const hit of line.match(OLD_KEY_CITATION) ?? []) {
        offences.push(`${relative(PROJECT_ROOT, file)}:${i + 1}: ${hit} is a retired spelling`);
      }
    });
  }
  expect(offences).toEqual([]);
  // Negative controls: the citation shapes are seen (`` `codex-host` ``, `` `claude-desktop false` ``, the
  // backticks escaped inside a template literal or not, `--set codex-host true` even when the hint wraps
  // onto a comment's next line), a template literal's own opening backtick (`` `port ${n} is busy` ``:
  // `${` is no word) and a dotted or flag spelling are not, and the list really comes from the
  // migration's table.
  expect("the `codex-host` key".match(OLD_KEY_CITATION)).toEqual(["`codex-host`"]);
  expect(" *  --set update-cooldown N` takes effect".match(OLD_KEY_CITATION)).toEqual([
    "--set update-cooldown",
  ]);
  expect(
    "run `agent config --set update.cooldown 3` or pass `--port`".match(OLD_KEY_CITATION),
  ).toBeNull();
  expect("busy (\\`strict-port\\`); free it".match(OLD_KEY_CITATION)).toEqual([
    "\\`strict-port\\`",
  ]);
  expect("the `claude-desktop false` sweep".match(OLD_KEY_CITATION)).toEqual([
    "`claude-desktop false`",
  ]);
  expect(
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a message quoted as source text under lint
    "`port ${def} is busy (`daemon.strict-port`); pass `--port`".match(OLD_KEY_CITATION),
  ).toBeNull();
  expect(OLD_KEY_NAMES).toContain("integration-id");
  expect(OLD_KEY_NAMES).not.toContain("passthrough");
});
