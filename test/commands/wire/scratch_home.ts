// A scratch HOME a CLI child owns entirely, and the twin-home comparison that proves an alias is
// one code path with its verb: two spellings run in two such homes must leave the same exit
// code, output, and files, each home's own path folded to one token.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { canonicalPath } from "../../../src/lib/fs/canonical_path.ts";
import { foldPath } from "../../../src/lib/fs/report_write.ts";
import { agentHomeEnv } from "../../helpers/env.ts";
import { runCli } from "../../helpers/run.ts";
import { expect, tempDir } from "../../helpers/testing.ts";

export interface ScratchHome {
  home: string;
  env: Record<string, string>;
}

export interface Observation {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Its data home, both agent homes, and a port pin that keeps a real proxy on 4141 out of the
 *  picture. `port` is one the caller probed and released (freePort in test/helpers/net.ts): files
 *  run as concurrent processes, and two homes pinning one literal port made their daemons collide. */
export function scratchHome(prefix: string, port: number): ScratchHome {
  const home = tempDir(prefix);
  writeFileSync(join(home, "state.json"), JSON.stringify({ global: { "daemon.port": port } }));
  return {
    home,
    env: {
      ...process.env,
      CONSOLA_LEVEL: "5",
      NO_COLOR: "1",
      ...agentHomeEnv(home),
    },
  };
}

/** What the outside sees of one spelling. */
export function observe(args: string[], scratch: ScratchHome): Observation {
  return runCli(args, { env: scratch.env });
}

/** The picker every seeded home names by key (`antigravity.models`), so its rendering exports. */
export const SEEDED_AGY_MODELS = "claude-haiku-5.5";

/** grok's picker by key (`grok.models`), for the same reason: no scratch home reaches Copilot. */
export const SEEDED_GROK_MODELS = "claude-haiku-5.5";

/** A proxy default and a proxy profile `work`, each with a stored token. */
export function seedProxyProfiles(scratch: ScratchHome): void {
  // The picker by key: the wiring would fetch Copilot's catalog, which no scratch home reaches,
  // and an empty picker exports nothing, so the rendering's shape could not be pinned.
  for (const args of [
    ["config", "set", "antigravity.models", SEEDED_AGY_MODELS],
    ["config", "set", "grok.models", SEEDED_GROK_MODELS],
    ["auth", "--set", "ghu_test"],
    ["init", "--proxy"],
    ["profile", "work", "add", "--proxy", "--no-auth"],
    ["profile", "work", "auth", "--set", "ghu_work"],
  ]) {
    expect(observe(args, scratch).exitCode, args.join(" ")).toBe(0);
  }
}

/** The home as the shell prints it and as JSON spells it (on Windows a JSON file doubles the
 *  backslashes, so the raw spelling alone left every stored path unfolded there), each only as a
 *  whole path component: `C:\\Users\\u` must not fold the head of `C:\\Users\\user`. */
function foldHome(home: string, text: string): string {
  let out = text;
  // As given, as the platform compares it, and as a ledger claim spells it (realpath'd, then
  // folded: a short 8.3 segment expanded and lower-cased on Windows), each raw and JSON-escaped.
  // Longest first: on macOS the given home is a suffix of its real path (`/var` under `/private`).
  const spellings = [...new Set([home, foldPath(home), canonicalPath(home)])]
    .sort((a, b) => b.length - a.length)
    .flatMap((spelling) => [spelling, JSON.stringify(spelling).slice(1, -1)]);
  for (const spelling of spellings) {
    out = out.replace(new RegExp(`${RegExp.escape(spelling)}(?=[\\\\/]|$|["'\\s])`, "g"), "<HOME>");
  }
  return out;
}

/** The daemon's API key is minted at random per home (config.json's `apiKeys`, the Antigravity
 *  rendering's value), so twin homes agree on everything but its bytes. */
function foldKeys(text: string): string {
  return text.replaceAll(/\b[0-9a-f]{64}\b/g, "<minted-key>");
}

/** Every file under `home` by relative path with its content, the home folded, so two homes
 *  compare equal when the same files were written with the same content. */
export function treeContents(home: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.set(relative(home, path), foldKeys(foldHome(home, readFileSync(path, "utf8"))));
    }
  };
  walk(home);
  return out;
}

/** Two spellings in twin homes: same exit code, same stdout, same stderr, same files. Returns the
 *  first observation so the caller can prove the pair did the thing (identical failures would pass
 *  the equality alone). */
export function expectIdentical(
  a: { args: string[]; scratch: ScratchHome },
  b: { args: string[]; scratch: ScratchHome },
): Observation {
  const label = `${a.args.join(" ")}  ==  ${b.args.join(" ")}`;
  const seenA = observe(a.args, a.scratch);
  const seenB = observe(b.args, b.scratch);
  expect(seenB.exitCode, label).toBe(seenA.exitCode);
  expect(foldHome(b.scratch.home, seenB.stdout), label).toBe(
    foldHome(a.scratch.home, seenA.stdout),
  );
  expect(foldHome(b.scratch.home, seenB.stderr), label).toBe(
    foldHome(a.scratch.home, seenA.stderr),
  );
  expect([...treeContents(b.scratch.home).entries()], label).toEqual([
    ...treeContents(a.scratch.home).entries(),
  ]);
  return seenA;
}
