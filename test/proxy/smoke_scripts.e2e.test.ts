import { describe } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type FloatedSmokeEvidence,
  floatedSmokeFailure,
} from "../../.github/scripts/floated-smoke.ts";
import { CONTAINER_MARKERS, homeIsDisposable } from "../../.github/scripts/smoke-support.ts";
import { agentHomeEnv } from "../helpers/env.ts";
import { ROOT, runScript } from "../helpers/run.ts";
import { expect, tempDir, test } from "../helpers/testing.ts";

// The smokes rewire agent configs (or float a real proxy) in whatever HOME they see, so they
// must refuse to start on a developer machine. Both scripts call one pure predicate.
describe("the smokes' disposable-HOME guard", () => {
  test("admits only a GitHub Actions runner or a container marker", () => {
    const none = (): boolean => false;
    const cases: { githubActions: string | undefined; marker: string | null; admits: boolean }[] = [
      { githubActions: undefined, marker: null, admits: false },
      { githubActions: "", marker: null, admits: false },
      { githubActions: "false", marker: null, admits: false },
      { githubActions: "TRUE", marker: null, admits: false },
      { githubActions: "true", marker: null, admits: true },
      { githubActions: undefined, marker: "/.dockerenv", admits: true },
      { githubActions: "", marker: "/run/.containerenv", admits: true },
      { githubActions: undefined, marker: "/etc/hostname", admits: false },
    ];
    for (const row of cases) {
      const exists = row.marker === null ? none : (path: string) => path === row.marker;
      // The row rides along in the asserted value so a red run names it.
      expect({ ...row, admits: homeIsDisposable(row.githubActions, exists) }).toEqual(row);
    }
  });

  // In container or CI-marked runs the markers legitimately admit the scripts, so the executed
  // control runs only where the guard can fire.
  const guardReachable =
    process.platform !== "win32" && !CONTAINER_MARKERS.some((marker) => existsSync(marker));
  test.skipIf(!guardReachable)(
    "both smoke scripts die on the guard with the test:docker hint",
    () => {
      const scratch = tempDir("copilot-smoke-guard-");
      const smokes = [
        {
          script: "lifecycle-smoke.ts",
          line:
            "::error::lifecycle-smoke.ts mutates the HOME it runs in; " +
            "use 'bun run test:docker --lifecycle' on a developer machine",
        },
        {
          script: "floated-smoke.ts",
          line:
            "::error::floated-smoke.ts floats a real proxy into the HOME it runs in; " +
            "use 'bun run test:docker --floated-lifecycle' on a developer machine",
        },
      ];
      for (const { script, line } of smokes) {
        // Safe by construction, not by the guard alone: the scripts spawn the agent launcher
        // by NAME and the child's PATH points at nothing, so even a broken guard could never
        // launch the real lifecycle. The scratch homes are belt and braces on top.
        const proc = runScript(join(ROOT, ".github", "scripts", script), [], {
          env: {
            ...process.env,
            ...agentHomeEnv(scratch, { proxyHome: scratch }),
            GITHUB_ACTIONS: "",
            PATH: join(scratch, "no-bin"),
          },
        });
        // The guard's line must be the LAST thing on stderr and stdout stays empty: a guard
        // that printed but no longer exited would run on into the (unresolvable) spawn and
        // exit 1 for the wrong reason, with its own error after the hint.
        const stderrTail = proc.stderr.trimEnd().split("\n").at(-1);
        expect({ script, exitCode: proc.exitCode, stdout: proc.stdout, stderrTail }).toEqual({
          script,
          exitCode: 1,
          stdout: "",
          stderrTail: line,
        });
      }
    },
  );
});

// The checks fire in order, so each failing row trips exactly one of them; the null row is the
// real daemon's own log for a token it was handed and Copilot rejected.
test("the floated smoke's verdict names the first failed check", () => {
  const healthy: FloatedSmokeEvidence = {
    startOutput:
      "info: now using @jeffreycao/copilot-api@2.3.4\nerror: the proxy exited before it was ready",
    proxyLog:
      '[info] Using provided GitHub token\n[error] Failed to get Copilot user response body {\n  "message": "Bad credentials"\n}',
    legacyHomeExists: false,
  };
  const cases: { name: string; evidence: FloatedSmokeEvidence; failure: string | null }[] = [
    {
      name: "no float marker",
      evidence: { ...healthy, startOutput: "error: registry unreachable" },
      failure: "the proxy float did not resolve and install a version",
    },
    {
      name: "no proxy log",
      evidence: { ...healthy, proxyLog: null },
      failure: "the daemon never wrote a proxy log",
    },
    {
      name: "npm-default home recreated",
      evidence: { ...healthy, legacyHomeExists: true },
      failure: "the daemon recreated the legacy copilot-api home",
    },
    {
      name: "a shim import the floated install lacks",
      evidence: {
        ...healthy,
        proxyLog:
          'error: Cannot find package "valibot" from "/x/src/proxy/preload/idle_watchdog_preload.ts"',
      },
      failure: "the daemon failed to resolve a module from the floated install",
    },
    {
      name: "a proxy import its own install lacks",
      evidence: {
        ...healthy,
        proxyLog: 'error: Could not resolve: "srvx". Maybe you need to "bun install"?',
      },
      failure: "the daemon failed to resolve a module from the floated install",
    },
    {
      name: "died before auth",
      evidence: { ...healthy, proxyLog: "[info] listening on 127.0.0.1:4141\n" },
      failure: "the daemon never ran with the passed token; see the log above",
    },
    { name: "expected end state", evidence: healthy, failure: null },
  ];
  for (const row of cases) {
    expect({ name: row.name, failure: floatedSmokeFailure(row.evidence) }).toEqual({
      name: row.name,
      failure: row.failure,
    });
  }
});
