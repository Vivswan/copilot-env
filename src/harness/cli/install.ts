// Installing the agent CLIs (`agent shell clis`): each through its vendor's own installer, the
// `--cooldown` pin resolved per vendor, and the destination proven afterwards, never an older copy
// ahead on PATH.

import { spawnSync } from "node:child_process";
import { consola } from "consola";
import { AGED_RELEASE_HORIZON, resolveAged } from "../../install/resolve-release.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { errMessage } from "../../lib/errors/error.ts";
import * as fs from "../../lib/fs/facade.ts";
import { reportValueWrite, reportWrite } from "../../lib/fs/report_write.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { type CommandLook, findCommand } from "../../lib/os/command.ts";
import { withPowershellChildEnv } from "../../lib/os/powershell.ts";
import { caught, type ScannableMessage, scannable } from "../../lib/terminal/message.ts";
import { sameVersion } from "../../lib/text/semver.ts";
import { quotePowerShell } from "../../lib/text/shell_quote.ts";
import {
  AGENT_CLIS,
  type AgentCli,
  type AgentCliLook,
  type CliCommand,
  classifyAgentCli,
  cliVersion,
  currentHost,
  hostSearchPath,
  installedBinaryPath,
  npmUninstallLine,
  type VersionProof,
} from "./clis.ts";
import {
  COPILOT_RELEASES_URL,
  type InstallHost,
  pathOf,
  VENDORS,
  type VendorWrite,
} from "./vendors.ts";

/** winget's APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE (0x8A15002B) as a spawn's int32 status. */
export const WINGET_UPDATE_NOT_APPLICABLE = -1978335189;

/** A bare `--cooldown`; distinct from the autoupdate release cooldown, which happens to share the number. */
export const DEFAULT_CLI_COOLDOWN_DAYS = 7;

/** What `--cooldown` resolves for a vendor it cannot or need not pin. */
const LATEST: Pin = { kind: "pin", value: null, label: "latest" };

/** A union so the representation cannot carry the --no-sudo/--no-prereqs conflict the parser
 *  rejects. */
export type CliSetup = { mode: "verify-only" } | CliInstall;

type CliInstall = {
  /** The discriminant against CliSetup's verify-only arm, which carries no knobs. */
  mode: "install";

  /** Days of release aging; null = each vendor's latest. */
  cooldown: number | null;

  /** No system package manager: on Windows that is winget, the Copilot CLI's only installer. */
  noSudo: boolean;
};

/** One vendor installer run; `line` is the vendor's documented spelling, for the narration. */
export interface InstallerCommand {
  cli: CliCommand;
  kind: "posix" | "powershell" | "winget";
  file: string;
  args: string[];
  line: string;
  writes: VendorWrite[];
}

export type InstallPlan =
  | { kind: "run"; command: InstallerCommand }
  | { kind: "refused"; message: ScannableMessage };

/** What a spawned installer left behind; `status` null with no error is a signal death. */
export interface InstallerResult {
  status: number | null;
  signal?: string | null;
  error?: Error;
}

export type InstallerVerdict =
  | { kind: "installed" }
  /** winget's no-applicable-upgrade exit: the package was already current. */
  | { kind: "already-current" }
  | { kind: "failed"; detail: string };

/** The spawns and the network behind an install pass; tests hand installAgentClis a fake. */
export interface CliInstallDeps {
  /** Runs one installer for the user on inherited stdio. */
  run(command: InstallerCommand): InstallerResult;

  /** The GitHub Releases read behind `--cooldown`. */
  fetch: Fetch;

  /** The PATH walk over `path`, the PATH an installer may just have changed. */
  look(command: string, path: string): CommandLook;

  /** `<path> --version` with `searchPath` as the child's PATH. */
  version(path: string, searchPath: string): VersionProof;
}

/** `candidate` is the vendor's install path nothing was found at. */
type Proof =
  | { kind: "found"; version: string }
  | { kind: "broken"; path: string; detail: string }
  | { kind: "absent"; candidate: string };

/** What `--cooldown` resolved for one vendor (see Vendor), or why it could not. */
type Pin =
  | { kind: "pin"; value: string | null; label: string }
  | { kind: "unread"; repo: string; cooldown: number }
  | { kind: "too-fresh"; repo: string; cooldown: number };

/** The POSIX line runs under `bash -o pipefail`, so a curl that fails leaves no exit 0 behind
 *  it. */
export function planCliInstall(
  cli: AgentCli,
  pin: string | null,
  host: InstallHost,
  noSudo: boolean,
): InstallPlan {
  const vendor = VENDORS[cli.command];
  const writes = vendor.writes(host, installedBinaryPath(cli, host));
  if (host.platform !== "win32") {
    const line = vendor.posixLine(pin);
    return {
      kind: "run",
      command: {
        cli: cli.command,
        kind: "posix",
        file: "bash",
        args: ["-o", "pipefail", "-c", line],
        line,
        writes,
      },
    };
  }

  const windows = vendor.windows;
  if (windows.kind === "powershell") {
    const line = windows.line(pin);
    return {
      kind: "run",
      command: {
        cli: cli.command,
        kind: "powershell",
        file: "powershell",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", line],
        line,
        writes,
      },
    };
  }

  if (noSudo) {
    return {
      kind: "refused",
      message: scannable({
        headline: `${cli.name} is left alone: --no-sudo rules out winget, its only installer on Windows.`,
        lead: "Pick one:",
        actions: [
          ["agent shell clis", "let winget install it"],
          [windows.manualDownload, "install it yourself"],
        ],
      }),
    };
  }
  // The scope and location are pinned, so winget's own settings move nothing the ledger names.
  const args = [
    "install",
    "--id",
    windows.id,
    "--exact",
    "--scope",
    "user",
    "--location",
    vendor.binDir(host),
    "--accept-package-agreements",
    "--accept-source-agreements",
    ...(pin === null ? [] : ["--version", pin]),
  ];
  return {
    kind: "run",
    command: {
      cli: cli.command,
      kind: "winget",
      file: "winget",
      args,
      line: `winget ${args.map(spelled).join(" ")}`,
      writes,
    },
  };
}

/** For the narrated line, as a PowerShell user types it (a Windows user directory often holds a
 *  space); the spawn gets the argv literal. */
function spelled(arg: string): string {
  return /^[\w.:\\/-]+$/.test(arg) ? arg : quotePowerShell(arg);
}

/** winget's UPDATE_NOT_APPLICABLE means the package is installed and no upgrade applies, so a
 *  re-run is current, not failed. */
export function judgeInstallerExit(
  command: InstallerCommand,
  result: InstallerResult,
): InstallerVerdict {
  if (result.error)
    return { kind: "failed", detail: `the installer did not start: ${errMessage(result.error)}` };
  if (result.status === 0) return { kind: "installed" };
  if (command.kind === "winget" && result.status === WINGET_UPDATE_NOT_APPLICABLE) {
    return { kind: "already-current" };
  }
  const exit =
    result.status === null
      ? `was killed by ${result.signal ?? "a signal"}`
      : `exited ${result.status}`;
  return { kind: "failed", detail: `the installer ${exit}` };
}

function runInstaller(command: InstallerCommand): InstallerResult {
  if (command.kind === "powershell") {
    return withPowershellChildEnv("powershell", (env) =>
      // biome-ignore lint/plugin/no_unbounded_child_spawn: a vendor installer runs for the user on inherited stdio
      spawnSync(command.file, command.args, { stdio: "inherit", env }),
    );
  }
  // biome-ignore lint/plugin/no_unbounded_child_spawn: a vendor installer runs for the user on inherited stdio
  return spawnSync(command.file, command.args, { stdio: "inherit" });
}

export function defaultCliInstallDeps(): CliInstallDeps {
  return { run: runInstaller, fetch, look: findCommand, version: cliVersion };
}

function assertWingetAvailable(deps: CliInstallDeps, searchPath: string): void {
  if (deps.look("winget", searchPath).kind === "found") return;
  throw new Error(
    `winget is unavailable; install App Installer from the Microsoft Store, or the CLI yourself from ${COPILOT_RELEASES_URL}`,
  );
}

/** One file is one file whatever its spelling or the link to it (winget's Links symlink is the
 *  package's copilot.exe, ~/.local/bin/claude the versions/ file it links). */
function samePath(a: string, b: string): boolean {
  const fold = (path: string): string =>
    process.platform === "win32" ? fs.realpath(path).toLowerCase() : fs.realpath(path);
  return fold(a) === fold(b);
}

/** Decided once for the pass and the installer smoke. `absent` whatever PATH holds: an older copy
 *  there proves no install. */
export type InstallProofTarget =
  | { kind: "destination"; path: string; onPath: "same" | "none" | { shadow: string } }
  | { kind: "absent"; destination: string };

export function installProofTarget(
  cli: AgentCli,
  host: InstallHost,
  onPath: AgentCliLook,
): InstallProofTarget {
  const destination = installedBinaryPath(cli, host);
  if (!host.exists(destination)) return { kind: "absent", destination };
  if (onPath.kind === "absent") return { kind: "destination", path: destination, onPath: "none" };
  const same = onPath.kind === "found" && samePath(onPath.path, destination);
  return {
    kind: "destination",
    path: destination,
    onPath: same ? "same" : { shadow: onPath.path },
  };
}

function notOnPathTail(binary: string): string {
  const dir = pathOf(currentHost()).dirname(binary);
  return `; ${dir} is not on this shell's PATH: add it where the installer did not, then open a new shell.`;
}

function proveBinary(
  cli: AgentCli,
  deps: CliInstallDeps,
  path: string,
  searchPath: string,
  tail: string,
): Proof {
  const proof = deps.version(path, searchPath);
  if (proof.kind === "failed") return { kind: "broken", path, detail: proof.detail };
  consola.info(`${cli.name}: ${proof.line} (${path})${tail}`);
  return { kind: "found", version: proof.line };
}

/** For a CLI nobody just installed; the vendor's path is tried after PATH, since an installer's
 *  PATH edit lands in new shells, not this process. */
function proveOnPath(cli: AgentCli, deps: CliInstallDeps, searchPath: string): Proof {
  const look = classifyAgentCli(cli.command, deps.look(cli.command, searchPath));
  if (look.kind === "command-script") return { kind: "broken", path: look.path, detail: look.note };
  if (look.kind === "found") return proveBinary(cli, deps, look.path, searchPath, ".");

  const candidate = installedBinaryPath(cli, currentHost());
  if (!fs.exists(candidate)) return { kind: "absent", candidate };
  return proveBinary(cli, deps, candidate, searchPath, notOnPathTail(candidate));
}

/** After an install the destination is proven, never an older copy ahead on PATH: an npm copy
 *  hides a broken native one, or fails a working one. */
function proveInstalled(cli: AgentCli, deps: CliInstallDeps, searchPath: string): Proof {
  const onPath = classifyAgentCli(cli.command, deps.look(cli.command, searchPath));
  const target = installProofTarget(cli, currentHost(), onPath);
  if (target.kind === "absent") return { kind: "absent", candidate: target.destination };

  const tail = target.onPath === "none" ? notOnPathTail(target.path) : ".";
  const proof = proveBinary(cli, deps, target.path, searchPath, tail);
  if (proof.kind === "found" && typeof target.onPath === "object") {
    const uninstall = npmUninstallLine(cli.command);
    const olderCopy: [string, string] =
      uninstall === null
        ? [`remove ${target.onPath.shadow}`, "take the older copy out"]
        : [uninstall, "remove an npm copy"];
    consola.warn(
      scannable({
        headline: `${cli.name} on PATH is ${target.onPath.shadow}, which shadows the new install at ${target.path}.`,
        lead: "Pick one:",
        actions: [
          olderCopy,
          [pathOf(currentHost()).dirname(target.path), "put this directory ahead on PATH"],
        ],
      }),
    );
  }
  return proof;
}

/** Under semver `v1.0.98` is `1.0.98`, and `1.0.9` is not. */
export type PinJudgement =
  | { kind: "pinned" }
  | { kind: "other"; proved: string }
  | { kind: "unverifiable" };

export function judgePin(line: string, pin: string): PinJudgement {
  const proved = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(line)?.[0];
  const same = proved === undefined ? null : sameVersion(proved, pin);
  if (proved === undefined || same === null) return { kind: "unverifiable" };
  return same ? { kind: "pinned" } : { kind: "other", proved };
}

/** A cooldown of 0 still means a GitHub vendor's newest stable release (prereleases skipped), and
 *  the vendor's plain latest for the other two kinds. */
async function resolvePin(
  cli: AgentCli,
  cooldown: number | null,
  deps: CliInstallDeps,
): Promise<Pin> {
  const { releases } = VENDORS[cli.command];
  if (releases.kind === "channel") {
    return cooldown !== null && cooldown > 0
      ? { kind: "pin", value: releases.pin, label: releases.label }
      : LATEST;
  }
  if (releases.kind === "none") {
    return cooldown !== null && cooldown > 0
      ? { kind: "pin", value: null, label: releases.label }
      : LATEST;
  }
  if (cooldown === null) return LATEST;

  const aged = await resolveAged(releases.repo, cooldown, { fetchImpl: deps.fetch });
  switch (aged.kind) {
    case "release": {
      const value = releases.version(aged.release.tag);
      return {
        kind: "pin",
        value,
        label: `${value}, the newest release at least ${cooldown} days old`,
      };
    }
    case "none":
      return { kind: "too-fresh", repo: releases.repo.repo, cooldown };
    case "unread":
      return { kind: "unread", repo: releases.repo.repo, cooldown };
    default:
      return assertNever(aged);
  }
}

function unpinnedMessage(cli: AgentCli, pin: Exclude<Pin, { kind: "pin" }>): ScannableMessage {
  const headline =
    pin.kind === "unread"
      ? `Could not read ${pin.repo}'s releases to pick one at least ${pin.cooldown} days old; skipping ${cli.name}.`
      : `No ${pin.repo} release among its newest ${AGED_RELEASE_HORIZON} is at least ${pin.cooldown} days old; skipping ${cli.name}.`;
  return scannable({
    headline,
    lead: "Fix:",
    actions: [["agent shell clis", "take the vendor's latest instead"]],
  });
}

function writeDetail(write: VendorWrite, tail?: string): string {
  const target = write.kind === "link" ? `to ${write.target}` : undefined;
  return [target, write.detail, tail].filter((part) => part !== undefined).join(", ");
}

function wouldWrite(write: VendorWrite): string {
  const detail = writeDetail(write);
  const verb = write.kind === "link" ? "would link" : "would write";
  return `${verb}: ${write.path}${detail === "" ? "" : ` (${detail})`}`;
}

/** On the ledger before the installer runs. */
function discloseWrites(cli: AgentCli, command: InstallerCommand): void {
  for (const write of command.writes) {
    const detail = writeDetail(write, `by the ${cli.name} installer`);
    switch (write.kind) {
      case "file":
        reportWrite(fs.exists(write.path) ? "rewritten" : "created", write.path, detail);
        break;
      case "link":
        reportWrite("linked", write.path, detail);
        break;
      case "value":
        reportValueWrite(write.path, detail);
        break;
      default:
        assertNever(write);
    }
  }
}

/** The installer finished; the destination must prove itself, and a pinned version is checked
 *  against what it proved (a mismatch warns: the vendor's installer decided). */
function judgeInstalled(cli: AgentCli, pin: string | null, proof: Proof): void {
  switch (proof.kind) {
    case "found": {
      if (pin === null || VENDORS[cli.command].releases.kind !== "github") return;
      const judged = judgePin(proof.version, pin);
      if (judged.kind === "other") {
        consola.warn(`${cli.name} proved ${judged.proved}, not the pinned ${pin}.`);
      }
      if (judged.kind === "unverifiable") {
        consola.warn(
          `${cli.name} proved "${proof.version}", a line naming no version to check against the pinned ${pin}.`,
        );
      }
      return;
    }
    case "broken":
      throw new Error(
        `the installer finished, but '${proof.path} --version' did not run (${proof.detail})`,
      );
    case "absent":
      throw new Error(
        `the installer finished, but ${proof.candidate} is absent; rerun 'agent shell clis'`,
      );
    default:
      assertNever(proof);
  }
}

/** Under a dry run the planners after an earlier plan see the files it may create (InstallHost.planned),
 *  so agy's edit of the .bashrc Codex's installer makes first is disclosed as conditional instead of
 *  hidden; a real run plans each install after the previous one ran, so the disk answers there. */
function hostAfterPlans(host: InstallHost, planned: ReadonlySet<string>): InstallHost {
  return fs.dryRunActive() ? { ...host, planned } : host;
}

async function installCli(
  cli: AgentCli,
  setup: CliInstall,
  deps: CliInstallDeps,
  planned: Set<string>,
): Promise<void> {
  const pin = await resolvePin(cli, setup.cooldown, deps);
  if (pin.kind !== "pin") {
    consola.warn(unpinnedMessage(cli, pin));
    return;
  }

  const plan = planCliInstall(cli, pin.value, hostAfterPlans(currentHost(), planned), setup.noSudo);
  if (plan.kind === "refused") {
    consola.warn(plan.message);
    return;
  }
  const { command } = plan;
  for (const write of command.writes) {
    if (write.kind !== "value") planned.add(write.path);
  }
  const searchPath = hostSearchPath();
  if (command.kind === "winget") assertWingetAvailable(deps, searchPath);

  const dry = fs.dryRunActive();
  consola.info(
    scannable({
      headline: `${dry ? "Would install" : "Installing"} ${cli.name} (${pin.label}) through its vendor's installer${dry ? "." : " ..."}`,
      evidence: [`runs: ${command.line}`, ...(dry ? command.writes.map(wouldWrite) : [])],
    }),
  );
  if (dry) return;

  discloseWrites(cli, command);
  const verdict = judgeInstallerExit(command, deps.run(command));
  if (verdict.kind === "failed") throw new Error(verdict.detail);
  if (verdict.kind === "already-current") {
    consola.info(`winget reports ${cli.name} already installed and current (0x8A15002B).`);
  }

  judgeInstalled(cli, pin.value, proveInstalled(cli, deps, hostSearchPath()));
}

/** Best-effort per CLI: a vendor installer that fails, or a CLI that cannot be proven, warns and
 *  the pass goes on, so the surrounding `agent shell` run still wires the integration. */
export async function installAgentClis(
  setup: CliSetup,
  deps: CliInstallDeps = defaultCliInstallDeps(),
): Promise<void> {
  switch (setup.mode) {
    case "verify-only": {
      const searchPath = hostSearchPath();
      for (const cli of AGENT_CLIS) {
        const proof = proveOnPath(cli, deps, searchPath);
        if (proof.kind === "broken") {
          consola.warn(
            `${cli.name}: ${proof.path} is installed, but '${cli.command} --version' did not run (${proof.detail}).`,
          );
        }
        if (proof.kind === "absent") {
          consola.warn(
            `${cli.name} ('${cli.command}') is not installed; \`agent shell clis\` installs it.`,
          );
        }
      }
      return;
    }
    case "install": {
      const planned = new Set<string>();
      for (const cli of AGENT_CLIS) {
        try {
          await installCli(cli, setup, deps, planned);
        } catch (e) {
          consola.warn(
            caught(e, (message) => `Could not install ${cli.name} (${message}); continuing.`),
          );
        }
      }
      return;
    }
    default:
      assertNever(setup);
  }
}
