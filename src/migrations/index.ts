// The migration runner: selects and runs version-to-version fix-ups after an update. Reached
// through `agent migrate <from> <to>`: runPostFlipMigrations (src/install/installer.ts) spawns it
// on the NEW binary after `agent update` or a reinstall flips `current`, so the migrations load
// from the new code, not the already-running old process. A dev checkout may run it directly:
//   bun src/migrations/index.ts <fromVersion> <toVersion>
import "../lib/self/dotenv.ts";
import { consola } from "consola";
import { dryRunActive } from "../lib/fs/facade.ts";
import { PROJECT_ROOT } from "../lib/self/root.ts";
import { configureConsolaOutput } from "../lib/terminal/logger.ts";
import { caught } from "../lib/terminal/message.ts";
import { type SemverString, stripV, toSemverString, versionLessThan } from "../lib/text/semver.ts";
import { v400AutoupdateFlag, v400ClaudeWiring, v400CodexWiring, v400ShellFence } from "./4.0.0.ts";
import { v402GhAccountPin, v402RootLayout } from "./4.0.2.ts";
import {
  v409CodexProfileFiles,
  v409DesktopMcpArgv,
  v409IdentityCache,
  v409IntegrationIdPin,
  v409LaunchersBlock,
  v409ProfileVerbTree,
  v409RootDaemonHome,
  v409StateFold,
  v409StaticKeyScope,
} from "./4.0.9.ts";
import { v501DenoLeftovers, v501OsLockSidecars } from "./5.0.1.ts";
import { v502DesktopHelperScripts, v502SmallModelKey } from "./5.0.2.ts";
import { v505AntigravityGatewayKey } from "./5.0.5.ts";

/**
 * One step, named for the release it migrates AWAY FROM (authored against the current release, with
 * no future number to predict). It runs when an update leaves that version behind:
 * oldVersion <= version < newVersion. `run` must be IDEMPOTENT: an update can be retried.
 *
 *   `layout`       -> RELOCATES the shared stores the others read, so dueMigrations hoists every
 *                     selected one to the FRONT of the run, ahead of older versions' steps too, which
 *                     read those stores through the NEW code and so at the new paths;
 *                     version-then-registry order still applies within each half
 *   `installRoot`  -> the runner's own, as every other install-root write takes it from its caller
 */
export interface Migration {
  /** The release this migrates away from, as a bare "X.Y.Z" (the file name). */
  version: SemverString;

  /** One line shown when the migration runs. */
  description: string;

  /** Relocates the shared stores the other steps read; dueMigrations runs every layout step first. */
  layout?: true;

  /** `installRoot` is the root whose machine state (`.autoupdate`) the step may touch. */
  run: (installRoot: string) => void | Promise<void>;
}

/** Ascending versions, registry order within one; the earliest leaves 4.0.0, so an older install reinstalls. */
const MIGRATIONS: Migration[] = [
  v400ShellFence,
  v400CodexWiring,
  v400ClaudeWiring,
  v400AutoupdateFlag,
  v402GhAccountPin,
  v402RootLayout,
  v409StateFold,
  v409RootDaemonHome,
  v409DesktopMcpArgv,
  v409CodexProfileFiles,
  v409IntegrationIdPin,
  v409StaticKeyScope,
  v409IdentityCache,
  v409LaunchersBlock,
  v409ProfileVerbTree,
  v501OsLockSidecars,
  v501DenoLeftovers,
  v502SmallModelKey,
  v502DesktopHelperScripts,
  v505AntigravityGatewayKey,
];

// versionLessThan tolerates unparseable input by answering "not less-than", so a
// garbage version on either side of the range filter silently empties or floods the
// selection instead of failing. Every version entering dueMigrations goes through here.
function requireSemver(value: string, what: string): SemverString {
  const parsed = toSemverString(value);
  if (parsed === null) {
    throw new Error(`migrate: ${what} "${value}" is not a semver version`);
  }
  return parsed;
}

function layoutRank(m: Migration): number {
  return m.layout === true ? 0 : 1;
}

/** Layout steps first, then version ascending. Equal ranks compare 0: Array.sort is stable, so
 *  within a version the registry order is the run order. */
function runOrder(a: Migration, b: Migration): number {
  const byLayout = layoutRank(a) - layoutRank(b);
  if (byLayout !== 0) return byLayout;
  if (versionLessThan(a.version, b.version)) return -1;
  if (versionLessThan(b.version, a.version)) return 1;
  return 0;
}

/** The migrations whose version falls in [from, to): every version an update from `from` to
 *  `to` leaves behind, layout steps first (Migration.layout), then version-ascending. Pure and
 *  exported so the selection is unit-tested without running one. `from`/`to` may carry a
 *  leading "v". */
export function dueMigrations(
  from: string,
  to: string,
  migrations: Migration[] = MIGRATIONS,
): Migration[] {
  // SemverString is a template-literal type: "1.2.3-" and "1.2.3.4" satisfy it, and toSemverString
  // rejects them, so a registry entry the range filter could never see is caught here by name.
  for (const m of migrations) {
    requireSemver(m.version, `registry version (${m.description})`);
  }
  const f = requireSemver(from, "from version");
  const t = requireSemver(to, "to version");
  return migrations
    .filter((m) => !versionLessThan(m.version, f) && versionLessThan(m.version, t))
    .sort(runOrder);
}

/** Best-effort: a failing migration warns and the rest still run; migrations must never abort
 *  an otherwise-successful update. `migrations` is the test seam, as for dueMigrations;
 *  `installRoot` aims the machine-state step, as `root` does for the installer. */
export async function runMigrations(
  from: string,
  to: string,
  migrations: Migration[] = MIGRATIONS,
  installRoot: string = PROJECT_ROOT,
): Promise<void> {
  const due = dueMigrations(from, to, migrations);
  if (due.length === 0) return;
  consola.info(`Running ${due.length} migration(s): ${stripV(from)} -> ${stripV(to)}`);
  const preview = dryRunActive();
  for (const m of due) {
    consola.start(`${preview ? "Would migrate" : "Migrating"} from ${m.version}: ${m.description}`);
    try {
      // A dry run runs the step too: its moves and removals record through the seam and print as
      // the plan; nothing lands. The step narrates as it runs (a skip says what to do next), so a
      // preview hears the step's own lines under its "Would migrate" header.
      await m.run(installRoot);
      if (!preview) consola.success(`Migration ${m.version} complete.`);
    } catch (e) {
      consola.warn(
        caught(
          e,
          (message) =>
            `Migration ${m.version} did not complete (non-fatal): ${message}. ` +
            `Re-run it with \`agent migrate ${stripV(from)} ${stripV(to)}\` once fixed.`,
        ),
      );
    }
  }
}

// Guarded by import.meta.main so importing the registry never executes the runner.
if (import.meta.main) {
  configureConsolaOutput();
  const [from, to] = process.argv.slice(2);
  if (!from || !to) {
    consola.error("usage: bun src/migrations/index.ts <fromVersion> <toVersion>");
    process.exitCode = 2;
  } else {
    runMigrations(from, to).catch((e: unknown) => {
      consola.error(caught(e, (message) => message));
      process.exitCode = 1;
    });
  }
}
