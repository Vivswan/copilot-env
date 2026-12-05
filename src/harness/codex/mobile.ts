// Codex's phone pairing needs the app on its DEFAULT OpenAI provider, so `agent codex-mobile`
// temporarily removes the managed `model_provider`, walks the user through pairing in the app, then
// restores it. There is no Linux Codex app, so it is gated to macOS/Windows.
import { setTimeout as sleep } from "node:timers/promises";
import * as fs from "../../lib/fs/facade.ts";
import {
  type AppScan,
  appRunning,
  appScanFromExit,
  appScanVerdict,
  PROCESS_SCAN_TIMEOUT_MS,
  processScanScript,
} from "../../lib/os/app_scan.ts";
import { runCaptured } from "../../lib/os/command.ts";
import {
  POWERSHELL_COMMAND_TIMEOUT_MS,
  runPowershell,
  withPowershellChildEnv,
} from "../../lib/os/powershell.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { ScannableError } from "../../lib/terminal/message.ts";
import { prompt } from "../../lib/terminal/prompt.ts";
import { isRecord } from "../../lib/text/json.ts";
import { parseToml, stringifyToml } from "../../lib/text/toml.ts";
import { inspectCatalogFile } from "./catalog/file.ts";
import { effectiveCodexHome } from "./home.ts";
import { CODEX_PROVIDER_ID, codexConfigPath } from "./paths.ts";
import { codexBearerLeaf } from "./toml_io.ts";

// Narration to stderr, the pairing's instruction boxes included.
const logger = createStderrLogger();

// The desktop app's name as `open -a`, osascript, pgrep/pkill, Get-Process, and Get-StartApps see it.
const APP_NAME = "Codex";

/** The one leaf a preview of the pairing's config writes must redact. */
const CONFIG_SECRETS: readonly string[] = [codexBearerLeaf(CODEX_PROVIDER_ID)];

// Between process looks after the quit request; only a PROVEN absence ends the wait (quitApp).
const QUIT_POLL_MS = 500;

// Past it quitApp force-quits by name, claiming nothing about whether the app was running.
const QUIT_TIMEOUT_MS = 8000;

/** `open` and `osascript` hand off to LaunchServices or the app in under a second; a dialog can hold the quit. */
const APP_COMMAND_TIMEOUT_MS = 10_000;

// --- pure config toggle (unit-tested) ---------------------------------------

function ensureNoForcedOpenaiAuth(doc: Record<string, unknown>): void {
  const providers = isRecord(doc.model_providers) ? doc.model_providers : null;
  if (!providers) return;
  const table = providers[CODEX_PROVIDER_ID];
  if (isRecord(table)) table.requires_openai_auth = false;
}

export function readTopLevelString(configToml: string, key: string): string | null {
  try {
    const value = parseToml(configToml)[key];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/** The Copilot-patched `model_catalog_json` goes with the provider: during pairing the app runs the
 *  real OpenAI provider, whose limits the patched catalog would misstate. */
export function stripModelProvider(configToml: string): string {
  const doc = parseToml(configToml);
  delete doc.model_provider;
  delete doc.model_catalog_json;
  ensureNoForcedOpenaiAuth(doc);
  return stringifyToml(doc);
}

export function restoreModelProvider(
  configToml: string,
  provider: string,
  modelCatalogJson: string | null = null,
): string {
  const doc = parseToml(configToml);
  doc.model_provider = provider;
  if (modelCatalogJson !== null) doc.model_catalog_json = modelCatalogJson;
  ensureNoForcedOpenaiAuth(doc);
  return stringifyToml(doc);
}

// --- desktop app control ----------------------------------------------------

const RUNNING_SCAN_UNPROVEN_WARN = `The process scan failed, so it could not prove the ${APP_NAME} app is closed.`;

/** A PROVEN absence is the only silent proceed. An UNPROVEN look warns and takes the SAME gate as a
 *  proven-present app: a scan that failed to run never authorizes swapping config under a possibly
 *  open app, and its prompt never claims the app IS open. */
export function closeGateFromScan(
  scan: AppScan,
): { close: false } | { close: true; warn: string | null; prompt: string } {
  if (scan === "absent") return { close: false };
  if (scan === "present") {
    return { close: true, warn: null, prompt: `The ${APP_NAME} app is open. Close it now?` };
  }
  return {
    close: true,
    warn: RUNNING_SCAN_UNPROVEN_WARN,
    prompt: `Treat the ${APP_NAME} app as possibly open and close it now?`,
  };
}

/** An UNPROVEN look is NOT "not installed": it says the scan could not check and asks the user, who
 *  can see their own machine, whether to continue. */
export function installGateFromScan(
  scan: AppScan,
):
  | { kind: "proceed" }
  | { kind: "abort"; warn: string; info: string }
  | { kind: "confirm"; warn: string; prompt: string } {
  if (scan === "present") return { kind: "proceed" };
  if (scan === "absent") {
    return {
      kind: "abort",
      warn: `The ${APP_NAME} app does not appear to be installed.`,
      info: `Install the ${APP_NAME} app, then re-run \`agent codex-mobile\`.`,
    };
  }
  return {
    kind: "confirm",
    warn: `The install scan failed, so it could not check whether the ${APP_NAME} app is installed.`,
    prompt: "Continue with pairing anyway?",
  };
}

/** Only a PROVEN-present app earns the automatic quit; an unproven look keeps the warn, because
 *  restore then proceeds under an app the scan could not prove closed. */
export function postPairingCloseFromScan(scan: AppScan): { quit: boolean; warn: string | null } {
  if (scan === "present") return { quit: true, warn: null };
  if (scan === "absent") return { quit: false, warn: null };
  return { quit: false, warn: RUNNING_SCAN_UNPROVEN_WARN };
}

const PS_PROCESS_SCAN = processScanScript(APP_NAME);

// The per-platform primitives: PowerShell scans and signals on Windows (nothing they start
// outlives them, so runPowershell's scratch profile is theirs), open/pgrep/osascript/pkill on macOS.

export async function installedState(): Promise<AppScan> {
  if (process.platform === "win32") {
    // Under Stop, a Get-StartApps that cannot run (module missing, restricted host) exits
    // nonzero, never a false 'absent'; 'absent' needs Start Apps empty AND the specific
    // no-process error.
    return appScanVerdict(
      await runPowershell(
        "$ErrorActionPreference = 'Stop'; " +
          `try { $apps = Get-StartApps | Where-Object { $_.Name -like '${APP_NAME}*' } } catch { exit 1 }; ` +
          `if ($apps) { 'present' } else { ${PS_PROCESS_SCAN} }`,
      ),
    );
  }
  // `open -Ra` exits 1 by convention when the app does not resolve, but open(1) documents no
  // exclusive exit vocabulary, so an exotic LaunchServices failure could still exit 1 (stderr
  // text is not a contract). Hence the absent arm's rendering stays hedged ("does not appear to
  // be").
  return appScanFromExit(
    await runCaptured("open", ["-Ra", APP_NAME], { timeoutMs: APP_COMMAND_TIMEOUT_MS }),
  );
}

export function runningState(): Promise<AppScan> {
  return appRunning(APP_NAME);
}

/** On Windows, falls back to a manual prompt if it can't launch. The app this starts inherits
 *  the spawn's environment, so the launch runs under the user's own profile, never the scans'
 *  scratch one. */
async function openApp(): Promise<void> {
  if (process.platform === "win32") {
    const r = await withPowershellChildEnv("powershell", (env) =>
      runCaptured(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$a = Get-StartApps | Where-Object { $_.Name -like '${APP_NAME}*' } | Select-Object -First 1;` +
            `if ($a) { Start-Process ('shell:AppsFolder\\' + $a.AppID) } else { Start-Process '${APP_NAME}' }`,
        ],
        { timeoutMs: POWERSHELL_COMMAND_TIMEOUT_MS, env },
      ),
    );
    if (r.exitCode !== 0) {
      await prompt(`Open the ${APP_NAME} app, then press Enter.`, { type: "text" });
    }
    return;
  }
  await runCaptured("open", ["-a", APP_NAME], { timeoutMs: APP_COMMAND_TIMEOUT_MS });
}

export async function quitApp(): Promise<void> {
  if (process.platform === "win32") {
    await runPowershell(
      `Get-Process -Name '${APP_NAME}' -ErrorAction SilentlyContinue | ForEach-Object { $_.CloseMainWindow() | Out-Null }`,
    );
  } else {
    await runCaptured("osascript", ["-e", `tell application "${APP_NAME}" to quit`], {
      timeoutMs: APP_COMMAND_TIMEOUT_MS,
    });
  }
  const deadline = Date.now() + QUIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // Only a PROVEN absence ends the wait: an unproven look keeps polling toward the deadline,
    // where the by-name force-quit fires and claims nothing about whether the app was running.
    if ((await runningState()) === "absent") return;
    await sleep(QUIT_POLL_MS);
  }
  if (process.platform === "win32") {
    await runPowershell(`Stop-Process -Name '${APP_NAME}' -Force -ErrorAction SilentlyContinue`);
  } else {
    await runCaptured("pkill", ["-x", APP_NAME], { timeoutMs: PROCESS_SCAN_TIMEOUT_MS });
  }
}

// --- orchestration ----------------------------------------------------------

/** The config as the pairing found it: its text, the provider to put back, and the catalog
 *  reference captured alongside so the restore puts BOTH keys back. */
interface PairingConfig {
  original: string;
  provider: string;
  catalogPath: string | null;
}

function readPairingConfig(configPath: string): PairingConfig {
  let original: string;
  try {
    original = fs.readText(configPath);
  } catch {
    throw new Error(
      `No Codex config at ${configPath}. Run \`agent profile sync --codex\` first, then retry.`,
    );
  }
  const provider = readTopLevelString(original, "model_provider");
  if (provider === null) {
    throw new ScannableError({
      headline: "No model_provider is configured in config.toml.",
      evidence: [`config.toml: ${configPath}`],
      lead: "Fix:",
      actions: [["agent profile sync --codex", "wire it, then retry --mobile"]],
    });
  }
  return { original, provider, catalogPath: readTopLevelString(original, "model_catalog_json") };
}

/** False when the pairing stops here: the app is not installed, or the scan could not tell and the
 *  user declines. */
async function confirmAppInstalled(): Promise<boolean> {
  const gate = installGateFromScan(await installedState());
  if (gate.kind === "proceed") return true;
  logger.warn(gate.warn);
  if (gate.kind === "abort") {
    logger.info(gate.info);
    return false;
  }
  const cont = await prompt(gate.prompt, { type: "confirm", initial: true });
  if (!cont) {
    logger.info("Aborted - nothing was changed.");
    return false;
  }
  return true;
}

/** The app is closed first (asked, default yes) so the config swap is clean; false when the user
 *  declines. */
async function confirmAppClosed(): Promise<boolean> {
  const gate = closeGateFromScan(await runningState());
  if (!gate.close) return true;
  if (gate.warn !== null) logger.warn(gate.warn);
  const close = await prompt(gate.prompt, { type: "confirm", initial: true });
  if (!close) {
    logger.info("Aborted - the app must be closed to re-pair. Nothing was changed.");
    return false;
  }
  await quitApp();
  return true;
}

/** A durable backup so a hard kill mid-pairing leaves a recovery file rather than a Codex with no
 *  provider; false when it could not be written. Removed on a clean finish. */
function writePairingBackup(backupPath: string, original: string): boolean {
  try {
    fs.writeText(backupPath, original, {
      atomic: false,
      secretKeys: CONFIG_SECRETS,
      detail: "Codex config backup for the pairing",
    });
    return true;
  } catch {
    logger.warn(`Could not write a backup at ${backupPath}; proceeding from memory.`);
    return false;
  }
}

function removePairingBackup(backupPath: string): void {
  try {
    fs.rm(backupPath, { force: true, detail: "pairing finished" });
  } catch {
    logger.warn(`Could not remove the backup at ${backupPath}.`);
  }
}

/** The restore the `finally` and the signal handler share: once, re-applied onto the current file
 *  (the app may have edited it), falling back to the pre-flow config when that is now unreadable or
 *  invalid. */
function pairingRestore(
  configPath: string,
  config: PairingConfig,
): { restore: () => void; onSignal: () => void } {
  const { original, provider, catalogPath } = config;
  const usableCatalog = (): string | null => {
    // Re-checked at write time: disabling the opt-in catalog mid-pairing deletes the file, and a
    // dangling or schema-rejected reference is a Codex startup error.
    if (catalogPath === null) return null;
    const verdict = inspectCatalogFile(catalogPath);
    return verdict === "accepted" || verdict === "unverifiable" ? catalogPath : null;
  };
  const rebuildFromOriginal = (): string =>
    // Strip+restore so the catalog guard applies (`original` may carry the deleted path verbatim);
    // the pure rewrites cannot throw, since `original` parsed at flow start.
    restoreModelProvider(stripModelProvider(original), provider, usableCatalog());
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    let next: string;
    try {
      next = restoreModelProvider(fs.readText(configPath), provider, usableCatalog());
    } catch {
      next = rebuildFromOriginal();
    }
    // A rewrite of the path the pairing's strip already named: the seam says nothing more.
    fs.writeText(configPath, next, { atomic: false, secretKeys: CONFIG_SECRETS });
  };
  // `finally` does not run on a signal, so restore synchronously on SIGINT/SIGTERM too; otherwise
  // Ctrl-C during pairing leaves config.toml without a provider.
  const onSignal = (): void => {
    try {
      restore();
    } catch {
      try {
        fs.writeText(configPath, rebuildFromOriginal(), {
          atomic: false,
          secretKeys: CONFIG_SECRETS,
        });
      } catch {
        // give up -- the backup file is the last resort
      }
    }
    process.exit(130);
  };
  return { restore, onSignal };
}

/** Interactive (TTY required). Restore re-applies onto the current file and falls back to the
 *  pre-flow one; it runs in a `finally` and again on SIGINT/SIGTERM, and those two paths part
 *  company once the write itself fails.
 *
 *    on the signal  -> one retry, then exit 130 either way
 *    in `finally`   -> the error propagates, leaving config.toml with no provider
 *
 *  Both leave the best-effort backup beside config.toml as the recovery. */
export async function runCodexMobile(): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    logger.info(
      `The ${APP_NAME} desktop app isn't available on ${process.platform} - \`codex --mobile\` is macOS/Windows only.`,
    );
    process.exitCode = 1;
    return;
  }
  if (!process.stdin.isTTY) {
    throw new ScannableError({
      headline: "`agent codex-mobile` is interactive.",
      lead: "Fix:",
      actions: [["agent codex-mobile", "run it in a terminal"]],
    });
  }

  const configPath = codexConfigPath(effectiveCodexHome());
  const config = readPairingConfig(configPath);
  if (!(await confirmAppInstalled())) return;
  if (!(await confirmAppClosed())) return;

  const backupPath = `${configPath}.copilot-env-mobile.bak`;
  const backupWritten = writePairingBackup(backupPath, config.original);
  const { restore, onSignal } = pairingRestore(configPath, config);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    // The restore below rewrites the same path silently (the seam names a path once per process),
    // so this line names the act and nothing about a write not yet made.
    fs.writeText(configPath, stripModelProvider(config.original), {
      atomic: false,
      secretKeys: CONFIG_SECRETS,
      detail: `Codex config, rewritten around the pairing (model_provider "${config.provider}")`,
    });

    await openApp();
    logger.box(
      [
        "Pairing",
        "",
        `  1. In the ${APP_NAME} app, complete the phone remote-control / sign-in flow.`,
        "  2. When your phone is connected, come back here.",
      ].join("\n"),
    );
    await prompt("Press Enter once you've finished pairing on your phone.", {
      type: "text",
    });

    // Restore itself is swap-tolerant (it re-reads the current file and falls back to the pre-flow
    // config), so an unproven look here only warns.
    const afterPairing = postPairingCloseFromScan(await runningState());
    if (afterPairing.warn !== null) logger.warn(afterPairing.warn);
    if (afterPairing.quit) await quitApp();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    restore();
    if (backupWritten) removePairingBackup(backupPath);
  }

  await openApp();
  logger.box(
    [
      "Done",
      "",
      `  The ${APP_NAME} app is reopening. Check that it's connected to your phone`,
      `  and using your configured provider ("${config.provider}").`,
    ].join("\n"),
  );
}
