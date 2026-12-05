// The pre-import backup: the whole store as a credential-bearing bundle, so a rollback is an import
// of the file; the pile is pruned because each file holds plaintext tokens.
import { basename, join } from "node:path";
import * as fs from "../../lib/fs/facade.ts";
import { quotePosix, quotePowerShell } from "../../lib/text/shell_quote.ts";
import { resolveRootHome } from "../../store/paths.ts";
import {
  buildExportBundle,
  CREDENTIAL_BEARING_PREFS,
  type SettingsBundle,
  serializeSettingsBundle,
} from "./bundle.ts";

/** The rollback invocation, path quoted for THIS machine's shell. */
export function rollbackCommand(backupPath: string): string {
  const quoted =
    process.platform === "win32" ? quotePowerShell(backupPath) : quotePosix(backupPath);
  return `agent settings import ${quoted}`;
}

/** Directory (under the ROOT home) holding the pre-import settings backups. */
const SETTINGS_BACKUP_DIR_NAME = "settings-backups";

/** How many backups survive a prune: each holds plaintext tokens, so the pile is bounded. */
export const SETTINGS_BACKUP_KEEP = 5;

export function settingsBackupDir(): string {
  return join(resolveRootHome(), SETTINGS_BACKUP_DIR_NAME);
}

const BACKUP_FILE_RE = /^settings-.*\.json$/;

// Appended after the millisecond timestamp: uniquifies same-millisecond backups and keeps the
// prune's lexicographic sort chronological within one process.
let backupSeq = 0;

/** Best-effort prune: keep only the newest SETTINGS_BACKUP_KEEP backups. `landed` is the backup
 *  this run just wrote, counted with the listing so the prune's set is the real one. */
function pruneSettingsBackups(dir: string, landed: string): void {
  let names: string[];
  try {
    names = [...new Set([...fs.readdir(dir), basename(landed)])]
      .filter((name) => BACKUP_FILE_RE.test(name))
      .sort();
  } catch {
    return;
  }
  for (const name of names.slice(0, Math.max(0, names.length - SETTINGS_BACKUP_KEEP))) {
    try {
      fs.rm(join(dir, name), { force: true });
    } catch {
      // best-effort: a stuck file only delays the next prune
    }
  }
}

/** The bundle's token-bearing leaves, redacted in a preview of the backup: every slot's token and
 *  the credential-bearing preferences. */
function backupSecretKeys(bundle: SettingsBundle): string[] {
  return [
    "credential.githubToken",
    ...Object.keys(bundle.profiles).map((name) => `profiles.${name}.githubToken`),
    ...CREDENTIAL_BEARING_PREFS.map((key) => `config.global."${key}"`),
  ];
}

/** The keys with a value: a lenient read leaves absent keys undefined, and undefined is "unset". */
function setKeys(section: Record<string, unknown>): string[] {
  return Object.keys(section).filter((key) => section[key] !== undefined);
}

/** Deliberately silent about `modes`: wiring is derived state, so it matters to the import
 *  confirmation (checked separately) but not to a backup (nothing to roll back). */
function bundleIsEmpty(bundle: SettingsBundle): boolean {
  return (
    setKeys(bundle.config.global).length === 0 &&
    Object.values(bundle.config.profiles).every((section) => setKeys(section).length === 0) &&
    bundle.credential.githubToken === null &&
    bundle.credential.authProvider === null &&
    Object.keys(bundle.profiles).length === 0
  );
}

/**
 * Credentials included: a rollback without tokens is not a rollback, so the file stays in the
 * same trust domain as the plaintext stores.
 *
 *   dir 0700, file 0600 where modes apply -> the tokens never widen past the stores
 *   both stores empty                     -> null, nothing to roll back to and wiring re-derives
 *   a rollback IS an import of the file   -> profiles a later import created survive it
 */
export function writeSettingsBackup(): string | null {
  const bundle = buildExportBundle({ withCredentials: true });
  if (bundleIsEmpty(bundle)) return null;
  const dir = settingsBackupDir();
  fs.mkdir(dir, { mode: 0o700 });
  // mkdirSync's mode only applies on creation; a pre-existing looser dir must
  // still end up 0700 (it is about to hold plaintext tokens).
  if (process.platform !== "win32") fs.chmod(dir, 0o700);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `settings-${stamp}-${String(++backupSeq).padStart(3, "0")}.json`);
  fs.writeText(path, serializeSettingsBundle(bundle), {
    atomic: false,
    mode: 0o600,
    detail: `pre-import settings backup; roll back with: ${rollbackCommand(path)}`,
    secretKeys: backupSecretKeys(bundle),
  });
  pruneSettingsBackups(dir, path);
  return path;
}
