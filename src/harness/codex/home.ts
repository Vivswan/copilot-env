// The Codex home derivation (the `codex.home` root, the per-host farm under it, else ~/.codex): the
// one precedence every write, `agent profile check --codex`, `agent profile env`, and the launch
// pin agree on, and the farm derivation (withCodexHostFarm) around the default write.
import * as path from "node:path";
import { isEnoentOrNotdir } from "../../lib/fs/errno.ts";
import * as fs from "../../lib/fs/facade.ts";
import { colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import { createStderrLogger, narrationMuted } from "../../lib/terminal/logger.ts";
import { rethrown, scannable } from "../../lib/terminal/message.ts";
import { isRecord } from "../../lib/text/json.ts";
import { CopilotEnvRunState } from "../../proxy/run_state.ts";
import type { CodexHomePrefs } from "../../store/config_registry.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import type { ManagedEnvValue } from "../harness.ts";
import {
  buildCodexSymlinkFarm,
  codexHomePrefsOrDerived,
  codexHostDriftFrom,
  codexHostDriftLine,
  codexHostFarm,
  getHostLocalCodexHome,
  planCodexHostFarm,
} from "./host_farm.ts";
import { codexFarmHostsDir, defaultCodexHome, plainCodexHome } from "./paths.ts";

const logger = createStderrLogger();

// The inherited CODEX_HOME is OUR farm export (never a user's choice, so `agent profile env` may clear it).
// Exact spelling on purpose: a trailing-slash variant is not ours. Never on Windows: no farm is
// built there, so a farm-shaped export is a shared home of the user's own.
function isManagedFarmExport(
  envHome: string | undefined,
  prefs: CodexHomePrefs = codexHomePrefsOrDerived(),
): boolean {
  if (process.platform === "win32") return false;
  return Boolean(envHome && envHome === getHostLocalCodexHome(prefs.explicit));
}

/** The home every Codex write, `agent profile check --codex`, `agent profile env`, and the launch pin agree on, plus
 *  the one note the writer, `--check`, and the launcher print (the other readers stay silent). A
 *  stale export is an rc file, or a shell whose `agent profile env` was never refreshed; with
 *  neither key set the export IS the home, so it is never stale. */
interface CodexHomeResolution {
  /** What `by` decided; on "default", $CODEX_HOME unless it is our own farm export, else ~/.codex. */
  home: string;

  /** What decided the home; the note's wording follows it, and the default convention is never stale. */
  by: "farm" | "codex-home" | "default";

  /** The shell's CODEX_HOME when copilot-env decided the home and the export names another directory. */
  staleExport: string | null;
}

/**
 * The ONE precedence, over the folded keys (codexHomePrefsFor). The keys alone decide: neither the
 * run-state record nor the disk steers the home, so a farm not built yet (or hand-edited) is still
 * the home the user asked for, and the next `agent profile sync --codex` builds or repairs it there.
 *
 *   codex.host on   -> the farm, <root>/hosts/<hostname>; a differing export is noted, not honoured
 *   codex.home set  -> that path; a differing export is noted, not honoured
 *   neither         -> $CODEX_HOME unless it is OUR farm export, built or not (a write through it
 *                      would resurrect the removed farm as a plain dir), else ~/.codex
 */
export function resolveCodexHome(
  prefs: CodexHomePrefs = codexHomePrefsOrDerived(),
): CodexHomeResolution {
  if (prefs.hostFarm) {
    const hostHome = getHostLocalCodexHome(prefs.explicit);
    return { home: hostHome, by: "farm", staleExport: staleExportAgainst(hostHome) };
  }
  if (prefs.explicit !== null) {
    return {
      home: prefs.explicit,
      by: "codex-home",
      staleExport: staleExportAgainst(prefs.explicit),
    };
  }
  return { home: unmanagedCodexHome(prefs), by: "default", staleExport: null };
}

function staleExportAgainst(home: string): string | null {
  const exported = process.env.CODEX_HOME;
  return exported && exported !== home ? exported : null;
}

export function effectiveCodexHome(): string {
  return resolveCodexHome().home;
}

/** `$CODEX_HOME` unless it is OUR farm export (POSIX only; Windows never has a farm), else
 *  `~/.codex`. `prefs` names the root the farm export is judged against: the settings-import plan
 *  passes the bundle's, so its line and the apply's write agree. */
function unmanagedCodexHome(prefs: CodexHomePrefs = codexHomePrefsOrDerived()): string {
  if (isManagedFarmExport(process.env.CODEX_HOME, prefs)) {
    return plainCodexHome();
  }
  return defaultCodexHome();
}

export function staleCodexHomeExportLine(resolution: CodexHomeResolution): string | null {
  if (resolution.staleExport === null) return null;
  const wired =
    resolution.by === "farm"
      ? `codex.host is on, so Codex is wired at the per-host farm ${resolution.home}`
      : `codex.home is set, so Codex is wired at ${resolution.home}`;
  return `Ignoring the shell's CODEX_HOME=${resolution.staleExport}: ${wired}`;
}

const narratedStaleExports = new Set<string>();

/** Prints the stale-export note once per process and hands the home back. A launch that re-wires
 *  Codex resolves the home twice (the write, then the child's pin) and must not say it twice; a
 *  muted say (an import's preview) is no say, so the real run after it still gets its one. */
export function narrateCodexHome(resolution: CodexHomeResolution): string {
  const line = staleCodexHomeExportLine(resolution);
  if (line !== null && !narratedStaleExports.has(line)) {
    if (!narrationMuted()) narratedStaleExports.add(line);
    logger.warn(line);
  }
  return resolution.home;
}

/** ONE default Codex config write with the farm derived from the `codex.host` key around it
 *  (planCodexHostFarm decides). The activation record lands only AFTER a successful write and is
 *  cleared BEFORE a rebuild, so it never outlives a proven farm; `agent uninstall` deletes by it. */
export async function withCodexHostFarm(
  write: (codexHome: string) => Promise<void>,
): Promise<void> {
  // ONE key read drives the whole pass, so a concurrent `agent config` cannot split it.
  const prefs = new CopilotEnvConfig().codexHomePrefs();
  // Windows has no farm (POSIX symlinks): nothing to derive, nothing recorded.
  if (process.platform === "win32") return write(narrateCodexHome(resolveCodexHome(prefs)));
  const farm = codexHostFarm(prefs);
  const plan = planCodexHostFarm(prefs.hostFarm, farm);
  const state = new CopilotEnvRunState();
  switch (plan.action) {
    case "build":
    case "verify": {
      if (farm.active) state.set({ codexHome: null });
      // The one terminal handler for farm filesystem failures; the cause names the failing
      // operation and path.
      try {
        buildCodexSymlinkFarm(farm.hostHome);
      } catch (e: unknown) {
        throw rethrown(
          e,
          (message) =>
            `Failed to build the CODEX_HOME symlink farm at ${farm.hostHome}: ${message}`,
        );
      }
      // A build names the home it created; a verify names only the members it recreated. A dry
      // run lands nothing, so it has no success to report.
      if (plan.action === "verify" && !fs.dryRunActive()) {
        logger.log(`  ✓ Per-host CODEX_HOME farm verified → ${farm.hostHome}`);
      }
      await write(farm.hostHome);
      state.set({ codexHome: farm.hostHome });
      narrateCodexHome(resolveCodexHome(prefs));
      return;
    }
    case "remove":
      fs.rm(farm.hostHome, { recursive: true, force: true, detail: "per-host CODEX_HOME farm" });
      break;
    case "leave":
      logger.warn(
        scannable({
          headline: `Leaving ${paintFor(colorEnabled()).cyan(farm.hostHome)} alone.`,
          evidence: [
            "not provably built by copilot-env",
            "at the per-host CODEX_HOME farm path",
            "no activation record, no managed config.toml",
          ],
        }),
      );
      break;
    case "none":
      break;
  }
  if (state.read().codexHome !== undefined) {
    state.set({ codexHome: null });
  }
  await write(narrateCodexHome(resolveCodexHome(prefs)));
}

/** The effective home (resolveCodexHome), the default ~/.codex, and each per-host farm home,
 *  enumerated through the layout's owner (codexFarmHostsDir, paths.ts). `complete` is
 *  false when the farm directory exists but cannot be enumerated: unseen homes may still hold
 *  state. */
export function knownCodexHomes(): { homes: string[]; complete: boolean } {
  // An unreadable store hides a `codex.home` root and its farms, so the sweep says so rather than
  // reporting the default homes as the whole set.
  let prefs: CodexHomePrefs = { explicit: null, hostFarm: false };
  let complete = true;
  try {
    prefs = new CopilotEnvConfig().codexHomePrefs();
  } catch {
    complete = false;
  }
  const homes = new Set<string>([resolveCodexHome(prefs).home]);
  // The default home reads USERPROFILE on Windows (plainCodexHome -> userHomeDir); the farm root
  // reads HOME first (codexFarmHostsDir -> homeDir). They can differ (HOME set on Windows), so BOTH
  // are swept. A `codex.home` root is a third: its own farm hosts dir is swept beside the default
  // one, since a key change leaves the other behind.
  homes.add(plainCodexHome());
  const hostsDirs = [codexFarmHostsDir()];
  if (prefs.explicit !== null) {
    homes.add(prefs.explicit);
    hostsDirs.push(codexFarmHostsDir(prefs.explicit));
  }
  for (const hostsDir of hostsDirs) {
    homes.add(path.dirname(hostsDir));
    try {
      for (const entry of fs.readdirEntries(hostsDir)) {
        if (entry.isDirectory()) homes.add(path.join(hostsDir, entry.name));
      }
    } catch (e) {
      // No farm directory: the base homes cover everything. Any OTHER failure (EACCES, I/O) hides
      // farm homes that may hold state.
      if (isRecord(e) && !isEnoentOrNotdir(e)) complete = false;
    }
  }
  return { homes: [...homes], complete };
}

/** The same resolution the writer and the launch pin use (resolveCodexHome): with `codex.host` on
 *  the farm is exported built or not (the next `agent profile sync --codex` builds it), so a drift
 *  between the key and the disk is warned about beside it, never hidden by an empty export. A
 *  managed-farm export left in the shell is ours to clear; anything else is the user's. */
export function managedCodexHome(): ManagedEnvValue {
  const prefs = new CopilotEnvConfig().codexHomePrefs();
  const resolution = resolveCodexHome(prefs);
  if (prefs.hostFarm) {
    const drift = codexHostDriftFrom(true, codexHostFarm(prefs));
    if (drift !== null) logger.warn(codexHostDriftLine(drift));
  }
  if (resolution.by !== "default") return { value: resolution.home };
  if (isManagedFarmExport(process.env.CODEX_HOME, prefs)) return { unset: true };
  return null;
}
