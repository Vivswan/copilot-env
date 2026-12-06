// The installed codex's version, memoized per process: the Direct User-Agent's version
// (../wiring/direct_user_agent.ts) and the key of the catalog acceptance record. A leaf: config.ts
// and catalog/file.ts both need it, so it lives below both of them.
import { spawnSync } from "node:child_process";
import { createStderrLogger, narrationMuted } from "../../lib/terminal/logger.ts";
import { resolveAgentCli } from "../cli/clis.ts";

// Warns on stderr, once per process, when codex resolves to an npm shim (sayShimNote).
const logger = createStderrLogger();

// Local-only runs (no network) that may still cold-start the CLI.
export const CODEX_VERSION_TIMEOUT_MS = 1000;

/** Any non-empty value turns the live lookups off (the installed codex's version, catalog/file.ts's probe). */
export const CI_NO_LIVE_LOOKUPS_ENV = "COPILOT_ENV_CI_NO_LIVE_LOOKUPS";

/** Off, the version reads as unavailable and the catalog probe as unverifiable. The test suite sets
 *  CI_NO_LIVE_LOOKUPS_ENV so no test depends on the machine's codex install. */
export function liveLookupsDisabled(): boolean {
  return Boolean(process.env[CI_NO_LIVE_LOOKUPS_ENV]);
}

function parseCodexVersion(output: string): string | null {
  return output.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/)?.[0] ?? null;
}

let cachedCodexVersion: string | null | undefined;
/** The command-script note still to say: a muted call (an import's preview) must not spend it. */
let unsaidShimNote: string | null = null;

function sayShimNote(): void {
  if (unsaidShimNote === null || narrationMuted()) return;
  logger.warn(`${unsaidShimNote}; the Direct User-Agent carries the fallback version meanwhile.`);
  unsaidShimNote = null;
}

/** The installed CLI's version: the Direct User-Agent's version (codexUserAgent), and the key of
 *  the catalog acceptance record (judgeCatalog), since the probe asks THAT codex to parse the
 *  file. Memoized per process, so one run spawns once, a failure included. */
export function installedCodexVersion(): string | null {
  if (liveLookupsDisabled()) return null;
  if (cachedCodexVersion === undefined) {
    const codex = resolveAgentCli("codex");
    if (codex.kind === "found") {
      const result = spawnSync(codex.path, ["--version"], {
        encoding: "utf8",
        timeout: CODEX_VERSION_TIMEOUT_MS,
        windowsHide: true,
      });
      cachedCodexVersion =
        result.error || result.status !== 0
          ? null
          : parseCodexVersion(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    } else {
      if (codex.kind === "command-script") unsaidShimNote = codex.note;
      cachedCodexVersion = null;
    }
  }
  sayShimNote();
  return cachedCodexVersion;
}

/** Test seam: the next resolve spawns again (a fixture just changed PATH or the seam). */
export function resetCodexVersionMemo(): void {
  cachedCodexVersion = undefined;
  unsaidShimNote = null;
}
