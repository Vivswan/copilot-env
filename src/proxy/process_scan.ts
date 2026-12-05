// The daemon as the process table shows it: the one signature both scans match, the owner gates
// in front of every signal, and the TERM-then-KILL escalation.
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { consola } from "consola";
import { PROCESS_SCAN_TIMEOUT_MS } from "../lib/os/app_scan.ts";
import { runCaptured } from "../lib/os/command.ts";
import { pidAlive } from "../lib/os/pid.ts";
import { runPowershell } from "../lib/os/powershell.ts";
import { resolveRootHome } from "../store/paths.ts";
import { proxyHome, proxyInstallDir } from "./float/home.ts";
import { PROXY_PACKAGE_NAME } from "./float/version.ts";

// THE daemon signature, pinned by test/proxy/spawn.e2e.test.ts. The sweep SIGKILLs what it matches, so every
// tolerance below biases against false positives: a substring match once killed an agent CLI whose prompt
// text mentioned copilot-api and start. A match needs a whole daemon-shaped invocation:
//   runtime (DAEMON_RUNTIMES)  -> from the process table, never argv text
//   MIDDLE_TOKEN*              -> every token up to the entry is invocation-shaped
//   ENTRY_TOKEN                -> a path segment starting with `copilot-api`
//   `start`                    -> the very next token
// Accepted residual: a runtime whose flag VALUE is a copilot-api-segment path followed by a literal `start`.
//
// MIDDLE_TOKEN's alternatives each consume exactly one whitespace-delimited token and the classes are
// disjoint (a fragment may not start with a dash, or it would overlap the flag class), so middle parsing
// never backtracks combinatorially. A bare word breaks the match: every tolerance for bare words
// re-admits crafted impostor argv.
//   `/Users/John Smith/.bun/bin/bun`  -> two slash fragments, still matches
//   `/x/Bun Runtime Tools/bun`        -> the slash-less `Runtime` breaks it: accepted loss
// ENTRY_TOKEN is the installed package's directory or a COPILOT_API_ENTRY file; a POSIX entry whose own
// name contains a space is an accepted loss.

/** The executable names both scans gate on (isDaemonProcess); a binary renamed on copy is an accepted loss. */
export const DAEMON_RUNTIMES = ["bun", "copilot-env"] as const;

/** The runtimes as one regex alternation, shared by the POSIX and the Windows pattern. */
const RUNTIME_ALTERNATION = DAEMON_RUNTIMES.join("|");

// Disjoint one-token classes, so the middle never backtracks combinatorially; a bare word breaks the match.
const MIDDLE_TOKEN = `run|${RUNTIME_ALTERNATION}|-[^\\s"]*|(?:[^\\s"\\\\/-][^\\s"\\\\/]*)?[\\\\/][^\\s"]*`;

// A path segment STARTING with `copilot-api`, never the bare word (the header above has the accepted losses).
const ENTRY_TOKEN = '[^\\s"]*[\\\\/]copilot-api[^\\s"]*';

/** No quoted forms: ps strips shell quoting, so a literal quote is prompt text and must not bridge bare words. */
const DAEMON_INVOCATION_RE = new RegExp(
  `^\\s*(?:(?:${MIDDLE_TOKEN})\\s+)*${ENTRY_TOKEN}\\s+start(?:\\s|$)`,
);

/** Windows: quoted middle and entry paths admitted; the PS scripts interpolate it VERBATIM (isDaemonCommandLine). */
const DAEMON_CMDLINE_PATTERN =
  `^\\s*(?:"[^"]*[\\\\/](?:${RUNTIME_ALTERNATION})(?:\\.exe)?"|(?:[^\\s"]*[\\\\/])?(?:${RUNTIME_ALTERNATION})(?:\\.exe)?)\\s+` +
  `(?:(?:${MIDDLE_TOKEN}|"[^"]*")\\s+)*` +
  `(?:"[^"]*[\\\\/]copilot-api[^"]*"|${ENTRY_TOKEN})\\s+start(?:\\s|$)`;

/** Case-insensitive like PowerShell's `-match` and its filesystem, so the judgment matches the prefilter. */
const DAEMON_CMDLINE_RE = new RegExp(DAEMON_CMDLINE_PATTERN, "i");

/** What only OUR spawn puts on a daemon's command line, and only for THIS root home: any tool may
 *  run the same package from its own node_modules, and every test suite's scratch root home shares
 *  one checkout, so neither the shape nor a shim path under the checkout tells this root home's
 *  daemon from a sibling suite's decoy or a developer's real one.
 *    preloadRoots -> the one `--preload` the spawn passes is the preload file it wrote under this
 *                    root home's proxy home (daemonPreloadFile), whatever the entry kind
 *    entryRoots   -> the entry is the package's own directory in this proxy home's install */
export interface DaemonOwnership {
  preloadRoots: readonly string[];
  entryRoots: readonly string[];
}

/** Resolved per scan, never at module load: the proxy home follows COPILOT_API_HOME. */
function daemonOwnership(): DaemonOwnership {
  const rootHome = resolveRootHome();
  const packageDir = ["node_modules", ...PROXY_PACKAGE_NAME.split("/")];
  return {
    preloadRoots: [proxyHome(rootHome)],
    entryRoots: [join(proxyInstallDir(rootHome), ...packageDir)],
  };
}

/** The process table's own spelling for a path comparison: separators either way, case-insensitive
 *  on Windows, no trailing separator. */
function pathSpelling(path: string): string {
  const slashed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

/**
 * On a command line the signature already matched, read as text rather than tokens: ps flattens a
 * spaced path into several tokens, and the roots are the one thing known to be verbatim in it.
 *   `--preload <root>/...`            -> the preload file under this root home's proxy home, which
 *                                        only our spawn writes and passes
 *   `<entryRoot>/<no space>  start`   -> the entry under this proxy home's install
 * A double quote may open either path (the Windows CommandLine form).
 */
function isOwnedInvocation(command: string, owned: DaemonOwnership): boolean {
  const line = pathSpelling(command);
  const preloaded = owned.preloadRoots.some((root) =>
    new RegExp(`--preload[= ]"?${RegExp.escape(pathSpelling(root))}/`).test(line),
  );
  if (preloaded) return true;
  return owned.entryRoots.some((root) =>
    new RegExp(
      `(?:^|[\\s"])${RegExp.escape(pathSpelling(root))}/[^\\s"]*"?\\s+start(?:\\s|$)`,
    ).test(line),
  );
}

/** Exported for the impostor/orphan fixtures in test/proxy/spawn.e2e.test.ts.
 *
 *  Both scans gate on the process table's executable name (ps `ucomm`, the WMI image Name) from
 *  DAEMON_RUNTIMES, never on argv text, where a spaced executable path is indistinguishable from
 *  arguments. The daemon is `process.execPath` run as a bun CLI: bun itself in a checkout, the
 *  installed binary (INSTALLED_BINARY_POSIX in src/install/targets.ts, which this layer does not import;
 *  the test pins the two) under a release. A binary copied under another name goes unmatched: an
 *  accepted loss. */
export function isDaemonProcess(
  row: ProcessRow,
  owned: DaemonOwnership = daemonOwnership(),
): boolean {
  if (!(DAEMON_RUNTIMES as readonly string[]).includes(row.ucomm)) return false;
  return DAEMON_INVOCATION_RE.test(row.command) && isOwnedInvocation(row.command, owned);
}

/** The Windows judgment: the PS scripts prefilter on the interpolated pattern, and the command lines
 *  they return are judged HERE, ownership included, so both platforms share one rule
 *  (test/proxy/spawn.e2e.test.ts pins the pattern's semantics).
 *
 *  Windows CommandLine includes argv[0] and quotes paths with spaces (the OS's own convention), so
 *  DAEMON_CMDLINE_PATTERN admits quoted middle and entry forms; the image NAME is gated separately in
 *  the PS scripts. The pattern is interpolated VERBATIM into single-quoted PowerShell `-match` scripts,
 *  and .NET reads it the same way, so DAEMON_CMDLINE_RE pins its semantics from here: case-insensitive
 *  like `-match` and the filesystem it describes, so a path spelled `COPILOT-API` on disk is judged
 *  here as it was prefiltered there. */
export function isDaemonCommandLine(
  command: string,
  owned: DaemonOwnership = daemonOwnership(),
): boolean {
  return DAEMON_CMDLINE_RE.test(command) && isOwnedInvocation(command, owned);
}

/** Also the daemon's drain ceiling; daemon_shutdown.ts keeps its own literal (the spawn e2e test pins the two). */
export const DAEMON_SIGKILL_GRACE_MS = 2_000;

/** Stays one second: the readiness budget counts its ticks in seconds (the cleanup and post-spawn waits reuse it). */
export const LAUNCH_SETTLE_MS = 1_000;

/** One arm per decision the escalation makes, so callers report what happened instead of guessing
 *  from a follow-up pidAlive read. */
export type TerminateVerdict =
  /** Nothing waited for or verified; a dead pid's ESRCH is swallowed, so this arm never claims a
   *  death it did not observe. */
  | "term-only"
  /** No longer alive at the KILL boundary (the TERM sufficed, or it was already gone). */
  | "died-in-grace"
  /** classify answered "yes", or the deliberate kill-on-"unknown" (same signal, same standing, so no
   *  separate arm). */
  | "killed"
  /** A confident "no" at the KILL boundary: OUR daemon died inside the grace and the OS recycled the
   *  pid onto a foreign process, which was spared. The tracked daemon is provably gone. */
  | "refused-reused-pid";

/**
 * The caller proves `pid` is OURS before calling, but that authorizes the SIGTERM only: the grace is
 * long enough for the OS to recycle a died-in-grace pid, so the KILL re-proves identity at its own
 * signal boundary (the rule stopLockHolder and the orphan sweep in launch_cleanup.ts share).
 * `classify` is the test seam.
 */
export async function terminatePid(
  pid: number,
  graceMs: number,
  classify: (pid: number) => Promise<"yes" | "no" | "unknown"> = classifyDaemonPid,
): Promise<TerminateVerdict> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  if (!(graceMs > 0)) return "term-only"; // a NaN never escalates
  await sleep(graceMs);
  if (!pidAlive(pid)) return "died-in-grace";
  // Three-state on purpose: a boolean isCopilotApiPid re-check would read a FAILED scan as "not ours"
  // and strand the stop behind a flaky process table.
  const verdict = await classify(pid);
  if (verdict === "no") {
    consola.warn(
      `Not escalating pid ${pid} to SIGKILL: it no longer identifies as our copilot-api daemon, and the pid may now belong to a different process.`,
    );
    return "refused-reused-pid";
  }
  // "unknown" KILLs deliberately: every terminatePid caller gated its TERM on an identity read at least
  // as demanding as this gate, and refusing would strand every stop behind a transient scan failure,
  // permanently so where identity is never readable (a restricted token, e.g. Windows Constrained
  // Language Mode).
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  return "killed";
}

/** "unproven" rides to the consumer (listUntrackedOrphans SAYS the sweep is skipped) instead of a
 *  broken process table silently reading as "no orphans". */
export function getOrphanPids(myPid: number, myPpid: number): Promise<number[] | "unproven"> {
  return scanCopilotApiPids().then((scan) =>
    scan === "unproven" ? scan : scan.filter((p) => p !== myPid && p !== myPpid),
  );
}

/** Gates a signal on a pid read from state, so a failed scan reads false: never signal what this
 *  host cannot prove. */
export async function isCopilotApiPid(pid: number): Promise<boolean> {
  return (await listCopilotApiPids()).includes(pid);
}

/**
 * proxyStatus needs the three states so "unknown" falls back to the port probe instead of reporting
 * a healthy proxy down; the pre-signal gates (isCopilotApiPid) stay boolean because they must never
 * act on an unconfirmed pid.
 *   yes      -> the command line confirms `copilot-api ... start`
 *   no       -> the pid is gone, or an identifiable different process
 *   unknown  -> the OS would not reveal the command line (a sandboxed caller like Codex's packaged app)
 */
export async function classifyDaemonPid(pid: number): Promise<"yes" | "no" | "unknown"> {
  if (process.platform === "win32") return classifyDaemonPidWindows(pid);
  return classifyPidFromRows(await listUserProcesses(), pid, process.pid);
}

/** `selfPid` is the scan's control: a readable `ps -U <uid>` always contains the calling process, so
 *  rows without it prove the scan FAILED (ps error, truncation), which is "unknown", never a confident
 *  "no" a broken `ps` could pass off as "definitely not a daemon". */
function classifyPidFromRows(
  rows: ProcessRow[],
  pid: number,
  selfPid: number,
): "yes" | "no" | "unknown" {
  return classifyPidFromScan(daemonPidsFromRows(rows, selfPid), pid);
}

/** An "unproven" scan is "unknown", never a confident "no"; a COMPLETED scan without `pid` is exactly
 *  the confident "no" the kill gates exist to mint. Shared by the POSIX row judgment and the win32
 *  owner composition so the two cannot drift on how a failed look reads. */
export function classifyPidFromScan(
  scan: number[] | "unproven",
  pid: number,
): "yes" | "no" | "unknown" {
  if (scan === "unproven") return "unknown";
  return scan.includes(pid) ? "yes" : "no";
}

/**
 * On Windows classifyDaemonPidWindows judges only the command line, and the owner-filtered scan is what
 * keeps an elevated shell from signalling ANOTHER user's daemon after pid reuse, so a "yes" is re-checked
 * against it; POSIX needs no second scan (`ps -U` is already owner-filtered). A FAILED owner scan
 * composes to "unknown", so no owner-gated "yes" is ever minted from a scan that did not run.
 */
export async function classifyOwnedDaemonPid(pid: number): Promise<"yes" | "no" | "unknown"> {
  const cls = await classifyDaemonPid(pid);
  if (cls !== "yes" || process.platform !== "win32") return cls;
  return classifyPidFromScan(await scanCopilotApiPids(), pid);
}

async function classifyDaemonPidWindows(pid: number): Promise<"yes" | "no" | "unknown"> {
  const look = await lookupCommandLineWindows(pid);
  if (look.kind === "unproven") return "unknown";
  if (look.kind === "absent") return "no";
  return isDaemonCommandLine(look.command) ? "yes" : "no";
}

export type CommandLineLookup =
  | { kind: "found"; command: string }
  /** No such pid in the table read: gone, or (on POSIX, where `ps -U` is owner-filtered) another
   *  user's. */
  | { kind: "absent" }
  /** The table could not be read (a failed `ps`, a restricted token): never "absent". */
  | { kind: "unproven" };

/** One pid's command line as the process table shows it, read where the pre-signal gates read
 *  theirs: `ps -U <uid>` on POSIX (this user's processes), Win32_Process on Windows (any user's). */
export async function lookupCommandLine(pid: number): Promise<CommandLineLookup> {
  if (process.platform === "win32") return lookupCommandLineWindows(pid);
  const rows = await listUserProcesses();
  if (!rows.some((row) => row.pid === process.pid)) return { kind: "unproven" };
  const row = rows.find((candidate) => candidate.pid === pid);
  return row === undefined ? { kind: "absent" } : { kind: "found", command: row.command };
}

async function lookupCommandLineWindows(pid: number): Promise<CommandLineLookup> {
  // The SPECIFIC pid is queried so a different process (CommandLine present, judged by the caller)
  // is told apart from an unreadable one (CommandLine null: a restricted token); `pid` is our own
  // integer, so inlining it is safe. CIM errors are non-terminating (an empty $p and exit 0, which
  // would flatten into "absent"), so the query is trapped to exit non-zero and read "unproven".
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    `try { $p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' } catch { exit 1 }; ` +
    "if (-not $p) { 'no' } " +
    "elseif ([string]::IsNullOrEmpty($p.CommandLine)) { 'unknown' } " +
    `else { 'cmd:' + ${base64CommandLine("$p")} }`;
  const { exitCode, stdout } = await runPowershell(script);
  if (exitCode !== 0) return { kind: "unproven" };
  const answer = stdout.trim();
  if (answer === "no") return { kind: "absent" };
  if (answer.startsWith("cmd:")) {
    return { kind: "found", command: decodeCommandLine(answer.slice(4)) };
  }
  return { kind: "unproven" };
}

/** A command line crosses the PowerShell boundary base64-encoded: an argument may itself carry a
 *  newline or a tab, which would otherwise split one record into two and lend a pid to text. */
function base64CommandLine(variable: string): string {
  return `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${variable}.CommandLine))`;
}

function decodeCommandLine(base64: string): string {
  return Buffer.from(base64.trim(), "base64").toString("utf8");
}

/** "unproven" when the scan itself failed: POSIX proves completion via the selfPid control
 *  (daemonPidsFromRows), Windows via the script's exit code. */
function scanCopilotApiPids(): Promise<number[] | "unproven"> {
  return process.platform === "win32"
    ? scanCopilotApiPidsWindows()
    : listUserProcesses().then((rows) => daemonPidsFromRows(rows, process.pid));
}

/** The failure arm flattens to "nobody", KEPT for isCopilotApiPid, whose boolean consumers gate signals
 *  and must read a failed scan as "not ours". Consumers that can report use scanCopilotApiPids. */
function listCopilotApiPids(): Promise<number[]> {
  return scanCopilotApiPids().then((scan) => (scan === "unproven" ? [] : scan));
}

const WINDOWS_DAEMON_IMAGES = DAEMON_RUNTIMES.map((runtime) => `${runtime}.exe`);

async function scanCopilotApiPidsWindows(): Promise<number[] | "unproven"> {
  // WMI through Get-CimInstance: `ps` has no portable command-line column and `wmic` is removed on newer
  // Windows. Single quotes only, so the script passes through argv quoting unmangled.

  // Owner-filtered like the POSIX `ps -U <uid>`: from an elevated shell the orphan sweep would otherwise
  // kill OTHER users' daemons. The env vars, not `[WindowsIdentity]::GetCurrent()`, which Constrained
  // Language Mode blocks; Domain too, so a local and a domain account with one username do not collide.
  // A process whose owner cannot be read is skipped rather than signalled.
  const nameTest = WINDOWS_DAEMON_IMAGES.map((image) => `$_.Name -eq '${image}'`).join(" -or ");
  // Trapped to exit non-zero on a wholesale failure: CIM errors are non-terminating, so an untrapped
  // access-denied would exit 0 with no pids and read as an empty machine. The per-process GetOwner
  // SilentlyContinue stays (an explicit -ErrorAction overrides the Stop preference): skipping ONE
  // unattributable process is that filter's contract.
  const script =
    "$ErrorActionPreference = 'Stop'; try { " +
    "Get-CimInstance Win32_Process | Where-Object { " +
    `(${nameTest}) ` +
    `-and $_.CommandLine -match '${DAEMON_CMDLINE_PATTERN}' ` +
    "} | Where-Object { " +
    "$o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction SilentlyContinue; " +
    "$o -and $o.ReturnValue -eq 0 -and $o.User -eq $env:USERNAME -and $o.Domain -eq $env:USERDOMAIN " +
    `} | ForEach-Object { "$($_.ProcessId) " + ${base64CommandLine("$_")} } ` +
    "} catch { exit 1 }";
  const { exitCode, stdout } = await runPowershell(script);
  if (exitCode !== 0) return "unproven";

  // The pattern prefiltered in PowerShell; ownership is judged here, like the POSIX rows. One
  // record per line by construction: a pid, a space, base64.
  const pids: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const record = /^\s*(\d+) ([A-Za-z0-9+/=]+)\s*$/.exec(line);
    if (record === null) continue;
    const pid = Number.parseInt(record[1] as string, 10);
    if (isDaemonCommandLine(decodeCommandLine(record[2] as string))) pids.push(pid);
  }
  return pids;
}

/** `ucomm` is the executable name as the process table reports it; the runtime gate reads THIS, never
 *  argv text. */
interface ProcessRow {
  pid: number;
  ucomm: string;
  command: string;
}

/** Only the leading columns are split off: the command line may itself contain runs of spaces. Lines
 *  not pid-prefixed (a header, a wrapped continuation) are dropped rather than guessed at, and an
 *  executable named with spaces splits wrong and simply never reads as a runtime. */
export function parseProcessRows(stdout: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)\s+(\S.*)$/.exec(line);
    if (match === null) continue;
    rows.push({
      pid: Number.parseInt(match[1] as string, 10),
      ucomm: match[2] as string,
      command: match[3] as string,
    });
  }
  return rows;
}

/**
 * `-U <uid>` restricts the scan to OUR processes on both BSD and procps: the orphan sweep SIGKILLs what
 * this feeds, so an elevated shell must never see another user's daemons. `-ww` asks for the whole
 * command line: a piped `ps` otherwise cuts each row at an exported COLUMNS, and the gates read argv.
 * Any failure (including a user with no processes, where `ps` exits non-zero) degrades to no rows,
 * which the selfPid control downstream reads as a FAILED scan; the raised maxBuffer keeps a
 * process-heavy listing out of that path.
 */
async function listUserProcesses(): Promise<ProcessRow[]> {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  const { exitCode, stdout } = await runCaptured(
    "ps",
    ["-ww", "-U", String(uid), "-o", "pid=,ucomm=,args="],
    { timeoutMs: PROCESS_SCAN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
  );
  if (exitCode !== 0) return [];
  return parseProcessRows(stdout);
}

/** The ownership roots are resolved once per scan, not per row. */
function posixDaemonPids(rows: ProcessRow[]): number[] {
  const owned = daemonOwnership();
  return rows.filter((row) => isDaemonProcess(row, owned)).map((row) => row.pid);
}

/** Same control as classifyPidFromRows: rows without `selfPid` prove the scan FAILED, which is
 *  "unproven", never an empty list a broken `ps` could pass off as "no daemons anywhere". */
export function daemonPidsFromRows(rows: ProcessRow[], selfPid: number): number[] | "unproven" {
  if (!rows.some((row) => row.pid === selfPid)) return "unproven";
  return posixDaemonPids(rows);
}
