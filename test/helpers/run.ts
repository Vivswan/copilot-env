// Every spawn is gated on the running test's abort signal (testing.ts): a body the deadline
// abandoned keeps executing, and its next spawn would otherwise land inside a later test.
//
// Child programs are SOURCE TEXT: a runtime value (a tmp path, a URL) travels as data in one JSON
// env var (childValuesEnv) the program reads back through CHILD_VALUES. Splicing values through
// JSON.stringify would leave U+2028/U+2029 and `</script>` unescaped inside code (CodeQL
// js/bad-code-sanitization).
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ISOLATE_ROOT, TEST_ROOT_ENV, testAbortSignal } from "./testing.ts";

/** The checkout: the default cwd of every runSync child, whose NODE_PATH is its node_modules. */
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** What the `agent` binary runs (scripts/build/compile.ts compiles this module). */
export const CLI_ENTRY = join(ROOT, "src", "cli.ts");

/**
 * A quoted module specifier for splicing into generated source. It must be a file URL: a Windows
 * absolute path's drive letter reads as an unsupported URL scheme in an import.
 */
export function importSpecifier(path: string): string {
  return JSON.stringify(pathToFileURL(path).href);
}

/** The one env var a child program's runtime values travel in, as JSON; childValuesEnv fills it. */
const CHILD_VALUES_ENV = "COPILOT_ENV_TEST_CHILD_VALUES";

/** The expression a child program reads its values back through, as `${CHILD_VALUES}.ready`. */
export const CHILD_VALUES = `JSON.parse(process.env.${CHILD_VALUES_ENV} ?? "{}")`;

/** Spread into the spawn's `env`. spawnChild merges `env` over the parent's; runSync REPLACES
 *  the parent's with it, so spread process.env first there. */
export function childValuesEnv(values: Record<string, unknown>): Record<string, string> {
  return { [CHILD_VALUES_ENV]: JSON.stringify(values) };
}

/** `flags` go between `run` and the entry: bun reads a runtime flag such as `--preload` there
 *  and nowhere before `run`. `--no-env-file` keeps a .env in the checkout (every child's cwd)
 *  out of an env a test spelled exactly. */
export function bunRunArgs(...flags: string[]): string[] {
  return ["run", "--no-env-file", ...flags];
}

interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  /** ROOT, the checkout, when omitted. */
  cwd?: string;

  /** The child's WHOLE env, plus the harness keys; omitted = this process's. */
  env?: Record<string, string | undefined>;

  /** Text fed to the child's stdin, then closed; omitted = an immediately-EOF stdin. */
  input?: string;

  /** Hard kill for a wedged child; sync spawns block the deadline race in testing.ts. */
  timeoutMs?: number;
}

/**
 * The process's width rule (node_env.ts) holds for a child: no COLUMNS unless `given`, the test's
 * own env, names it, whatever the value; a finite default would wrap a long path. The harness
 * keys are written LAST so no caller's map can drop them.
 *   TEST_ROOT_ENV  -> the child's temp root nests inside this process's (testing.ts)
 *   NODE_PATH      -> a child program written under that root resolves a bare package import
 *                     from this checkout's node_modules, which no ancestor of a tmp dir holds
 *   BUN_RUNTIME_TRANSPILER_CACHE_PATH -> off: it lives under the child's HOME, and a test that
 *                     retargets HOME and fingerprints it would find its `.pile` files there
 */
function childEnv(
  base: Record<string, string | undefined>,
  given: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const { COLUMNS: _runnerWidth, ...inherited } = base;
  return {
    ...inherited,
    ...given,
    [TEST_ROOT_ENV]: ISOLATE_ROOT,
    NODE_PATH: join(ROOT, "node_modules"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  };
}

/** Every spawn starts here, so a body the deadline abandoned never gets a new child at all. */
function liveTestSignal(): AbortSignal | undefined {
  const signal = testAbortSignal();
  if (signal?.aborted) throw signal.reason;
  return signal;
}

type StdioMode = "pipe" | "ignore" | "inherit";

export interface SpawnChildOptions<
  In extends StdioMode = "ignore",
  Out extends StdioMode = "pipe",
  Err extends StdioMode = "inherit",
> {
  /** The argv after `cmd`, verbatim: nothing is quoted or split. */
  args?: string[];

  /** This process's cwd when omitted (Bun's default), not ROOT as runSync's is. */
  cwd?: string;

  /** Merged over the parent's env, or the whole env under `clearEnv` (PATH included, for a bare command). */
  env?: Record<string, string | undefined>;

  /** Start from an empty env instead of this process's; the harness keys are added either way. */
  clearEnv?: boolean;

  /** "ignore" by default, an immediately-EOF stdin; "pipe" gives a FileSink. */
  stdin?: In;

  /** "pipe" by default: a ReadableStream on the subprocess. */
  stdout?: Out;

  /** "inherit" by default: the child's stderr lands in the runner's. */
  stderr?: Err;

  /** Bun's own: the argv is handed to CreateProcess as written, for a prequoted cmd.exe line. */
  windowsVerbatimArguments?: boolean;

  /** A pty the child's three streams attach to (POSIX only): one made from options is the child's own and fires `exit` at its EOF, a Terminal object outlives the child. */
  terminal?: Bun.TerminalOptions | Bun.Terminal;
}

/** What a piped child printed and how it ended, in one await: bun's Subprocess hands out the two
 *  streams and the exit separately, and a reader that awaits the exit first can deadlock on a
 *  child blocked writing to an unread pipe. */
export interface ChildOutput {
  exitCode: number;
  signalCode: Bun.Subprocess["signalCode"];
  stdout: string;
  stderr: string;
}

/** The one async child spawn under test/: reaching a child-process API anywhere else is a lint
 *  error. The test's abort signal is the spawn's own, so the deadline teardown kills the child,
 *  and the harness keys mean it leaves nothing behind. A piped stream is a ReadableStream
 *  (stdout, stderr) or a FileSink (stdin) on the returned subprocess. */
export function spawnChild<
  const In extends StdioMode = "ignore",
  const Out extends StdioMode = "pipe",
  const Err extends StdioMode = "inherit",
>(cmd: string, options: SpawnChildOptions<In, Out, Err> = {}): Bun.Subprocess<In, Out, Err> {
  const signal = liveTestSignal();
  const { args = [], clearEnv = false, env: given = {}, ...stdio } = options;
  const env = childEnv(clearEnv ? {} : process.env, given);
  return Bun.spawn([cmd, ...args], { ...stdio, env, signal, killSignal: "SIGKILL" });
}

async function drain(stream: Bun.Subprocess["stdout"]): Promise<string> {
  if (!(stream instanceof ReadableStream)) return "";
  return await new Response(stream).text();
}

export async function outputOf(child: Bun.Subprocess): Promise<ChildOutput> {
  const [stdout, stderr, exitCode] = await Promise.all([
    drain(child.stdout),
    drain(child.stderr),
    child.exited,
  ]);
  return { exitCode, signalCode: child.signalCode, stdout, stderr };
}

/**
 * The child gets EXACTLY `opts.env` (node's replacement semantics, an `undefined` value dropped)
 * plus the harness keys, so a key the caller omits, or spells `undefined`, is genuinely absent
 * in the child.
 */
export function runSync(cmd: string, args: string[], opts: RunOptions = {}): RunResult {
  // spawnSync can take no part in this: it blocks the thread, so the only moment the signal
  // can be observed for a SYNC child is before the call.
  liveTestSignal();
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    env: opts.env === undefined ? childEnv(process.env, {}) : childEnv({}, opts.env),
    encoding: "utf-8",
    input: opts.input ?? "",
    maxBuffer: 16 * 1024 * 1024,
    // Windows runners are the slow leg.
    timeout: opts.timeoutMs ?? (process.platform === "win32" ? 300_000 : 120_000),
  });
  if (res.error) throw res.error;
  return { exitCode: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

export function runScript(entry: string, args: string[] = [], opts: RunOptions = {}): RunResult {
  return runSync(process.execPath, [...bunRunArgs(), entry, ...args], opts);
}

export function runCli(args: string[], opts: RunOptions = {}): RunResult {
  return runScript(CLI_ENTRY, args, opts);
}

/** Where `name` lives as seen from `fromDir`: the resolver's own answer, so a package an isolated
 *  install symlinks out of node_modules is found beside its real location. */
export function resolvePackageDir(name: string, fromDir: string): string {
  return dirname(Bun.resolveSync(`${name}/package.json`, fromDir));
}

/** The one chunk under the installed proxy's `dist/` whose source holds `needle`. The bundler names
 *  a chunk after whichever module shares it (`server-<hash>` in one release, `videos-<hash>` in the
 *  next), so a drift alarm finds its chunk by content, never by name; none or several throws. */
export function proxyDistChunk(needle: string): { path: string; source: string } {
  const distDir = join(resolvePackageDir("@jeffreycao/copilot-api", ROOT), "dist");
  const chunks = readdirSync(distDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => join(distDir, name))
    .map((path) => ({ path, source: readFileSync(path, "utf8") }))
    .filter((chunk) => chunk.source.includes(needle));
  if (chunks.length !== 1) {
    throw new Error(`${chunks.length} proxy dist chunks hold ${needle}; a drift alarm needs one`);
  }
  return chunks[0] as { path: string; source: string };
}
