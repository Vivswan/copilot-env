// Installing the agent CLIs (`agent shell clis`): each through its vendor's own installer, the
// `--cooldown` pin resolved per vendor, and the destination proven afterwards, never an older copy
// ahead on PATH.

import { spawnSync } from "node:child_process";
import { delimiter, posix } from "node:path";
import { consola } from "consola";
import {
  AGED_RELEASE_HORIZON,
  type AgedRelease,
  resolveAged,
} from "../../install/resolve-release.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { errMessage } from "../../lib/errors/error.ts";
import { discloseToDryRun } from "../../lib/fs/dry_run.ts";
import * as fs from "../../lib/fs/facade.ts";
import { reportDisclosedWrite, reportValueWrite } from "../../lib/fs/report_write.ts";
import { displayUrl } from "../../lib/net/display_url.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { type CommandLook, childEnv, currentPath, findCommand } from "../../lib/os/command.ts";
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
import { resolveAgedNpm } from "./npm_releases.ts";
import {
  type Artifact,
  COPILOT_RELEASES_URL,
  type InstallerNpmRegistry,
  type InstallHost,
  pathOf,
  physicalPath,
  VENDORS,
  type Vendor,
  type VendorWrite,
} from "./vendors.ts";

/** winget's APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE (0x8A15002B) as a spawn's int32 status. */
export const WINGET_UPDATE_NOT_APPLICABLE = -1978335189;

/** A bare `--cooldown`; distinct from the autoupdate release cooldown, which happens to share the number. */
export const DEFAULT_CLI_COOLDOWN_DAYS = 7;

/** What `--cooldown` resolves for a vendor it cannot or need not pin. */
const LATEST: Pin = { kind: "latest", label: "latest" };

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

/** One vendor installer run; `line` is the vendor's documented spelling, for the narration,
 *  `leadPath` the directories the child's PATH leads with (Vendor.leadPath), `env` the variables
 *  the child gets over this process's: the home the plan read, so the script's `$HOME`
 *  (`$env:USERPROFILE`) and the disclosure name one tree by construction, and the npm registry
 *  copilot-env hands an installer that downloads from one (`registry`, Vendor.npmRegistry; null
 *  for one that downloads from none). */
export interface InstallerCommand {
  cli: CliCommand;
  kind: "posix" | "powershell" | "winget";
  file: string;
  args: string[];
  line: string;
  leadPath: readonly string[];
  env: Record<string, string>;
  registry: InstallerNpmRegistry | null;
  writes: VendorWrite[];
}

export type InstallPlan =
  { kind: "run"; command: InstallerCommand } | { kind: "refused"; message: ScannableMessage };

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

  /** The reads behind `--cooldown`: GitHub Releases, the npm registry, and a HEAD at a vendor's download URL before a pin is announced. */
  fetch: Fetch;

  /** The PATH walk over `path`, the PATH an installer may just have changed. */
  look(command: string, path: string): CommandLook;

  /** `<path> --version` with `searchPath` as the child's PATH. */
  version(path: string, searchPath: string): VersionProof;

  /** The host the plans read (currentHost); a fixture pins what the real probe would decide, the arch. */
  host(): InstallHost;
}

/** `candidate` is the vendor's install path nothing was found at. */
type Proof =
  | { kind: "found"; version: string }
  | { kind: "broken"; path: string; detail: string }
  | { kind: "absent"; candidate: string };

/** The verify-only pass's outcomes: a Proof, or a dry run's found binary with first-run writes, planned and not run. */
type VerifyProof = Proof | { kind: "unchecked"; path: string };

/** What `--cooldown` resolved for one vendor (see Vendor): the vendor's latest, a channel the
 *  installer takes in a version's place, a version the proof compares against (`env`: the
 *  installer's own variable already names it, so the line stays bare), or the headline saying why
 *  nothing could be pinned. */
export type Pin =
  | { kind: "latest"; label: string }
  | { kind: "channel"; value: string; label: string }
  | { kind: "version"; value: string; label: string; source: "cooldown" | "env" }
  /** `fallback`: what a bare `agent shell clis` takes instead, the vendor's latest or the version
   *  the shell's own variable pins, so the advice is true as written. */
  | { kind: "skipped"; headline: string; fallback: string };

/** What the installer's line spells for `pin`: nothing for latest, nothing for a version the
 *  environment already carries, else the value. Exported for the tests. */
export function spelledPin(pin: Exclude<Pin, { kind: "skipped" }>): string | null {
  if (pin.kind === "latest") return null;
  if (pin.kind === "version" && pin.source === "env") return null;
  return pin.value;
}

/** The vendors' rows with every file, link, and removal row under the real path of its directory
 *  (physicalPath: a home under a symlinked /home, macOS's /private), the entry's own name kept,
 *  decided here once for every planner. The name stays because an installer that moves a binary, a
 *  shim, or a staged config over a link, or links and unlinks an alias, replaces the entry, not its
 *  target; a row written through its link (an rc file, Grok's config.toml) comes from its planner
 *  resolved to the end (physicalPath), and this pass leaves it so. A directory row keeps its
 *  trailing separator. Windows rows stay as spelled: the vendors' Windows steps follow no links. */
function canonicalWrites(host: InstallHost, writes: readonly VendorWrite[]): VendorWrite[] {
  if (host.platform === "win32") return [...writes];
  return writes.map((write) => {
    if (write.kind === "value") return write;
    const directory = write.path.length > 1 && write.path.endsWith("/");
    const bare = directory ? write.path.slice(0, -1) : write.path;
    const parent = physicalPath(host, posix.dirname(bare));
    return { ...write, path: `${posix.join(parent, posix.basename(bare))}${directory ? "/" : ""}` };
  });
}

/** The POSIX line runs under `bash -o pipefail`, so a curl that fails leaves no exit 0 behind
 *  it. */
export function planCliInstall(
  cli: AgentCli,
  pin: string | null,
  host: InstallHost,
  noSudo: boolean,
): InstallPlan {
  const vendor: Vendor = VENDORS[cli.command];
  const refusal = vendor.refusal?.(host) ?? null;
  if (refusal !== null) return { kind: "refused", message: refusal };

  // The binary's own first-run rows (Vendor.firstRun) follow the installer's: the proof runs it.
  const binary = installedBinaryPath(cli, host);
  const writes = canonicalWrites(host, [...vendor.writes(host, binary), ...vendor.firstRun(host)]);
  const leadPath = vendor.leadPath?.(host) ?? [];
  const registry = vendor.npmRegistry?.(host) ?? null;
  const env: Record<string, string> =
    host.platform === "win32" ? { USERPROFILE: host.home } : { HOME: host.home };
  // A registry the shell names stays the shell's variable; one copilot-env read is handed over.
  if (registry?.source === "configured") env.NPM_CONFIG_REGISTRY = registry.url;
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
        leadPath,
        env,
        registry,
        writes,
      },
    };
  }

  const windows = vendor.windows;
  if (windows.kind !== "winget") {
    const line = windows.line(pin, host);
    return {
      kind: "run",
      command: {
        cli: cli.command,
        kind: "powershell",
        file: "powershell",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", line],
        line,
        leadPath,
        env,
        registry,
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
      leadPath,
      env,
      registry,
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
  const spawn = (env: Record<string, string>): InstallerResult =>
    // biome-ignore lint/plugin/no_unbounded_child_spawn: a vendor installer runs for the user on inherited stdio
    spawnSync(command.file, command.args, { stdio: "inherit", env });
  const edits = { leadPath: command.leadPath, extra: command.env };
  if (command.kind === "powershell") return withPowershellChildEnv("powershell", spawn, edits);
  return spawn(childEnv(edits));
}

export function defaultCliInstallDeps(): CliInstallDeps {
  return { run: runInstaller, fetch, look: findCommand, version: cliVersion, host: currentHost };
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

/** The verify-only probe of a binary found at `path`: its first-run writes (Vendor.firstRun) on
 *  the ledger first, as the install pass puts the plan's before its installer. A dry run plans
 *  them and runs no binary that has any, since the run would make them in the real home; a binary
 *  with none is probed, as nothing of it writes. */
function proveFound(
  cli: AgentCli,
  deps: CliInstallDeps,
  host: InstallHost,
  path: string,
  searchPath: string,
  tail: string,
): VerifyProof {
  const vendor: Vendor = VENDORS[cli.command];
  const firstRun = canonicalWrites(host, vendor.firstRun(host));
  const unchecked = fs.dryRunActive() && firstRun.length > 0;
  const clause = "its version unchecked in the dry run";
  discloseWrites(
    cli,
    unchecked
      ? firstRun.map((write) => ({
          ...write,
          detail: write.detail === undefined ? clause : `${write.detail}, ${clause}`,
        }))
      : firstRun,
  );
  if (unchecked) return { kind: "unchecked", path };
  return proveBinary(cli, deps, path, searchPath, tail);
}

/** For a CLI nobody just installed: the look over PATH, then over the vendor's bin dir (an
 *  installer's PATH edit lands in new shells, not this process), the same look resolveAgentCli
 *  takes, so a directory or an unrunnable file at the vendor's path reads as absent, never as a
 *  binary. */
function proveOnPath(
  cli: AgentCli,
  deps: CliInstallDeps,
  searchPath: string,
  host: InstallHost,
): VerifyProof {
  const vendor: Vendor = VENDORS[cli.command];
  const onPath = classifyAgentCli(cli.command, deps.look(cli.command, searchPath));
  const offPath = onPath.kind === "absent";
  const look = offPath
    ? classifyAgentCli(cli.command, deps.look(cli.command, vendor.binDir(host)))
    : onPath;
  switch (look.kind) {
    case "command-script":
      return { kind: "broken", path: look.path, detail: look.note };
    case "absent":
      return { kind: "absent", candidate: installedBinaryPath(cli, host) };
    case "found":
      return proveFound(
        cli,
        deps,
        host,
        look.path,
        searchPath,
        offPath ? notOnPathTail(look.path) : ".",
      );
    default:
      return assertNever(look);
  }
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
  { kind: "pinned" } | { kind: "other"; proved: string } | { kind: "unverifiable" };

export function judgePin(line: string, pin: string): PinJudgement {
  const proved = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(line)?.[0];
  const same = proved === undefined ? null : sameVersion(proved, pin);
  if (proved === undefined || same === null) return { kind: "unverifiable" };
  return same ? { kind: "pinned" } : { kind: "other", proved };
}

/** One dated listing `--cooldown` picks from: a GitHub repo's releases or an npm package's
 *  versions, with the words its headlines use. */
interface AgedListing {
  /** The pin as the installer takes it, from the picked tag. */
  version(tag: string): string;

  /** What one pick is called: a release, or a version. */
  unit: string;

  /** The listing, possessive, for the headline saying it could not be read. */
  listing: string;

  /** The candidates, for the headline saying none was old enough. */
  candidates: string;
}

function pinFromAged(
  cli: AgentCli,
  aged: AgedRelease,
  cooldown: number,
  of: AgedListing,
  fallback: string,
): Pin {
  switch (aged.kind) {
    case "release": {
      const value = of.version(aged.release.tag);
      return {
        kind: "version",
        value,
        label: `${value}, the newest ${of.unit} at least ${cooldown} days old`,
        source: "cooldown",
      };
    }
    case "none":
      return {
        kind: "skipped",
        headline: `No ${of.candidates} is at least ${cooldown} days old; skipping ${cli.name}.`,
        fallback,
      };
    case "unread":
      return {
        kind: "skipped",
        headline: `Could not read ${of.listing} to pick one at least ${cooldown} days old; skipping ${cli.name}.`,
        fallback,
      };
    default:
      return assertNever(aged);
  }
}

/** The status a HEAD answers, or null for one that threw (offline, a refused connection). */
async function headStatus(url: string, fetchImpl: Fetch): Promise<number | null> {
  try {
    return (await fetchImpl(url, { method: "HEAD" })).status;
  } catch {
    return null;
  }
}

/** The pointer's body as each installer tests it: bash's command substitution strips every
 *  trailing LF and nothing else (a CR stays), PowerShell tests the raw string; what remains must
 *  be non-empty. */
function pointerBodyAnswers(body: string, platform: NodeJS.Platform): boolean {
  const tested = platform === "win32" ? body : body.replace(/\n+$/, "");
  return tested !== "";
}

/** Whether the channel pointer answers as the host's installer reads it: a GET whose body passes
 *  pointerBodyAnswers. A 204, an empty body, or (on POSIX) bare LFs send it to the fallback host
 *  whatever the status, and so does a request that fails. */
async function pointerAnswers(
  url: string,
  fetchImpl: Fetch,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    const response = await fetchImpl(url, { method: "GET" });
    if (response.status < 200 || response.status >= 300) return false;
    return pointerBodyAnswers(await response.text(), platform);
  } catch {
    return false;
  }
}

/** Whether the vendor's download for a pin is there, found as its installer finds it: for an
 *  installer with a fallback host the channel pointer decides the host (x.ai while it answers,
 *  else the fallback), then each URL is asked with a HEAD in the installer's order. `missing` only
 *  when every one answered 404; a 5xx, or a request that threw, leaves the question open, never
 *  "no build". */
async function artifactAnswers(
  artifact: Artifact,
  fetchImpl: Fetch,
  platform: NodeJS.Platform,
): Promise<"found" | "missing" | "unverified"> {
  const { fallback } = artifact;
  const urls =
    fallback === undefined || (await pointerAnswers(fallback.pointer, fetchImpl, platform))
      ? artifact.urls
      : fallback.urls;
  let everyMissing = true;
  for (const url of urls) {
    const status = await headStatus(url, fetchImpl);
    if (status !== null && status >= 200 && status < 300) return "found";
    if (status !== 404) everyMissing = false;
  }
  return everyMissing ? "missing" : "unverified";
}

/** What a bare `agent shell clis` installs for this vendor on this host: the version its own
 *  variable pins, else its latest; the skip advice names it. */
function bareRunTakes(vendor: Vendor, host: InstallHost): string {
  const inherited = vendor.inheritedPin?.(host) ?? null;
  if (inherited === null) return "take the vendor's latest instead";
  return `take ${inherited.variable}=${inherited.value} from this shell instead`;
}

/** No cooldown is the vendor's latest, or the version its installer reads from the environment
 *  (Vendor.inheritedPin), carried as the pin the proof compares with and nothing on the line. A
 *  cooldown of 0 still means a GitHub or npm vendor's newest stable release, and the vendor's
 *  plain latest for the other two kinds. An npm pin is announced only once the vendor's download
 *  for it is found on this host; otherwise the vendor is skipped, never moved to a fresher
 *  version. Exported for the tests. */
export async function resolvePin(
  cli: AgentCli,
  cooldown: number | null,
  deps: CliInstallDeps,
  host: InstallHost,
): Promise<Pin> {
  const vendor: Vendor = VENDORS[cli.command];
  const fallback = bareRunTakes(vendor, host);
  if (cooldown === null) {
    const inherited = vendor.inheritedPin?.(host) ?? null;
    if (inherited === null) return LATEST;
    return {
      kind: "version",
      value: inherited.value,
      label: `${inherited.variable}=${inherited.value} in this shell`,
      source: "env",
    };
  }

  const { releases } = vendor;
  switch (releases.kind) {
    case "channel":
      return cooldown > 0
        ? { kind: "channel", value: releases.pin, label: releases.label }
        : LATEST;
    case "none":
      return cooldown > 0 ? { kind: "latest", label: releases.label } : LATEST;
    case "github": {
      const aged = await resolveAged(releases.repo, cooldown, { fetchImpl: deps.fetch });
      return pinFromAged(
        cli,
        aged,
        cooldown,
        {
          version: releases.version,
          unit: "release",
          listing: `${releases.repo.repo}'s releases`,
          candidates: `${releases.repo.repo} release among its newest ${AGED_RELEASE_HORIZON}`,
        },
        fallback,
      );
    }
    case "npm": {
      const aged = await resolveAgedNpm(releases.package, cooldown, { fetchImpl: deps.fetch });
      const pin = pinFromAged(
        cli,
        aged,
        cooldown,
        {
          version: (tag) => tag,
          unit: "version",
          listing: `${releases.package}'s versions on npm`,
          candidates: `${releases.package} version on npm`,
        },
        fallback,
      );
      if (pin.kind !== "version") return pin;

      // The decoders the installer would find on the PATH it inherits.
      const has = (tool: string): boolean => deps.look(tool, currentPath()).kind === "found";
      const artifact = releases.artifacts(pin.value, host, has);
      const answer = await artifactAnswers(artifact, deps.fetch, host.platform);
      if (answer === "found") return pin;
      const headline =
        answer === "missing"
          ? `No ${artifact.name} to download for ${cli.name} (${pin.label}); skipping ${cli.name}.`
          : `Could not check that ${artifact.name} is there to download for ${cli.name} (${pin.label}); skipping ${cli.name}.`;
      return { kind: "skipped", headline, fallback };
    }
    default:
      return assertNever(releases);
  }
}

function unpinnedMessage(pin: Extract<Pin, { kind: "skipped" }>): ScannableMessage {
  return scannable({
    headline: pin.headline,
    lead: "Fix:",
    actions: [["agent shell clis", pin.fallback]],
  });
}

/** Who makes a write: the installer, unless the row signs it copilot-env's own removal or the binary's first run (VendorWrite.by). */
function writer(cli: AgentCli, write: VendorWrite): string {
  if (write.kind === "remove" && write.by !== undefined) return write.by;
  if (write.kind === "file" && write.by === "first-run") return `the ${cli.name}'s first run`;
  return `the ${cli.name} installer`;
}

/** The ledger's parenthesis for a write: the link's target, the row's detail, then who makes it (writer). */
function writeDetail(cli: AgentCli, write: VendorWrite): string {
  const target = write.kind === "link" ? `to ${write.target}` : undefined;
  return [target, write.detail, `by ${writer(cli, write)}`]
    .filter((part) => part !== undefined)
    .join(", ");
}

/** The ledger's verb for a write before the installer runs. A file an earlier installer may
 *  create (`earlier`, InstallHost.planned: a dry run only) reads as rewritten, as the disk would
 *  say once that installer ran. */
function disclosedKind(
  write: VendorWrite,
  earlier: ReadonlySet<string>,
): "created" | "rewritten" | "linked" | "deleted" {
  switch (write.kind) {
    case "file":
      return fs.exists(write.path) || earlier.has(write.path) ? "rewritten" : "created";
    case "link":
      return "linked";
    case "value":
      return "rewritten";
    case "remove":
      return "deleted";
    default:
      return assertNever(write);
  }
}

/** On the ledger before the installer runs; under a dry run, on the plan: the installer is a
 *  process outside the fs seam, so its writes reach the plan by this disclosure alone, and both
 *  print one line per row (three installers appending to one rc file are three lines). A row
 *  signed by copilot-env (VendorWrite.by) lands through the seam, which names it as it lands;
 *  only the plan needs it told, since the entry the installer makes never reaches the overlay. */
function discloseWrites(
  cli: AgentCli,
  writes: readonly VendorWrite[],
  earlier: ReadonlySet<string> = new Set(),
): void {
  const dry = fs.dryRunActive();
  for (const write of writes) {
    const own = write.kind === "remove" && write.by !== undefined;
    if (own && !dry) continue;

    const detail = writeDetail(cli, write);
    const kind = disclosedKind(write, earlier);
    if (dry) discloseToDryRun({ kind, path: write.path, detail });
    else if (write.kind === "value") reportValueWrite(write.path, detail);
    else reportDisclosedWrite(kind, write.path, detail);
  }
}

/** The installer finished; the destination must prove itself, and a pinned version is checked
 *  against what it proved (a mismatch warns: the vendor's installer decided). */
function judgeInstalled(cli: AgentCli, pin: Pin, proof: Proof): void {
  switch (proof.kind) {
    case "found": {
      // Only a version compares: a channel (Claude's `stable`) names none, latest has none to check.
      if (pin.kind !== "version") return;
      const judged = judgePin(proof.version, pin.value);
      if (judged.kind === "other") {
        consola.warn(`${cli.name} proved ${judged.proved}, not the pinned ${pin.value}.`);
      }
      if (judged.kind === "unverifiable") {
        consola.warn(
          `${cli.name} proved "${proof.version}", a line naming no version to check against the pinned ${pin.value}.`,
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

/** The removals copilot-env itself makes once the installer finished (VendorWrite.by), each only
 *  while the entry is the vendor's own alias (Vendor.ownsAlias), never over a file of someone
 *  else's. The seam prints the ledger line as each lands, with the row's own detail. */
function removeOwnAliases(cli: AgentCli, command: InstallerCommand, host: InstallHost): void {
  const vendor: Vendor = VENDORS[cli.command];
  for (const write of command.writes) {
    if (write.kind !== "remove" || write.by === undefined) continue;
    if (vendor.ownsAlias?.(host, write.path) !== true) continue;
    fs.rm(write.path, { detail: writeDetail(cli, write) });
  }
}

/** Under a dry run the planners after an earlier plan see the files it may create (InstallHost.planned),
 *  so agy's edit of the .bashrc Codex's installer makes first is disclosed as conditional instead of
 *  hidden; a real run plans each install after the previous one ran, so the disk answers there. */
function hostAfterPlans(host: InstallHost, planned: ReadonlySet<string>): InstallHost {
  return fs.dryRunActive() ? { ...host, planned } : host;
}

/** The narration's line naming the npm registry an installer downloads from and how it was
 *  decided (InstallerNpmRegistry), the URL shown as displayUrl shows one, never with a credential
 *  in it; none for an installer that downloads from no npm registry. Exported for the tests. */
export function registryEvidence(registry: InstallerNpmRegistry | null): string[] {
  if (registry === null) return [];

  const from = `downloads from ${displayUrl(registry.url)}`;
  switch (registry.source) {
    case "shell":
      return [`${from}, the npm registry ${registry.variable} names in this shell`];
    case "configured": {
      const read =
        registry.via === "npm"
          ? "the npm registry npm is configured for (npm config get registry)"
          : "the npm registry ~/.npmrc names (npm answered none)";
      return [`${from}, ${read}, handed to it as NPM_CONFIG_REGISTRY`];
    }
    case "default": {
      const why =
        registry.ignored === null
          ? "this shell names no npm registry, and neither npm nor ~/.npmrc gave a usable one"
          : `${registry.ignored} in this shell is no http(s) URL, which it ignores`;
      return [`${from}, its default: ${why}`];
    }
    default:
      return assertNever(registry);
  }
}

async function installCli(
  cli: AgentCli,
  setup: CliInstall,
  deps: CliInstallDeps,
  planned: Set<string>,
): Promise<void> {
  const host = deps.host();
  const pin = await resolvePin(cli, setup.cooldown, deps, host);
  if (pin.kind === "skipped") {
    consola.warn(unpinnedMessage(pin));
    return;
  }

  const planHost = hostAfterPlans(host, planned);
  const plan = planCliInstall(cli, spelledPin(pin), planHost, setup.noSudo);
  if (plan.kind === "refused") {
    consola.warn(plan.message);
    return;
  }
  const { command } = plan;
  const searchPath = hostSearchPath();
  if (command.kind === "winget") assertWingetAvailable(deps, searchPath);

  const dry = fs.dryRunActive();
  // The PATH lead is named beside the line: a copied line behaves the same only with it.
  const lead =
    command.leadPath.length === 0
      ? []
      : [`with PATH led by ${command.leadPath.join(delimiter)}, the rest this shell's`];
  // The headline names who assembled the command: the vendor, or copilot-env where it has no PowerShell installer.
  const vendor: Vendor = VENDORS[cli.command];
  const through =
    host.platform === "win32" && vendor.windows.kind === "steps"
      ? "copilot-env's PowerShell port of its vendor's install steps"
      : "its vendor's installer";
  consola.info(
    scannable({
      headline: `${dry ? "Would install" : "Installing"} ${cli.name} (${pin.label}) through ${through}${dry ? "." : " ..."}`,
      evidence: [`runs: ${command.line}`, ...lead, ...registryEvidence(command.registry)],
    }),
  );
  // Disclosed before this installer's own paths join `planned`: what it creates itself is no
  // earlier installer's.
  discloseWrites(cli, command.writes, planHost.planned);
  for (const write of command.writes) {
    if (write.kind !== "value") planned.add(write.path);
  }
  if (dry) return;

  const verdict = judgeInstallerExit(command, deps.run(command));
  if (verdict.kind === "failed") throw new Error(verdict.detail);
  if (verdict.kind === "already-current") {
    consola.info(`winget reports ${cli.name} already installed and current (0x8A15002B).`);
  }
  removeOwnAliases(cli, command, host);

  judgeInstalled(cli, pin, proveInstalled(cli, deps, hostSearchPath()));
}

/** The verify-only pass's line for one CLI; a found one already spoke for itself (proveBinary). */
function reportVerifyProof(cli: AgentCli, proof: VerifyProof): void {
  switch (proof.kind) {
    case "found":
      return;
    case "unchecked":
      consola.info(
        `${cli.name}: ${proof.path}, its version unchecked in the dry run (a run would write the files the plan names).`,
      );
      return;
    case "broken":
      consola.warn(
        `${cli.name}: ${proof.path} is installed, but '${cli.command} --version' did not run (${proof.detail}).`,
      );
      return;
    case "absent":
      consola.warn(
        `${cli.name} ('${cli.command}') is not installed; \`agent shell clis\` installs it.`,
      );
      return;
    default:
      assertNever(proof);
  }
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
      const host = deps.host();
      for (const cli of AGENT_CLIS) {
        reportVerifyProof(cli, proveOnPath(cli, deps, searchPath, host));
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
