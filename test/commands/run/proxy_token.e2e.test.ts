// Stdout is the external contract: the key line is the only write in every branch, so each matrix
// row asserts the full effect set and the spawn rows assert stdout byte for byte.

import { afterEach } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import {
  type LaunchOutput,
  type ProxyTokenDeps,
  resolveProxyToken,
} from "../../../src/commands/run/proxy_token.ts";
import { CopilotApiPaths } from "../../../src/store/paths.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { writeRunState } from "../../helpers/agent_files.ts";
import { agentHomeEnv, envSnapshot } from "../../helpers/env.ts";
import { spawnDaemonShapedChild } from "../../helpers/fakes/daemon.ts";
import { importSpecifier, ROOT, runCli, runScript } from "../../helpers/run.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";

const WORK = parseProfileName("work");

const PROMPT = "copilot proxy not running. Start it now?";

const restoreEnv = envSnapshot();
let dir = "";

afterEach(() => {
  restoreEnv();
});

// --- the deps-level decision matrix -------------------------------------------

interface Recorded {
  launches: Array<{ profile: Profile; output: LaunchOutput }>;
  prompts: string[];
  heartbeats: Profile[];
  printed: Profile[];
  notes: string[];
}

interface FakeOptions {
  /** Whether a daemon already answers when the command starts (default false). */
  up?: boolean;

  /** What autoStartEnabled, the one account-wide preference, answers (default false). */
  autoStart?: boolean;

  /** The answer confirmStart resolves (true is the yes/closed-stdin shape). */
  answer?: boolean;

  /** Whether the launch leaves the daemon up (default true); false is a start that failed. */
  launchBringsUp?: boolean;
}

function fakeDeps(opts: FakeOptions): { deps: ProxyTokenDeps; rec: Recorded } {
  let up = opts.up ?? false;
  const rec: Recorded = { launches: [], prompts: [], heartbeats: [], printed: [], notes: [] };
  const deps: ProxyTokenDeps = {
    proxyUp: (_profile) => Promise.resolve(up),
    autoStartEnabled: () => opts.autoStart ?? false,
    launchProxy: (profile, output) => {
      rec.launches.push({ profile, output });
      if (opts.launchBringsUp ?? true) up = true;
    },
    confirmStart: (question) => {
      rec.prompts.push(question);
      return Promise.resolve(opts.answer ?? true);
    },
    recordHeartbeat: (profile) => {
      rec.heartbeats.push(profile);
    },
    printProxyToken: (profile) => {
      rec.printed.push(profile);
      return Promise.resolve();
    },
    notify: (line) => {
      rec.notes.push(String(line));
    },
  };
  return { deps, rec };
}

interface MatrixRow {
  name: string;
  opts: FakeOptions;
  assumeYes: boolean;
  profile: Profile;
  exit: number;
  rec: Recorded;
}

/** The start command a note names: the default daemon's, or the named profile's. */
const startCommand = (profile: string | null) =>
  profile === null ? "agent start" : `agent profile ${profile} start`;

/** The note after an interactive start is declined; the exit is 1 and no key prints. */
const DECLINED = (profile: string | null) =>
  `Continuing without the proxy; proxy-backed agents need it (run '${startCommand(profile)}').`;

/** The pointer when a silent managed start leaves the proxy down: see the error, or authenticate. */
const START_FAILED = (profile: string | null) =>
  `copilot proxy failed to start (run '${startCommand(profile)}' to see the error; ` +
  `no credential stored? run '${
    profile === null ? "agent auth" : `agent profile ${profile} auth`
  }').`;

/** The effects every row shares: the heartbeat, unconditional, and nothing else. */
const NONE: Recorded = { launches: [], prompts: [], heartbeats: [null], printed: [], notes: [] };

/** One row per (up, auto-start, --yes, answer, profile) case, with the exact effect set it yields. */
const MATRIX_ROWS: MatrixRow[] = [
  ...[true, false].map(
    (assumeYes): MatrixRow => ({
      name: `already up, assumeYes=${assumeYes}: no launch, no prompt, heartbeat then the key`,
      opts: { up: true, autoStart: false },
      assumeYes,
      profile: null,
      exit: 0,
      rec: { ...NONE, printed: [null] },
    }),
  ),
  ...[true, false].map(
    (assumeYes): MatrixRow => ({
      name: `down + managed, assumeYes=${assumeYes}: silent suppressed auto-start, never a prompt`,
      opts: { autoStart: true },
      assumeYes,
      profile: null,
      exit: 0,
      rec: { ...NONE, launches: [{ profile: null, output: "suppressed" }], printed: [null] },
    }),
  ),
  {
    name: "down + managed + start fails: exit 1, no key, the hidden failure gets a pointer",
    opts: { autoStart: true, launchBringsUp: false },
    assumeYes: true,
    profile: null,
    exit: 1,
    rec: {
      ...NONE,
      launches: [{ profile: null, output: "suppressed" }],
      notes: [START_FAILED(null)],
    },
  },
  {
    name: "down + unmanaged + --yes (headless): never auto-start, exit 1 with no noise",
    opts: { autoStart: false },
    assumeYes: true,
    profile: null,
    exit: 1,
    rec: NONE,
  },
  {
    name: "down + unmanaged + interactive yes: START, visibly",
    opts: { autoStart: false, answer: true },
    assumeYes: false,
    profile: null,
    exit: 0,
    rec: {
      ...NONE,
      prompts: [PROMPT],
      launches: [{ profile: null, output: "visible" }],
      printed: [null],
    },
  },
  {
    name: "down + unmanaged + interactive no: declines, no launch",
    opts: { autoStart: false, answer: false },
    assumeYes: false,
    profile: null,
    exit: 1,
    rec: { ...NONE, prompts: [PROMPT], notes: [DECLINED(null)] },
  },
  {
    name: "a named profile, declined: the hint points at the PROFILE's daemon",
    opts: { autoStart: false, answer: false },
    assumeYes: false,
    profile: WORK,
    exit: 1,
    rec: { ...NONE, prompts: [PROMPT], heartbeats: [WORK], notes: [DECLINED("work")] },
  },
  {
    name: "a named profile, managed start fails: profile-scoped launch and pointer",
    opts: { autoStart: true, launchBringsUp: false },
    assumeYes: true,
    profile: WORK,
    exit: 1,
    rec: {
      ...NONE,
      launches: [{ profile: WORK, output: "suppressed" }],
      heartbeats: [WORK],
      notes: [START_FAILED("work")],
    },
  },
  {
    name: "a named profile, up: the key print is addressed at the profile's daemon config",
    opts: { up: true },
    assumeYes: true,
    profile: WORK,
    exit: 0,
    rec: { ...NONE, heartbeats: [WORK], printed: [WORK] },
  },
];

// The heartbeat is unconditional; a managed (auto-start) start is silent and SUPPRESSED, so its
// failure needs the pointer that surfaces the hidden error; an interactive start is VISIBLE (child
// stdout -> our stderr); every daemon-scoped step of a named profile is routed to the profile.
test("resolveProxyToken: each (up, auto-start, --yes, answer, profile) row yields its exact effect set", async () => {
  for (const row of MATRIX_ROWS) {
    const { deps, rec } = fakeDeps(row.opts);
    const exit = await resolveProxyToken({ assumeYes: row.assumeYes, profile: row.profile }, deps);
    expect({ name: row.name, exit, ...rec }).toEqual({
      name: row.name,
      exit: row.exit,
      ...row.rec,
    });
  }
});

// --- spawn level: the stdout contract ------------------------------------------

function isolatedEnv(home: string): Record<string, string> {
  return { ...(process.env as Record<string, string>), CONSOLA_LEVEL: "5", ...agentHomeEnv(home) };
}

/** A daemon proxyStatus corroborates: a real bun process running a copilot-api-named entry with the
 *  `start` subcommand, plus a listening loopback port recorded in run state. */
async function stageDecoyDaemon(home: string): Promise<{ teardown: () => Promise<void> }> {
  // Set BEFORE the decoy spawns: its root-home mark (the preload file under the proxy home) and
  // writeRunState's store both resolve from the env, and the CLI under test reads the same home.
  process.env.COPILOT_API_HOME = home;
  const decoy = join(home, "copilot-api-decoy.mjs");
  writeFileSync(decoy, "setTimeout(() => {}, 30_000);\n");
  const daemon = spawnDaemonShapedChild(decoy);
  const { server, port } = await new Promise<{ server: Server; port: number }>(
    (resolve, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const address = srv.address();
        if (address === null || typeof address === "string") {
          reject(new Error("expected an AddressInfo"));
          return;
        }
        resolve({ server: srv, port: address.port });
      });
    },
  );
  writeRunState({ pid: daemon.pid, port });
  return {
    teardown: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        daemon.kill("SIGKILL");
      } catch {
        // already gone
      }
      await daemon.exited;
    },
  };
}

// Stdout is ONE key line on success and byte-empty on every refusal: it is what Codex auth.command,
// Claude apiKeyHelper, and the launchers' eval consume, so the prompt and the refusal live on
// stderr. The key lives in the default daemon home's config.json. The happy row needs a POSIX decoy
// daemon, so it skips on Windows.
test("spawned proxy-token: stdout is exactly the key line or nothing; prompts and refusals are stderr", async () => {
  const rows: Array<{
    name: string;
    args: string[];
    input?: string;
    up: boolean;
    exit: number;
    stderr: string[];
  }> = [
    { name: "refuse (--yes, down, unmanaged)", args: ["--yes"], up: false, exit: 1, stderr: [] },
    {
      name: "decline (interactive, down, unmanaged)",
      args: [],
      input: "n\n",
      up: false,
      exit: 1,
      stderr: ["copilot proxy not running. Start it now?", "Continuing without the proxy"],
    },
    { name: "happy (--yes, up)", args: ["--yes"], up: true, exit: 0, stderr: [] },
  ];
  for (const row of rows) {
    if (row.up && process.platform === "win32") continue;
    dir = removeDir(dir);
    dir = tempDir("copilot-proxy-token-");
    const staged = row.up ? await stageDecoyDaemon(dir) : null;
    try {
      const res = runCli(["profile", "proxy-token", ...row.args], {
        env: isolatedEnv(dir),
        input: row.input,
      });
      let stdout = "";
      if (row.up) {
        const config = JSON.parse(readFileSync(new CopilotApiPaths().configFile, "utf8")) as {
          auth?: { apiKeys?: string[] };
        };
        const key = config.auth?.apiKeys?.[0];
        expect(typeof key).toBe("string");
        stdout = `${key}\n`;
      }
      expect({ name: row.name, exitCode: res.exitCode, stdout: res.stdout }).toEqual({
        name: row.name,
        exitCode: row.exit,
        stdout,
      });
      for (const line of row.stderr) expect(res.stderr).toContain(line);
    } finally {
      await staged?.teardown();
    }
  }
}, 60_000);

// What would drift silently: the prompt library waits for a keypress and never reads stdin's end,
// so only a child with a real closed stdin shows that the wrapper answers EOF with the default
// (= START, like the shells' `read -r`) and that a piped line still declines. stdout carries only
// the probe's own JSON, so the frame's stream is pinned too.
test("confirmStart: a closed stdin answers start, a piped No declines, and the question lands on stderr", () => {
  dir = tempDir("copilot-proxy-token-");
  const probe = join(dir, "confirm_start_probe.ts");
  writeFileSync(
    probe,
    [
      `import { proxyTokenDeps } from ${importSpecifier(
        join(ROOT, "src", "commands", "run", "proxy_token.ts"),
      )};`,
      'console.log(JSON.stringify(await proxyTokenDeps().confirmStart("ANSWER?")));',
    ].join("\n"),
  );
  const eof = runScript(probe, [], { env: isolatedEnv(dir) });
  expect({ exit: eof.exitCode, stdout: eof.stdout, asked: eof.stderr.includes("ANSWER?") }).toEqual(
    { exit: 0, stdout: "true\n", asked: true },
  );
  const answered = runScript(probe, [], { env: isolatedEnv(dir), input: "No\n" });
  expect({ exit: answered.exitCode, stdout: answered.stdout }).toEqual({
    exit: 0,
    stdout: "false\n",
  });
});
