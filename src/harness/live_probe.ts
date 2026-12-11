// The live "does Copilot Direct work for THIS credential?" probe behind `agent profile sync --codex` /
// `agent profile sync --claude` auto-detect. Not every account or token may use Direct, so rather than guess it
// writes a throwaway direct config into a temp home and runs the agent CLI's own read-only smoke
// prompt against it; exit 0 means Direct works (a descriptor may supply a reply predicate that
// exit 0 alone does not satisfy). The command boundary ensured a credential is stored before this
// runs, and the temp config resolves it the way the real wiring will.
//
//   model hops   -> the smoke's models come from the agent's own alias, its pick over Copilot's
//                   /models, or the user's probe.*-model key (src/copilot/endpoint_smoke.ts),
//                   never from the model the CLI would choose on its own: a saved default the
//                   account cannot use must not decide the verdict
//   CLI present  -> smoke prompt pinned to the first hop (catalog-free for an alias); a MODEL
//                   rejection fetches the catalog and runs the second hop once, any other failure
//                   (auth, network, 5xx, timeout) stops -> Direct on a pass, else the local proxy
//                   with the last reason
//   CLI absent   -> one minimal call to the wire with the wire pick, else the proxy
//   CLI too old  -> Copilot's "does not support this model; version X or newer is required" reply
//                   is no verdict: the probe throws CliTooOldError and the command exits 1 with the
//                   repair, nothing recorded or written
//
//   a provider env var in the shell        -> dropped, so a leaked export cannot hijack auth
//   the caller's cwd                       -> replaced by the temp home, so a project's own
//                                             .claude/settings.json or codex trust never colours it

import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DirectSmoke } from "../copilot/endpoint_smoke.ts";
import { removeScratchDir, type ScratchDir, scratchDir } from "../lib/fs/facade.ts";
import type { Fetch } from "../lib/net/fetch.ts";
import { childEndReason, waitForChild } from "../lib/os/child_wait.ts";
import { childEnv, currentPath, findCommand } from "../lib/os/command.ts";
import { createStderrLogger } from "../lib/terminal/logger.ts";
import { caught } from "../lib/terminal/message.ts";
import { isRecord, parseJsonRecord } from "../lib/text/json.ts";
import {
  type AgentCliLook,
  type CliCommand,
  type CommandFind,
  resolveAgentCli,
} from "./cli/clis.ts";
import { harnessByCli } from "./registry.ts";

// Narration goes to stderr, never stdout: the machine-readable `--check` / `env` paths stay clean.
const logger = createStderrLogger();

/** The trivial read-only prompt both CLIs run for the smoke test. */
export const PROBE_PROMPT = "Reply with the single word OK.";

/** A live model call can be slow; cap it and treat a timeout as "direct failed". */
export const PROBE_TIMEOUT_MS = 60_000;

/** A failure that names the MODEL as what the endpoint would not serve: the one failure class the
 *  next model hop can answer. A 5xx is the endpoint's, whatever its body says, and auth, network,
 *  and timeout failures would fail every hop the same way; a rejection must name the model (its
 *  id, the word, or the claude CLI's "selected model") beside a 400/404 or a not-found,
 *  unknown, unsupported, or does-not-support phrasing. */
function isModelRejection(detail: string | undefined, model: string): boolean {
  if (detail === undefined || /\b5\d\d\b/.test(detail)) return false;
  const namesModel = detail.includes(model) || /\bmodel\b/i.test(detail);
  const refused =
    /\b40[04]\b|not found|does not support|unknown|unrecognized|unsupported|may not exist/i.test(
      detail,
    );
  return namesModel && refused;
}

/** The ISOLATED Direct-detect start, and only that: a throwaway home, auth forced through the
 *  managed config, the catalog's model pin. The health `--live` probe is the other intent, the
 *  user's real launch, and builds its own argv in each harness's launch.ts; an isolating flag
 *  added here must never be copied there. */
export interface ProbeDescriptor {
  /** Looked up by resolveAgentCli (PATH, then grok's install dir), and named in narration and the refusal. */
  cli: CliCommand;

  /** Re-set to the throwaway home AFTER the provider-prefix clear, which otherwise drops it. */
  homeEnvVar: string;

  /** `home` is the temp config dir; `model` pins the catalog pick (null = the CLI's own choice). */
  args: (prompt: string, home: string, model: string | null) => string[];

  /** Laid over the child env last, per hop, for a CLI wired by its environment; absent, the throwaway home's files carry the config. */
  env?: (home: string, model: string | null) => Record<string, string>;

  /** What the too-old refusal (CliTooOldError) tells the user to run. */
  updateCommand: string;

  /** Before each hop's spawn: a CLI that reaches a model only through a table in its own config (grok) writes the hop's table here. */
  prepareHop?: (home: string, model: string) => void;

  /** Whether a child that exited 0 replied, read off its stdout (the health live probe's own predicate); absent, exit 0 alone is the verdict. */
  answered?: (stdout: string) => boolean;
}

/** Stripped from the probe child: a stray export cannot steer the test off the throwaway config.
 *  The PROBED harness's own families, read at spawn time (the registry imports this module's
 *  consumers); another harness's variables are no steering of this child's. */
function providerEnvPrefixes(cli: CliCommand): string[] {
  return [...(harnessByCli(cli)?.providerEnvPrefixes ?? [])];
}

/** Copilot's too-old reply, by shape: the versions around the fixed phrase, never a literal. */
const CLI_TOO_OLD_RE =
  /(\d+(?:\.\d+)+) does not support this model; version (\d+(?:\.\d+)+) or newer is required/i;

/** The one probe failure that is no verdict: an outdated CLI cannot judge Direct for the
 *  credential, and a fall to the proxy would hide the repair. The probe stops here, before any
 *  mode is recorded or any agent file is written, and the command exits 1 with this line. */
export class CliTooOldError extends Error {
  constructor(descriptor: ProbeDescriptor, installed: string, required: string) {
    super(
      `${descriptor.cli} is too old for Copilot Direct (${installed} installed, ${required} or ` +
        `newer required); run \`${descriptor.updateCommand}\`, then retry (or pass --direct / ` +
        "--proxy to skip the probe)",
    );
    this.name = "CliTooOldError";
  }
}

/** Throws CliTooOldError when `detail` carries Copilot's reply to a CLI older than the model needs
 *  ("Claude Code 2.1.181 does not support this model; version 2.1.251 or newer is required. Run
 *  'claude update' ..."); every other detail is the caller's to weigh (a model hop, or the proxy
 *  verdict). */
function refuseTooOldCli(descriptor: ProbeDescriptor, detail: string | undefined): void {
  const match = detail === undefined ? null : CLI_TOO_OLD_RE.exec(detail);
  if (match === null) return;
  const [, installed = "", required = ""] = match;
  throw new CliTooOldError(descriptor, installed, required);
}

/** `detail` is the one-line failure reason lifted from the child's output, so a fallback to
 *  the proxy is never silent. */
export interface ProbeOutcome {
  ok: boolean;
  detail?: string;
}

/** Injectable I/O so unit tests decide the probe outcome without real model calls. */
export interface DirectProbeDeps {
  /** The raw look resolveAgentCli takes for the CLI, and the gh look; a fake decides whether a CLI is present at all. */
  findCommand?: CommandFind;

  /** Runs the smoke prompt at the RESOLVED path (ok = exit 0, and `answered` over stdout when the descriptor has one); `cwd` is the throwaway home. */
  runProbe?: (
    cliPath: string,
    args: string[],
    env: Record<string, string>,
    cwd: string,
    answered?: (stdout: string) => boolean,
  ) => ProbeOutcome | Promise<ProbeOutcome>;

  /** Threaded to the Copilot smoke (endpoint_smoke.ts), never read here, so tests fetch nothing. */
  fetchImpl?: Fetch;
}

/** Codex's model-catalog dump in probe output is noise, never the failure reason. */
export const CODEX_CATALOG_NOISE_RE = /"capabilities"|"object":\s*"model"|model_picker/;

/** The CLI's output as the lines a failure reason is read from: stderr then stdout, blank and
 *  catalog-noise lines dropped. Both failure formatters (summarizeProbeFailure here, health's
 *  formatLiveFailure in src/health/probe_deps.ts) read through this one pipeline. */
export function probeOutputLines(stdout: string, stderr: string): string[] {
  return `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !CODEX_CATALOG_NOISE_RE.test(l));
}

/** The failure text a JSON output line carries, or null for a non-JSON line and for a JSON event
 *  that reports no error. Claude's `--output-format json` / `stream-json` result event is ONE long
 *  line that opens with token counters and buries the reason in `result` (Copilot's error body
 *  when `is_error` is true), and a stream cut before the result event ends in the assistant
 *  event carrying that body as its text (`is_api_error_message`); codex's `turn.failed` carries
 *  `error.message`. A bare string `error` is a code (`"unknown"`, `"rate_limit"`), not the
 *  failure signal and never the reason. Both failure formatters read the line through this so
 *  the reason they print is the text, never the counters or the code. */
export function jsonOutputReason(line: string): string | null {
  if (!line.startsWith("{")) return null;
  const doc = parseJsonRecord(line);
  if (doc === null) return null;
  // grok's failure record is `{"type":"error","message":...}`: no `is_error`, no nested error.
  const failed =
    doc.is_error === true ||
    isRecord(doc.error) ||
    doc.is_api_error_message === true ||
    doc.type === "error";
  if (!failed) return null;
  const message = isRecord(doc.message) ? doc.message : null;
  const texts = Array.isArray(message?.content)
    ? message.content.map((part) => (isRecord(part) ? part.text : undefined))
    : [];
  const candidates = [
    doc.result,
    isRecord(doc.error) ? doc.error.message : undefined,
    doc.message,
    ...texts,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) return `${value.trim()}${errorTag(doc.error)}`;
  }
  return null;
}

/** The structured part of an error record beside its text: OpenCode's `error.type` and
 *  `error.status` (`provider.auth`, 401) tell a reader what failed where the message alone does
 *  not; empty for a record without them. */
function errorTag(error: unknown): string {
  if (!isRecord(error)) return "";
  const parts = [
    typeof error.type === "string" ? error.type : null,
    typeof error.status === "number" ? `status ${error.status}` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

export function summarizeProbeFailure(
  status: number | null,
  signal: string | null,
  errorMessage: string | undefined,
  stdout: string,
  stderr: string,
): string {
  // A spawn-level error (notably the spawnSync timeout kill) trumps any output.
  if (errorMessage && /ETIMEDOUT|timed?\s?out/i.test(errorMessage)) {
    return `timed out after ${Math.round(PROBE_TIMEOUT_MS / 1000)}s`;
  }
  // Scanned from the end of stderr-then-stdout: the last marker line in stdout wins, else the
  // last in stderr; within one stream that is the marker nearest the child's death. A JSON event
  // that reports an error is a marker by itself, and its reason text is what surfaces.
  const lines = probeOutputLines(stdout, stderr).map((l) => l.trim());
  const MARKER =
    /\b(error|unauthor|forbidden|denied|invalid|expired|panic|disconnect|refused|quota|rate.?limit|[45]\d\d|stdin)\b/i;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    const reason = jsonOutputReason(line);
    if (reason !== null) return truncateReason(reason);
    if (MARKER.test(line)) return truncateReason(line);
  }
  // A non-timeout spawn error (ENOENT, ENOBUFS) carries the real reason when the output did not.
  if (errorMessage) return truncateReason(errorMessage);
  const last = lines[lines.length - 1];
  const tail = last ? ` - last output: ${truncateReason(last)}` : "";
  if (signal) return `killed by ${signal}${tail}`;
  return `exit ${status ?? "?"}${tail}`;
}

/** One-line, length-bounded reason string: a JSON-escaped newline in a result text would break
 *  the log line it is interpolated into, and codex error bodies can be huge. */
function truncateReason(line: string): string {
  const MAX = 200;
  const flat = line.replace(/\s+/g, " ").trim();
  return flat.length > MAX ? `${flat.slice(0, MAX)}...` : flat;
}

/** The smoke child's verdict: exit 0 is Direct working (a CLI that can exit 0 without a reply,
 *  OpenCode's `run` settling on no text event, is judged by `answered` over its stdout too),
 *  anything else carries the one-line reason. Only a child's OWN exit has output worth reading
 *  for a model hop or a too-old reply: a lost exit, a spawn error, or the bound is the proxy
 *  outright, whatever the child printed before. The spawn timeout's kill is read off
 *  `child.killed`, never off the signal: a CLI can die by the same signal for reasons of its own. */
export async function probeChildOutcome(
  child: ChildProcess,
  answered?: (stdout: string) => boolean,
): Promise<ProbeOutcome> {
  const { end, stdout, stderr } = await waitForChild(child, { timeoutMs: PROBE_TIMEOUT_MS });
  if (end.kind === "timeout") {
    return { ok: false, detail: summarizeProbeFailure(null, null, "timed out", "", "") };
  }
  if (end.kind !== "exited") return { ok: false, detail: childEndReason(end) };
  if (end.code === 0) {
    if (answered === undefined || answered(stdout)) return { ok: true };
    const last = probeOutputLines(stdout, stderr).at(-1);
    return {
      ok: false,
      detail: `exit 0 without a reply${last === undefined ? "" : ` - last output: ${truncateReason(last)}`}`,
    };
  }
  const timedOut = end.code === null && child.killed ? "timed out" : undefined;
  return {
    ok: false,
    detail: summarizeProbeFailure(end.code, end.signal, timedOut, stdout, stderr),
  };
}

function defaultRunProbe(
  cliPath: string,
  args: string[],
  env: Record<string, string>,
  cwd: string,
  answered?: (stdout: string) => boolean,
): Promise<ProbeOutcome> {
  // `env` is the COMPLETE child environment probeDirectWorks built: a shell ANTHROPIC_BASE_URL at
  // a running proxy must never reach the child, or it answers the Claude smoke prompt for it.
  // `cwd` is the throwaway home, never the caller's: both CLIs read project-level config from the
  // working directory.
  const child = spawn(cliPath, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
    env,
  });
  return probeChildOutcome(child, answered);
}

/** A relative PATH entry answers a RELATIVE path on Windows (Bun.which joins it with cwd
 *  elsewhere), which the child could not follow once it has moved into the temp home; it is
 *  anchored to the caller's cwd here. */
function anchorToCallerCwd(found: string): string {
  return resolve(found);
}

/** The bin dir a found command contributes to the child PATH; a bare name has none. */
function binDir(found: string): string | null {
  const dir = dirname(found);
  return dir === "." ? null : dir;
}

/** No usable CLI: the endpoint itself answers (one minimal model call) when there is a credential
 *  to smoke with; without one it is the proxy. */
async function probeThroughEndpoint(
  descriptor: ProbeDescriptor,
  cliLook: Exclude<AgentCliLook, { kind: "found" }>,
  smoke: DirectSmoke | null,
): Promise<boolean> {
  const look = cliLook.kind === "absent" ? `${descriptor.cli} CLI not found` : cliLook.note;
  const advice =
    cliLook.kind === "absent"
      ? " (install it with `agent shell clis` and re-run to auto-detect Direct, or pass --direct)"
      : "";
  if (smoke === null) {
    logger.log(`    • ${look} → using the local proxy${advice}`);
    return false;
  }
  logger.log(`    • ${look} → asking the Copilot endpoint itself (one minimal model call) ...`);
  const picked = await smoke.pickModel();
  const outcome = picked.ok ? await smoke.ping(picked.model) : picked;
  if (outcome.ok) {
    logger.success(
      `    GitHub Copilot Direct is available (endpoint check; no ${descriptor.cli} CLI ran)`,
    );
    return true;
  }
  refuseTooOldCli(descriptor, outcome.detail);
  logger.log(
    `    • the endpoint check did not succeed (${outcome.detail}) → using the local proxy`,
  );
  return false;
}

/** The smoke prompt through the CLI, pinned to the first hop; a MODEL rejection fetches the catalog
 *  and runs the second hop once, and any other failure is the verdict. `runProbe` runs one model
 *  inside the temp home. */
async function smokeThroughCli(
  descriptor: ProbeDescriptor,
  smoke: DirectSmoke,
  firstModel: string,
  runProbe: (model: string) => ProbeOutcome | Promise<ProbeOutcome>,
): Promise<boolean> {
  const run = async (model: string): Promise<ProbeOutcome> => {
    logger.log(
      `    • running a read-only smoke prompt through ${descriptor.cli} with ${model} (live model call, a few seconds; pass --direct to skip) ...`,
    );
    const outcome = await runProbe(model);
    if (outcome.ok) logger.success("    GitHub Copilot Direct is available");
    return outcome;
  };
  let outcome = await run(firstModel);
  if (outcome.ok) return true;
  refuseTooOldCli(descriptor, outcome.detail);
  let lastDetail = outcome.detail;
  const next = isModelRejection(lastDetail, firstModel) ? await smoke.cliFallbackModel() : null;
  if (next !== null && !next.ok) {
    logger.log(
      `    • ${descriptor.cli} could not run ${firstModel} (${lastDetail}); ${next.detail}`,
    );
  } else if (next !== null) {
    logger.log(
      `    • ${descriptor.cli} could not run ${firstModel} (${lastDetail}); trying ${next.model} ...`,
    );
    outcome = await run(next.model);
    if (outcome.ok) return true;
    refuseTooOldCli(descriptor, outcome.detail);
    lastDetail = outcome.detail;
  }
  logger.log(
    `    • the Direct smoke prompt did not succeed${
      lastDetail ? ` (${lastDetail})` : ""
    } → using the local proxy`,
  );
  return false;
}

/** The RESOLVED CLI path is threaded to the spawn: the child runs from the temp home, so a
 *  relative answer is anchored first (anchorToCallerCwd). gh is looked up only to lead the child
 *  PATH with its anchored dir: a gh-cli credential's helper calls `gh` by name from inside the
 *  temp home, where a relative PATH entry no longer resolves; a stored token needs no gh.
 *
 *  `smoke`'s ping decides ONLY when no CLI ran, since a CLI that ran and failed is the final
 *  verdict (an endpoint that answers cannot prove the CLI's own auth path).
 *
 *  The probed harness's provider env families are dropped; GH_ / GITHUB_ stay, so a gh-cli
 *  credential still resolves through gh. */
export async function probeDirectWorks(
  descriptor: ProbeDescriptor,
  writeDirectConfig: (tmpHome: string) => void,
  smoke: DirectSmoke | null,
  deps: DirectProbeDeps = {},
): Promise<boolean> {
  const find = deps.findCommand ?? findCommand;
  const runProbe = deps.runProbe ?? defaultRunProbe;

  logger.log(`  Probing GitHub Copilot Direct for ${descriptor.cli} ...`);

  // A dry run takes the same arms: the plan is the real decision, and the CLI's auth helper (this
  // CLI, as a silent dry run) reads the credential the store already holds, since a dry run never
  // lands one it does not have.
  const cliLook = resolveAgentCli(descriptor.cli, { find });
  if (cliLook.kind !== "found") return await probeThroughEndpoint(descriptor, cliLook, smoke);
  if (smoke === null) {
    logger.log("    • no stored credential to smoke with → using the local proxy");
    return false;
  }
  const first = await smoke.cliModel();
  if (!first.ok) {
    logger.log(`    • ${first.detail} → using the local proxy`);
    return false;
  }
  const cliPath = anchorToCallerCwd(cliLook.path);
  const ghLook = find("gh", currentPath());
  const ghDir = ghLook.kind === "found" ? binDir(anchorToCallerCwd(ghLook.path)) : null;

  let tmpHome: ScratchDir | null = null;
  try {
    tmpHome = scratchDir(join(tmpdir(), `copilot-env-${descriptor.cli}-`));
    writeDirectConfig(tmpHome);
    const home: ScratchDir = tmpHome;
    // The probed harness's families stripped and gh's dir leading PATH: the doc above says why.
    const prefixes = providerEnvPrefixes(descriptor.cli);
    const probeEnv = childEnv({
      leadPath: ghDir === null ? [] : [ghDir],
      extra: { [descriptor.homeEnvVar]: tmpHome },
      omit: (upper) => prefixes.some((prefix) => upper.startsWith(prefix)),
    });
    return await smokeThroughCli(descriptor, smoke, first.model, (model) => {
      descriptor.prepareHop?.(home, model);
      return runProbe(
        cliPath,
        descriptor.args(PROBE_PROMPT, home, model),
        { ...probeEnv, ...descriptor.env?.(home, model) },
        home,
        descriptor.answered,
      );
    });
  } catch (e) {
    if (e instanceof CliTooOldError) throw e;
    logger.log(
      caught(e, (message) => `    • the Direct probe errored (${message}) → using the local proxy`),
    );
    return false;
  } finally {
    if (tmpHome !== null) {
      try {
        removeScratchDir(tmpHome);
      } catch {
        // best-effort cleanup: removeScratchDir reports a path left behind
      }
    }
  }
}
