// `agent codex mobile`: Codex's phone pairing needs the app on its DEFAULT OpenAI provider, so
// the managed `model_provider` is removed, the user walked through pairing in the app, and the
// provider restored (the pieces are src/harness/codex/mobile.ts). There is no Linux Codex app, so
// it is gated to macOS/Windows.
import type { Command } from "commander";
import { effectiveCodexHome } from "../../harness/codex/home.ts";
import {
  APP_NAME,
  CONFIG_SECRETS,
  closeGateFromScan,
  installedState,
  installGateFromScan,
  openApp,
  pairingRestore,
  postPairingCloseFromScan,
  quitApp,
  readPairingConfig,
  removePairingBackup,
  runningState,
  stripModelProvider,
  writePairingBackup,
} from "../../harness/codex/mobile.ts";
import { codexConfigPath } from "../../harness/codex/paths.ts";
import { harnessEnabled, harnessOffError } from "../../harness/registry.ts";
import * as fs from "../../lib/fs/facade.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { ScannableError } from "../../lib/terminal/message.ts";
import { prompt } from "../../lib/terminal/prompt.ts";
import { HELP_GROUPS } from "../registration.ts";

// Narration to stderr, the pairing's instruction boxes included.
const logger = createStderrLogger();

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

/** Interactive (TTY required). Restore re-applies onto the current file and falls back to the
 *  pre-flow one; it runs in a `finally` and again on SIGINT/SIGTERM, and those two paths part
 *  company once the write itself fails.
 *
 *    on the signal  -> one retry, then exit 130 either way
 *    in `finally`   -> the error propagates, leaving config.toml with no provider
 *
 *  Both leave the best-effort backup beside config.toml as the recovery. */
async function runCodexMobile(): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    logger.info(
      `The ${APP_NAME} desktop app isn't available on ${process.platform} - \`codex --mobile\` is macOS/Windows only.`,
    );
    process.exitCode = 1;
    return;
  }
  if (!process.stdin.isTTY) {
    throw new ScannableError({
      headline: "`agent codex mobile` is interactive.",
      lead: "Fix:",
      actions: [["agent codex mobile", "run it in a terminal"]],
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

/** `agent codex`: what copilot-env manages for the Codex desktop app. */
export function registerCodexCommand(program: Command): void {
  program
    .command("codex")
    .helpGroup(HELP_GROUPS.agents)
    .summary("The Codex desktop app: pair your phone")
    .description(
      "What copilot-env manages for the Codex desktop app: its phone pairing (`codex mobile`). " +
        "A profile's wiring is `agent profile [<name>] <verb>`.",
    )
    .command("mobile")
    .summary("Pair the Codex desktop app with your phone")
    .description(
      "Pair the Codex desktop app with its phone remote-control flow, interactively. macOS and " +
        "Windows only.",
    )
    .action(() => {
      // Off, no sync wires Codex, so the pairing's repair could never land.
      if (!harnessEnabled("codex")) throw harnessOffError("codex");
      return runCodexMobile();
    });
}
