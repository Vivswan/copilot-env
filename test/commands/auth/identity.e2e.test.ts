import { afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "smol-toml";
import { authAction, runAuth } from "../../../src/commands/auth/auth.ts";
import {
  type IdentityTableInput,
  identityTableLines,
} from "../../../src/commands/auth/identity.ts";
import { runModels } from "../../../src/commands/look/models.ts";
import { runPrintProxyToken } from "../../../src/commands/run/proxy_token.ts";
import { resyncProfile } from "../../../src/commands/wire/sync.ts";
import { setGithubLoginFetch } from "../../../src/copilot/auth/github_login.ts";
import {
  COPILOT_CLI_INTEGRATION_ID,
  COPILOT_SANDBOX_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  setIntegrationProbeFetch,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../../src/copilot/integration_identity.ts";
import { GATEWAY_HEADERS_ENV, readGatewayEnv } from "../../../src/harness/antigravity/env.ts";
import {
  bakedAntigravityIntegrationId,
  inspectAntigravityWiring,
} from "../../../src/harness/antigravity/inspect.ts";
import {
  antigravityEnvPath,
  antigravitySettingsPath,
} from "../../../src/harness/antigravity/paths.ts";
import { configureClaudeConfig } from "../../../src/harness/claude/config.ts";
import { bakedClaudeIntegrationId } from "../../../src/harness/claude/inspect.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import { ANTIGRAVITY_USER_AGENT } from "../../../src/harness/wiring/direct_user_agent.ts";
import { evaluateAll } from "../../../src/health/checks.ts";
import { gatherFacts } from "../../../src/health/probe.ts";
import type { CheckResult } from "../../../src/health/types.ts";
import { withDryRun } from "../../../src/lib/fs/dry_run.ts";
import { readTextResult } from "../../../src/lib/fs/facade.ts";
import type { Fetch } from "../../../src/lib/net/fetch.ts";
import { CODEX_IDENTITY_NAME } from "../../../src/store/config_registry.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { CopilotApiPaths } from "../../../src/store/paths.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { stubGithubLogins, writeAntigravityEnv, writeRunState } from "../../helpers/agent_files.ts";
import { withColumns } from "../../helpers/columns.ts";
import { envSnapshot, isolateAgentHomes, resetExitCode } from "../../helpers/env.ts";
import { offlineProbeDeps } from "../../helpers/fakes/probe_deps.ts";
import { catalogIds, catalogResponse, requestUrl } from "../../helpers/fetch_input.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, test } from "../../helpers/testing.ts";
import { captureStderr, captureStdout, OCTOCAT_LOGINS, WORK, words } from "./auth_fixtures.ts";

const restoreEnv = envSnapshot();
let dir = "";

afterEach(() => {
  restoreEnv();
  resetExitCode();
  setGithubLoginFetch(null);
});

function isolate(): { claudeHome: string; codexHome: string } {
  const homes = isolateAgentHomes("copilot-auth-");
  dir = homes.dir;
  stubGithubLogins(OCTOCAT_LOGINS);
  return { claudeHome: homes.claudeHome, codexHome: homes.codexHome };
}

// The catalog is opt-in (default false); without this a wiring or launch refresh never runs.
function enableCatalog(): void {
  new CopilotEnvConfig().set({ "codex.model-catalog": true });
}

/** The `host` key's literal host; stubIdentitySurvey accepts every identity there (9 models). */
const CONFIGURED_HOST = "https://copilot.example";

/** An id no candidate list carries: only a pin or a stored pair puts it in the table. */
const FOREIGN_ID = "my-custom-id";

/** A model the stub serves agy's User-Agent alone, under the sandbox identity. */
const AGY_ONLY_MODEL = "gemini-agy-only";

/** An identity the stub accepts under agy's User-Agent alone: a pin for agy, a refusal for the profile. */
const AGY_ONLY_ID = "antigravity-only-id";

/** FOREIGN_ID's survey row: rejected on both hosts, the in-use mark after the first cell. */
const FOREIGN_MARKED_ROW = new RegExp(
  `^${FOREIGN_ID}\\s+rejected \\(400\\) \\*\\s+rejected \\(400\\)`,
  "m",
);

/** The stub the identities tests install (stubIdentitySurvey), kept so a test can wrap it. */
let stubbedSurveyFetch: Fetch = () => Promise.reject(new Error("no survey stub installed"));

/** The catalog the stub serves `id` on a host (`enterprise`: the account's) under a User-Agent
 *  (`agy`: agy's family), or null for the PAT rejection. Copilot keys the catalog on the
 *  User-Agent too: agy's family sees one model of its own under the sandbox identity, and one
 *  identity is accepted under agy's family alone. */
function stubbedCatalog(id: string | null, enterprise: boolean, agy: boolean): Response | null {
  if (id === COPILOT_CLI_INTEGRATION_ID) return catalogResponse(enterprise ? 37 : 5);
  if (id === COPILOT_SANDBOX_INTEGRATION_ID && !enterprise) {
    return agy ? catalogResponse(2, [AGY_ONLY_MODEL]) : catalogResponse(2);
  }
  if (id === AGY_ONLY_ID && agy) return catalogResponse(1);
  return null;
}

/** The probe answers for a PAT: the CLI identity is accepted on both hosts (a 5-model generic
 *  catalog, 37 on the account host), the sandbox on the generic host only (2 models), and the
 *  codex identity (no id header), vscode-chat, and any other id are rejected. CONFIGURED_HOST
 *  accepts every identity (9 models); `designated` is the account host the user lookup names. */
function stubIdentitySurvey(designated = "https://api.enterprise.githubcopilot.com"): void {
  stubbedSurveyFetch = (input, init) => {
    const url = requestUrl(input);
    if (url.includes("/copilot_internal/user")) {
      return Promise.resolve(
        new Response(JSON.stringify({ endpoints: { api: designated } }), { status: 200 }),
      );
    }
    if (new URL(url).origin === CONFIGURED_HOST) return Promise.resolve(catalogResponse(9));
    const headers = new Headers(init?.headers);
    const catalog = stubbedCatalog(
      headers.get(INTEGRATION_ID_HEADER),
      url.startsWith("https://api.enterprise."),
      headers.get("User-Agent")?.startsWith(ANTIGRAVITY_USER_AGENT) === true,
    );
    return Promise.resolve(
      catalog ??
        new Response("Personal Access Tokens are not supported for this endpoint", {
          status: 400,
        }),
    );
  };
  setIntegrationProbeFetch(stubbedSurveyFetch);
}

const PAT_REJECTION = "400 Personal Access Tokens are not supported for this endpoint";

const GENERIC_HOST = "https://api.githubcopilot.com";

/** The first survey of a never-probed slot: every (host, identity) asked ONCE under one header
 *  set, plain text, the four candidate rows and no more, the `>` preview on the next landing's
 *  pick, and every rejection listed after the table. */
async function expectFreshSurvey(): Promise<void> {
  // One header set for every mode, so every (host, identity) is asked ONCE; the survey selects
  // nothing and writes nothing.
  const requests = new Map<string, number>();
  const surveyFetch = (input: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const key = `${requestUrl(input)} ${headers.get(INTEGRATION_ID_HEADER) ?? "-"} ${
      headers.get("User-Agent") ?? "-"
    }`;
    requests.set(key, (requests.get(key) ?? 0) + 1);
    return stubbedSurveyFetch(input, init);
  };
  setIntegrationProbeFetch(surveyFetch);
  const fresh = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect([...requests.entries()].filter(([, n]) => n !== 1)).toEqual([]);
  // The account lookup (no id, copilot-env's own User-Agent) happened exactly once.
  expect(requests.get("https://api.github.com/copilot_internal/user - copilot-env")).toBe(1);
  setIntegrationProbeFetch(stubbedSurveyFetch);
  // Color is a TTY affordance: the survey a pipe or a test reads is plain text.
  expect(fresh).not.toContain("\x1b");
  // Four candidate rows, nothing more; vscode-chat is the last candidate.
  expect(fresh).toMatch(
    /^vscode-chat\s+rejected \(400\)\s+rejected \(400\)\s+copilot-api's former default$/m,
  );
  expect(fresh).not.toContain(FOREIGN_ID);
  expect(fresh).toContain("identity: auto");
  expect(fresh).toContain("host: auto (api.githubcopilot.com in use)");
  expect(fresh).toMatch(
    /^identity\s+api\.githubcopilot\.com \(in use\)\s+api\.enterprise\.githubcopilot\.com \(account\)\s+note$/m,
  );
  expect(fresh).toMatch(/^codex\s+rejected \(400\)\s+rejected \(400\)\s+the default/m);
  // A slot never probed has nothing in use, so no `*`; `>` sits on what the next landing would
  // pick: the first candidate the host in use accepts (the codex identity is rejected there).
  expect(fresh).toMatch(
    /^copilot-developer-cli\s+accepted \(5 models\) >\s+accepted \(37 models\)\s+GitHub Copilot CLI/m,
  );
  expect(fresh).toMatch(/^copilot-developer-sandbox\s+accepted \(2 models\)\s+rejected \(400\)$/m);
  expect(fresh.match(/ \*/g)).toBeNull();
  expect(fresh.match(/\) >/g)).toHaveLength(1);
  expect(fresh).toContain("; > = would be picked by the next landing (nothing stored yet)");
  expect(fresh).toContain(
    "Nothing stored yet for this profile: run `agent init` (or `agent start`) once; it probes " +
      "on the host in use and stores the identity and host it lands on.",
  );
  expect(new CopilotEnvState().readProfileDirectPair(null)).toEqual({});
  expect(fresh).toContain(`  codex on api.githubcopilot.com: ${PAT_REJECTION}`);
  expect(fresh).toContain(
    `  copilot-developer-sandbox on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`,
  );
}

/** A pin without a stored pair marks nothing: the pin fixes the identity, so there is no pick to
 *  preview, and the host is still the probe's to find, so the `*` waits for the pair. */
async function expectPinWithoutPairMarksNothing(): Promise<void> {
  new CopilotEnvConfig().setProfile(null, { identity: COPILOT_CLI_INTEGRATION_ID });
  const pinnedEmpty = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(pinnedEmpty).toContain(`identity: pinned to ${COPILOT_CLI_INTEGRATION_ID}`);
  expect(pinnedEmpty).not.toContain(">");
  expect(pinnedEmpty.match(/ \*/g)).toBeNull();
  expect(pinnedEmpty).toContain("The host is not stored yet for this profile");
  new CopilotEnvConfig().setProfile(null, { identity: "auto" });
}

/** A pinned landing stored only the host; with the pin cleared the slot holds that half alone.
 *  The next landing re-selects from the generic host, so no pick is previewed on the stored one. */
async function expectHalfStoredSlotPreviewsNothing(): Promise<void> {
  new CopilotEnvState().setProfileDirectPair(null, {
    host: "https://api.enterprise.githubcopilot.com",
  });
  const halfStored = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(halfStored).toContain("host: auto (api.enterprise.githubcopilot.com in use)");
  expect(halfStored).not.toContain(">");
  expect(halfStored.match(/ \*/g)).toBeNull();
  expect(halfStored).toContain("The identity is not stored yet for this profile");
}

/** The stored pair is THE identity in use: one `*`, on its host, and the `>` preview is gone.
 *  Returns the table, the baseline the agent-file control compares against. */
async function expectStoredPairInUse(): Promise<string> {
  new CopilotEnvState().setProfileDirectPair(null, {
    integrationId: COPILOT_CLI_INTEGRATION_ID,
    host: GENERIC_HOST,
  });
  const stored = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(stored).toMatch(
    /^copilot-developer-cli\s+accepted \(5 models\) \*\s+accepted \(37 models\)\s/m,
  );
  expect(stored.match(/ \*/g)).toHaveLength(1);
  expect(stored).not.toContain(">");
  expect(stored).not.toContain("Nothing stored yet");
  return stored;
}

/** Negative control: an agent file baking another identity changes nothing; the files are
 *  outputs, and the survey never reads them. */
async function expectAgentFileIgnored(claudeHome: string, stored: string): Promise<void> {
  configureClaudeConfig(claudeHome, {
    mode: "direct",
    credential: { kind: "command" },
    direct: directWiring(COPILOT_SANDBOX_INTEGRATION_ID, DEFAULT_COPILOT_API_BASE),
  });
  expect(await captureStdout(() => runAuth(authAction({ identities: true })))).toBe(stored);
}

/** A pin overlays the stored identity: the mark moves to it, and the note names the overlay. */
async function expectPinOverlaysStored(): Promise<void> {
  await runAuth(authAction({ identity: COPILOT_SANDBOX_INTEGRATION_ID }));
  const pinned = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(pinned).toContain(`identity: pinned to ${COPILOT_SANDBOX_INTEGRATION_ID}`);
  expect(pinned).toMatch(
    /^copilot-developer-cli\s+accepted \(5 models\)\s+accepted \(37 models\)\s/m,
  );
  expect(pinned).toMatch(
    /^copilot-developer-sandbox\s+accepted \(2 models\) \*\s+rejected \(400\)$/m,
  );
  expect(pinned).toContain(
    "Slot: the probed identity is copilot-developer-cli; the pin overlays it at every " +
      "re-render and daemon start.",
  );
}

/** A pin that is not a built-in candidate is still probed and marked, never a bare `-`; and a
 *  stored identity no candidate list names (set here directly: a landing never stores a pin)
 *  stays in use once the pin clears, so its row stays and keeps the mark. */
async function expectForeignIdentityRows(): Promise<void> {
  new CopilotEnvConfig().setProfile(null, { identity: FOREIGN_ID });
  const foreign = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(foreign).toMatch(FOREIGN_MARKED_ROW);
  expect(foreign).toContain(`  ${FOREIGN_ID} on api.githubcopilot.com: ${PAT_REJECTION}`);

  new CopilotEnvConfig().setProfile(null, { identity: "auto" });
  new CopilotEnvState().setProfileDirectPair(null, {
    integrationId: FOREIGN_ID,
    host: GENERIC_HOST,
  });
  const storedForeign = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(storedForeign).toContain("identity: auto");
  expect(storedForeign).toMatch(FOREIGN_MARKED_ROW);
  expect(storedForeign.match(/ \*/g)).toHaveLength(1);
}

/** A credential the proxy exchanges itself (device-flow) has no identity story of its own: the
 *  credential write took the pair with it, so the slot reads as never probed again. */
async function expectExchangedCredentialClearsSlot(): Promise<void> {
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "copilot",
    token: "ghu_device",
  });
  const exchanged = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(exchanged.match(/ \*/g)).toBeNull();
  expect(exchanged).toContain("Nothing stored yet for this profile");
  expect(exchanged).not.toContain("passthrough");
}

/** A running daemon keeps the identity and host it launched with, and the table says so. */
async function expectRunningDaemonNoted(): Promise<void> {
  writeRunState({ pid: process.pid, port: 4141 });
  const running = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(running).toContain(
    "Proxy: a daemon is running and keeps the identity and host it launched with; restart it " +
      "to apply a change: `agent stop`, then `agent start`.",
  );
}

test("identity survey: one column per host, ONE mark on the slot's identity under the pin, and never a read of the agent files", async () => {
  const { claudeHome } = isolate();
  const credential = { kind: "stored", provider: "gh-token", token: "github_pat_x" } as const;
  new CopilotEnvState().setCredential(null, credential);
  stubIdentitySurvey();
  // The table is pinned at its natural width whatever terminal runs the tests.
  await withColumns(200, async () => {
    try {
      await expectFreshSurvey();
      await expectPinWithoutPairMarksNothing();
      await expectHalfStoredSlotPreviewsNothing();
      const stored = await expectStoredPairInUse();
      await expectAgentFileIgnored(claudeHome, stored);
      await expectPinOverlaysStored();
      await expectForeignIdentityRows();
      await expectExchangedCredentialClearsSlot();
      await expectRunningDaemonNoted();
    } finally {
      setIntegrationProbeFetch(null);
    }
  });
});

/** Every verdict kind on the host in use, an absent account-host cell, the would-be pick: each palette color lands. */
const SURVEY_TABLE: IdentityTableInput = {
  survey: {
    hosts: [
      {
        apiBase: GENERIC_HOST,
        role: "generic",
        verdicts: [
          { name: CODEX_IDENTITY_NAME, verdict: { kind: "rejected", detail: PAT_REJECTION } },
          { name: COPILOT_CLI_INTEGRATION_ID, verdict: { kind: "accepted", ids: catalogIds(5) } },
          {
            name: VSCODE_CHAT_INTEGRATION_ID,
            verdict: { kind: "inconclusive", detail: "503 upstream unavailable", status: 503 },
          },
        ],
      },
      {
        apiBase: "https://api.enterprise.githubcopilot.com",
        role: "designated",
        verdicts: [
          { name: CODEX_IDENTITY_NAME, verdict: { kind: "rejected", detail: PAT_REJECTION } },
          { name: COPILOT_CLI_INTEGRATION_ID, verdict: { kind: "accepted", ids: catalogIds(37) } },
        ],
      },
    ],
    designatedUnknown: false,
  },
  pinned: null,
  configuredHost: null,
  stored: {},
  pins: {},
  hostInUse: GENERIC_HOST,
  slot: { kind: "empty", wouldPick: COPILOT_CLI_INTEGRATION_ID },
  daemonRunning: false,
  profile: null,
  color: false,
};

/** Opens every SGR sequence; a line painted dim end to end splits on it into exactly three parts. */
const ESC = "\x1b";

test("identityTableLines: with color on, the palette paints the survey like agent config and strips back to the plain layout", async () => {
  await withColumns(160, () => {
    const plain = identityTableLines(SURVEY_TABLE);
    const colored = identityTableLines({ ...SURVEY_TABLE, color: true });
    expect(plain.join("\n")).not.toContain("\x1b");
    // Escapes never move a cell: stripped, the painted table IS the plain one, line for line.
    const sgr = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
    expect(colored.map((line) => line.replace(sgr, ""))).toEqual(plain);
    const painted = colored.join("\n");
    expect(painted).toContain("\x1b[1midentity\x1b[22m");
    expect(painted).toContain(`\x1b[36m${COPILOT_CLI_INTEGRATION_ID}\x1b[39m`);
    expect(painted).toContain("\x1b[32maccepted (5 models)\x1b[39m \x1b[32m>\x1b[39m");
    expect(painted).toContain("\x1b[33mrejected (400)\x1b[39m");
    expect(painted).toContain("\x1b[2munclear (503)\x1b[22m");
    expect(painted).toContain("\x1b[2m-\x1b[22m");
    expect(painted).toContain("api.githubcopilot.com \x1b[2m(in use)\x1b[22m");
    // The legend, every note, and every reason are dim end to end: one open, one close, so the
    // host label inside a reason never nests a dim of its own.
    const dimWhole = (line: string | undefined, indent = ""): boolean =>
      line?.startsWith(`${indent}\x1b[2m`) === true &&
      line.endsWith("\x1b[22m") &&
      line.split(ESC).length === 3;
    expect(dimWhole(colored.find((line) => line.includes("* = the profile's identity")))).toBe(
      true,
    );
    expect(dimWhole(colored.find((line) => line.includes("Nothing stored yet")))).toBe(true);
    const reason = colored.find((line) => line.includes("codex on api.enterprise."));
    expect(reason).toContain("(account)");
    expect(dimWhole(reason, "  ")).toBe(true);
  });
});

test("identity survey: columns are the generic host, the account's when it differs, and the host in use (the literal, else the stored host)", async () => {
  isolate();
  const credential = { kind: "stored", provider: "gh-token", token: "github_pat_x" } as const;
  new CopilotEnvState().setCredential(null, credential);
  await withColumns(200, async () => {
    try {
      // The account is served on the generic host: one column, marked in use.
      stubIdentitySurvey("https://api.githubcopilot.com");
      const one = await captureStdout(() => runAuth(authAction({ identities: true })));
      expect(one).toMatch(/^identity\s+api\.githubcopilot\.com \(in use\)\s+note$/m);
      expect(one).not.toContain("(account)");

      // A literal adds its column and takes the in-use mark over the stored host: the stored codex
      // identity is marked on the literal's column, where every identity is accepted.
      new CopilotEnvState().setProfileDirectPair(null, { integrationId: null, host: GENERIC_HOST });
      new CopilotEnvConfig().setProfile(null, { host: CONFIGURED_HOST });
      stubIdentitySurvey();
      const three = await captureStdout(() => runAuth(authAction({ identities: true })));
      expect(three).toContain(`host: ${CONFIGURED_HOST}`);
      expect(three).toMatch(
        /^identity\s+api\.githubcopilot\.com\s+api\.enterprise\.githubcopilot\.com \(account\)\s+copilot\.example \(host, in use\)\s+note$/m,
      );
      expect(three).toMatch(
        /^codex\s+rejected \(400\)\s+rejected \(400\)\s+accepted \(9 models\) \*\s+the default/m,
      );
      expect(three.match(/ \*/g)).toHaveLength(1);

      // Under `auto` the stored host is the host in use: a column of its own when the account lookup
      // fails (no account column to merge into), tagged as stored, and the mark sits there.
      new CopilotEnvConfig().delProfile(null, "host");
      new CopilotEnvState().setProfileDirectPair(null, {
        integrationId: COPILOT_CLI_INTEGRATION_ID,
        host: "https://api.enterprise.githubcopilot.com",
      });
      setIntegrationProbeFetch((input, init) => {
        if (requestUrl(input).includes("/copilot_internal/user")) {
          return Promise.resolve(new Response("upstream", { status: 503 }));
        }
        return stubbedSurveyFetch(input, init);
      });
      const storedHost = await captureStdout(() => runAuth(authAction({ identities: true })));
      expect(storedHost).toContain("host: auto (api.enterprise.githubcopilot.com in use)");
      expect(storedHost).toMatch(
        /^identity\s+api\.githubcopilot\.com\s+api\.enterprise\.githubcopilot\.com \(stored, in use\)\s+note$/m,
      );
      expect(storedHost).toMatch(
        /^copilot-developer-cli\s+accepted \(5 models\)\s+accepted \(37 models\) \*\s/m,
      );
      expect(storedHost).toContain(
        "Host: the account's designated host could not be looked up (transient); only the hosts " +
          "above were surveyed.",
      );

      // A literal equal to the account's host is one column, in its account role.
      stubIdentitySurvey();
      new CopilotEnvConfig().setProfile(null, { host: "https://api.enterprise.githubcopilot.com" });
      const merged = await captureStdout(() => runAuth(authAction({ identities: true })));
      expect(merged).toMatch(
        /^identity\s+api\.githubcopilot\.com\s+api\.enterprise\.githubcopilot\.com \(account, in use\)\s+note$/m,
      );
      expect(merged).not.toContain("host, in use");
    } finally {
      setIntegrationProbeFetch(null);
    }
  });
});

test("identity survey: at 80 columns the note wraps inside its own column, never under the identity", async () => {
  isolate();
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "gh-token",
    token: "github_pat_x",
  });
  // One host column (the account is served on the generic host), so the columns fit and wrap.
  stubIdentitySurvey("https://api.githubcopilot.com");
  await withColumns(80, async () => {
    try {
      const lines = (await captureStdout(() => runAuth(authAction({ identities: true })))).split(
        "\n",
      );
      expect(lines.filter((line) => line.length > 80)).toEqual([]);
      const header = lines.find((line) => line.startsWith("identity  "));
      const noteAt = header?.indexOf("note") ?? -1;
      expect(noteAt).toBeGreaterThan(0);
      // The codex note breaks before its longest word; the continuation starts where the note
      // column does, with every cell before it blank.
      const continuation = lines.find((line) => /^\s+Copilot-Integration-Id/.test(line));
      expect(continuation?.search(/\S/)).toBe(noteAt);
    } finally {
      setIntegrationProbeFetch(null);
    }
  });
});

/** Every surveyed host rejecting the id refuses the pin, naming each host's answer. */
async function expectEveryHostRejectionRefuses(): Promise<void> {
  await expect(runAuth(authAction({ identity: VSCODE_CHAT_INTEGRATION_ID }))).rejects.toThrow(
    [
      `every host rejects this credential under \`${VSCODE_CHAT_INTEGRATION_ID}\`; not pinned:`,
      `  - api.githubcopilot.com: ${PAT_REJECTION}`,
      `  - api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`,
    ].join("\n"),
  );
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();
}

/** Accepted on the generic host, rejected on the account's: pinned, and the warning names what
 *  carried it; `auto` then clears the pin. */
async function expectOneAcceptancePinsAndNarrates(): Promise<void> {
  const narrated = await captureStderr(() =>
    runAuth(authAction({ identity: COPILOT_SANDBOX_INTEGRATION_ID })),
  );
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_SANDBOX_INTEGRATION_ID);
  // consola's fancy reporter strips the backticks around the id; the CI reporter keeps them.
  expect(narrated).toMatch(
    new RegExp(
      `api\\.enterprise\\.githubcopilot\\.com \\(account\\): rejects \`?${COPILOT_SANDBOX_INTEGRATION_ID}\`? ` +
        `\\(${PAT_REJECTION}\\); pinning on api\\.githubcopilot\\.com accepting it\\.`,
    ),
  );

  await runAuth(authAction({ identity: "auto" }));
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();
}

/** A transient account-host lookup leaves that host unknown and a blocked generic host (403) is
 *  inconclusive: nothing definitive stands against the pin, so it lands unverified and says so. */
async function expectUnverifiedPinLands(): Promise<void> {
  setIntegrationProbeFetch((input) =>
    Promise.resolve(
      requestUrl(input).includes("/copilot_internal/user")
        ? new Response("upstream", { status: 503 })
        : new Response("forbidden", { status: 403 }),
    ),
  );
  const unknown = await captureStderr(() =>
    runAuth(authAction({ identity: COPILOT_SANDBOX_INTEGRATION_ID })),
  );
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_SANDBOX_INTEGRATION_ID);
  expect(unknown).toContain(
    "The account's designated host could not be looked up (transient); pinning unverified.",
  );
}

/** Under a literal every request goes there, so its rejection alone refuses the pin even though
 *  another host accepts the identity (the enterprise host rejects the sandbox id in this stub). */
async function expectLiteralHostRejectionRefuses(): Promise<void> {
  await runAuth(authAction({ identity: "auto" }));
  stubIdentitySurvey();
  new CopilotEnvConfig().setProfile(null, { host: "https://api.enterprise.githubcopilot.com" });
  await expect(runAuth(authAction({ identity: COPILOT_SANDBOX_INTEGRATION_ID }))).rejects.toThrow(
    "api.enterprise.githubcopilot.com (account, in use) rejects this credential under " +
      `\`${COPILOT_SANDBOX_INTEGRATION_ID}\`; not pinned, every request goes to the ` +
      `host in use: ${PAT_REJECTION}`,
  );
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();
}

/** Under `auto` the same rule reads the host auto WOULD select for the pin: the generic host
 *  answers 400 for the sandbox id (kept: 400 is an identity answer), so its rejection refuses the
 *  pin even though the account's host accepts that id; the CLI id, accepted there, pins. */
async function expectAutoHostRejectionRefuses(): Promise<void> {
  new CopilotEnvConfig().delProfile(null, "host");
  setIntegrationProbeFetch((input, init) => {
    const url = requestUrl(input);
    if (url.includes("/copilot_internal/user")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ endpoints: { api: "https://api.enterprise.githubcopilot.com" } }),
          { status: 200 },
        ),
      );
    }
    const id = new Headers(init?.headers).get(INTEGRATION_ID_HEADER);
    const enterprise = url.startsWith("https://api.enterprise.");
    const accepted =
      id === COPILOT_CLI_INTEGRATION_ID || (id === COPILOT_SANDBOX_INTEGRATION_ID && enterprise);
    return Promise.resolve(
      accepted
        ? new Response(JSON.stringify({ data: [{}] }), { status: 200 })
        : new Response("Personal Access Tokens are not supported for this endpoint", {
            status: 400,
          }),
    );
  });
  await expect(runAuth(authAction({ identity: COPILOT_SANDBOX_INTEGRATION_ID }))).rejects.toThrow(
    "api.githubcopilot.com rejects this credential under " +
      `\`${COPILOT_SANDBOX_INTEGRATION_ID}\`; not pinned, every request goes to the host auto ` +
      `selects for this identity: ${PAT_REJECTION}`,
  );
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();
  await runAuth(authAction({ identity: COPILOT_CLI_INTEGRATION_ID }));
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_CLI_INTEGRATION_ID);
}

test("set identity <id>: refused only when EVERY host rejects; one acceptance pins and names the other verdicts; auto clears", async () => {
  isolate();
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "gh-token",
    token: "github_pat_x",
  });
  stubIdentitySurvey();
  try {
    await expectEveryHostRejectionRefuses();
    await expectOneAcceptancePinsAndNarrates();
    await expectUnverifiedPinLands();
    await expectLiteralHostRejectionRefuses();
    await expectAutoHostRejectionRefuses();
  } finally {
    setIntegrationProbeFetch(null);
  }
});

test("auth --get and the proxy-token resolver return the credential without a catalog refresh or a Codex config rewrite: a due catalog and a healable Codex config stay byte-identical", async () => {
  isolate();
  enableCatalog();
  // What a refresh would act on: a config with our provider and no catalog
  // reference (the sync's add-only heal), no catalog file, and a throttle that reads as due.
  const codexHome = join(dir, ".codex");
  mkdirSync(codexHome, { recursive: true });
  const configPath = join(codexHome, "config.toml");
  writeFileSync(configPath, stringify({ model_provider: "copilot-env" }));
  const configBytes = readFileSync(configPath, "utf8");
  const catalogFile = new CopilotApiPaths().codexModelCatalogFile;
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "gh-token",
    token: "ghu_stored123",
  });

  expect(await captureStdout(() => runAuth(authAction({ get: true })))).toBe("ghu_stored123\n");
  expect(process.exitCode).toBe(0);
  expect(await captureStdout(() => Promise.resolve(runPrintProxyToken(null)))).toMatch(
    /^[0-9a-f]{64}\n$/,
  );

  expect(readFileSync(configPath, "utf8")).toBe(configBytes);
  expect(existsSync(catalogFile)).toBe(false);
  // Not even the refresh's own bookkeeping ran: the attempt stamp is what a refresh writes first.
  expect(new CopilotEnvState().read().codexCatalogLastAttemptMs).toBe(0);
});

// --- one identity per harness ---------------------------------------------------------------------

/** The default wired Direct in the scratch homes: a stored PAT, the recorded mode, the probed pair
 *  (the CLI identity on the generic host, which the survey stub accepts), the picker by key (a
 *  catalog fetch under agy's own User-Agent reaches no stub), and the agent files rendered. */
async function wireDirectDefault(): Promise<void> {
  const state = new CopilotEnvState();
  state.setCredential(null, { kind: "stored", provider: "gh-token", token: "github_pat_x" });
  state.recordDefaultMode("direct");
  state.setProfileDirectPair(null, {
    integrationId: COPILOT_CLI_INTEGRATION_ID,
    host: GENERIC_HOST,
  });
  new CopilotEnvConfig().set({ "antigravity.models": "claude-haiku-5.5" });
  await captureStderr(() => resyncProfile(null, []));
}

/** The `Copilot-Integration-Id` agy's rendering carries, or null for none. */
function antigravityHeaderId(): string | null {
  const read = readGatewayEnv(null);
  if (read.kind !== "env") throw new Error(`agy's rendering is ${read.kind}`);
  const headers = read.env[GATEWAY_HEADERS_ENV];
  if (headers === undefined) return null;
  return (JSON.parse(headers) as Record<string, string>)[INTEGRATION_ID_HEADER] ?? null;
}

function digests(paths: readonly string[]): string[] {
  return paths.map((path) => createHash("sha256").update(readFileSync(path)).digest("hex"));
}

/** The pin for one harness: agy on an id-bearing identity while Claude and Codex keep the
 *  profile's. */
async function expectHarnessPinRendersThatHarnessAlone(agyEnvPath: string): Promise<void> {
  const others = [join(dir, ".claude", "settings.json"), join(dir, ".codex", "config.toml")];
  const before = digests(others);
  expect(antigravityHeaderId()).toBe(COPILOT_CLI_INTEGRATION_ID);

  // The dry run plans the store and agy's rendering, nothing of Claude's or Codex's.
  const plan = await withDryRun(() =>
    runAuth({
      kind: "identity",
      profile: null,
      choice: { kind: "pin", id: COPILOT_SANDBOX_INTEGRATION_ID },
      harness: "antigravity",
    }),
  );
  expect(plan.status).toBe("done");
  expect(plan.changes.map((change) => change.path).sort()).toEqual(
    [new CopilotApiPaths().stateStoreFile, agyEnvPath].sort(),
  );
  expect(digests(others)).toEqual(before);
  expect(antigravityHeaderId()).toBe(COPILOT_CLI_INTEGRATION_ID);

  const said = await captureStderr(() =>
    runAuth({
      kind: "identity",
      profile: null,
      choice: { kind: "pin", id: COPILOT_SANDBOX_INTEGRATION_ID },
      harness: "antigravity",
    }),
  );
  expect(said).toContain(
    `identity = ${COPILOT_SANDBOX_INTEGRATION_ID} for Antigravity (pinned; ` +
      "`agent profile set identity auto --antigravity` returns it to the profile's).",
  );
  expect(said).toContain("Re-rendered the Direct files of Antigravity.");
  expect(new CopilotEnvState().readHarnessIdentities(null)).toEqual({
    antigravity: COPILOT_SANDBOX_INTEGRATION_ID,
  });
  expect(antigravityHeaderId()).toBe(COPILOT_SANDBOX_INTEGRATION_ID);
  expect(digests(others)).toEqual(before);
  // Health's readers see the same files: Claude's headers still carry the profile's id, agy's
  // rendering its own (what the drift compare judges against the accessor).
  expect(bakedClaudeIntegrationId(readTextResult(others[0] ?? ""))).toBe(
    COPILOT_CLI_INTEGRATION_ID,
  );
  expect(
    bakedAntigravityIntegrationId(
      inspectAntigravityWiring(
        readTextResult(antigravitySettingsPath()),
        readTextResult(agyEnvPath),
        4141,
      ),
    ),
  ).toBe(COPILOT_SANDBOX_INTEGRATION_ID);
  // The profile's pin and pair stand: the harness pin is an overlay of agy's alone.
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();
  expect(new CopilotEnvState().readProfileDirectPair(null)).toEqual({
    integrationId: COPILOT_CLI_INTEGRATION_ID,
    host: GENERIC_HOST,
  });
}

/** The survey's harness rows: each harness's identity, and the pinned one's catalog against the
 *  profile's on the host in use (the sandbox lists m0 and m1 of the CLI identity's five). */
async function expectHarnessRowsUnderTheSurvey(): Promise<void> {
  const survey = await captureStdout(() => runAuth(authAction({ identities: true })));
  expect(survey).toMatch(
    /^harness\s+identity\s+origin\s+models vs the profile's \(host in use\)$/m,
  );
  expect(survey).toMatch(/^Claude\s+copilot-developer-cli\s+the profile's$/m);
  expect(survey).toMatch(/^Codex\s+copilot-developer-cli\s+the profile's$/m);
  expect(survey).toMatch(/^Antigravity\s+copilot-developer-sandbox\s+its own pin\s+-m2 -m3 -m4$/m);
}

/** `agent models --antigravity` lists under agy's own header set: its identity starred, its
 *  User-Agent's catalog (the model the stub serves agy's family alone), its refused rows. The
 *  listing reads the catalogs through the default fetch, so the survey stub stands in for it; a
 *  discovery ping (a POST) is refused, so no catalog-less row is verified servable. */
async function expectModelsUnderTheHarnessIdentity(): Promise<void> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    init?.method === "POST"
      ? Promise.resolve(new Response("not found", { status: 404 }))
      : stubbedSurveyFetch(requestUrl(input), init)) as typeof fetch;
  try {
    const listing = words(
      (await captureChannels(() => runModels({ mode: "auto", harness: "antigravity" }))).all,
    );
    expect(listing).toContain("via GitHub Copilot Direct");
    expect(listing).toMatch(/d copilot-developer-cli\s+s copilot-developer-sandbox\*/);
    expect(listing).toContain("(* in force for Antigravity)");
    expect(listing).toContain(
      "harnesses: Claude copilot-developer-cli, Codex copilot-developer-cli, Antigravity copilot-developer-sandbox",
    );
    // m2..m4 are the CLI identity's alone: refused under agy's, and `set identity <id> --antigravity` switches.
    expect(listing).toContain(
      "3 rows without s are refused under the identity in force for Antigravity",
    );
    expect(listing).toContain("`set identity <id> --antigravity` switches");
    expect(listing).toContain(AGY_ONLY_MODEL);
    const profileView = words(
      (await captureChannels(() => runModels({ mode: "auto", harness: null }))).all,
    );
    expect(profileView).toMatch(/d copilot-developer-cli\*\s+s copilot-developer-sandbox\s/);
    expect(profileView).toContain("(* in force)");
    expect(profileView).not.toContain(AGY_ONLY_MODEL);
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** The profile-wide forms take the harness pins with them: every harness bakes the profile's. */
async function expectProfileWideFormClearsHarnessPins(): Promise<void> {
  const said = await captureStderr(() => runAuth(authAction({ identity: "auto" })));
  expect(said).toContain("identity = auto for every harness");
  expect(said).toContain("Re-rendered the Direct files of Claude, Codex, Antigravity.");
  expect(new CopilotEnvState().readHarnessIdentities(null)).toEqual({});
  expect(antigravityHeaderId()).toBe(COPILOT_CLI_INTEGRATION_ID);
}

/** A harness pin is validated under the harness's own header set: an identity Copilot accepts
 *  under agy's User-Agent alone pins for agy and is refused for the profile (every host rejects
 *  it under the codex User-Agent). */
async function expectHarnessPinValidatedUnderItsOwnHeaders(): Promise<void> {
  await expect(runAuth(authAction({ identity: AGY_ONLY_ID }))).rejects.toThrow(
    `every host rejects this credential under \`${AGY_ONLY_ID}\`; not pinned:`,
  );
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();
  await captureStderr(() =>
    runAuth({
      kind: "identity",
      profile: null,
      choice: { kind: "pin", id: AGY_ONLY_ID },
      harness: "antigravity",
    }),
  );
  expect(new CopilotEnvState().readHarnessIdentities(null)).toEqual({ antigravity: AGY_ONLY_ID });
  expect(antigravityHeaderId()).toBe(AGY_ONLY_ID);
  await captureStderr(() => runAuth(authAction({ identity: "auto" })));
  expect(new CopilotEnvState().readHarnessIdentities(null)).toEqual({});
}

/** The per-harness form off Direct is refused at the write, naming the route: one profile per identity. */
async function expectHarnessPinRefusedOffDirect(): Promise<void> {
  const state = new CopilotEnvState();
  state.commitProfile(WORK, {
    credential: { kind: "stored", provider: "gh-token", token: "github_pat_work" },
    mode: "proxy",
  });
  await expect(
    runAuth({
      kind: "identity",
      profile: WORK,
      choice: { kind: "pin", id: COPILOT_CLI_INTEGRATION_ID },
      harness: "antigravity",
    }),
  ).rejects.toThrow(
    [
      "Antigravity's identity cannot differ from the profile's: profile 'work' is wired to the " +
        "proxy, which sends one identity for every client.",
      "  `copilot-developer-cli` for Antigravity alone is Direct's: each Direct harness sends its own headers",
      "Fix:",
      "  agent profile <name> add --direct                          one profile per identity: a Direct one for Antigravity",
      "  agent profile <name> identity --set copilot-developer-cli  its identity, every harness of that profile",
    ].join("\n"),
  );
  expect(state.readHarnessIdentities(WORK)).toEqual({});
  // `auto --<harness>` is the same Direct-only form.
  await expect(
    runAuth({ kind: "identity", profile: WORK, choice: { kind: "auto" }, harness: "antigravity" }),
  ).rejects.toThrow("`auto` for Antigravity alone is Direct's");
  // The profile-wide pin still lands on a proxy profile: the daemon applies it at its next start.
  const said = await captureStderr(() =>
    runAuth({
      kind: "identity",
      profile: WORK,
      choice: { kind: "pin", id: COPILOT_CLI_INTEGRATION_ID },
      harness: null,
    }),
  );
  expect(said).toContain(`identity = ${COPILOT_CLI_INTEGRATION_ID} for every harness (pinned;`);
  expect(said).not.toContain("Re-rendered");
  expect(said).toContain("next daemon launch");
}

/** The real report's row `id` for `scope` on `profile`, gathered from the files and the store. */
async function healthRow(
  scope: "antigravity" | "claude" | "auth",
  profile: Profile,
  id: string,
): Promise<CheckResult | undefined> {
  const facts = await gatherFacts(scope, { profile }, offlineProbeDeps());
  return evaluateAll(scope, facts).find((row) => row.id === id);
}

/** Health reads each Direct file against the slot through the accessor: agy's row names its own
 *  pin and Claude's the profile's, both green; Claude's headers edited to another id warn with
 *  Claude's sync; a proxy rendering carries no identity row; a named profile's pin is narrated on
 *  its auth row. Runs after the proxy profile `work` exists. */
async function expectHealthReadsTheFilesAgainstTheSlot(): Promise<void> {
  const state = new CopilotEnvState();
  const credential = { kind: "stored", provider: "gh-token", token: "github_pat_x" } as const;
  state.setHarnessIdentity(null, "antigravity", COPILOT_SANDBOX_INTEGRATION_ID);
  await captureStderr(() => resyncProfile(null, ["antigravity"]));
  const agy = await healthRow("antigravity", null, "setup.antigravity");
  expect([agy?.status, agy?.fix]).toEqual(["ok", undefined]);
  expect(agy?.detail).toContain(`identity: ${COPILOT_SANDBOX_INTEGRATION_ID}`);
  const claude = await healthRow("claude", null, "setup.claude");
  expect([claude?.status, claude?.fix]).toEqual(["ok", undefined]);
  expect(claude?.detail).toContain(`identity: ${COPILOT_CLI_INTEGRATION_ID}`);

  // The stale rendering: Claude's headers no longer say what the slot says.
  const settingsPath = join(dir, ".claude", "settings.json");
  const original = readFileSync(settingsPath, "utf8");
  writeFileSync(
    settingsPath,
    original.replaceAll(COPILOT_CLI_INTEGRATION_ID, VSCODE_CHAT_INTEGRATION_ID),
  );
  const stale = await healthRow("claude", null, "setup.claude");
  expect([stale?.status, stale?.fix]).toEqual(["warn", "agent profile sync --claude"]);
  expect(stale?.detail).toContain(
    `identity: ${VSCODE_CHAT_INTEGRATION_ID}, the slot says ${COPILOT_CLI_INTEGRATION_ID} (stale rendering)`,
  );
  writeFileSync(settingsPath, original);

  // A proxy rendering has no identity to judge: the daemon sends one for every client.
  writeAntigravityEnv(WORK, {
    route: { mode: "proxy", port: "4141" },
    token: "daemon-key",
    models: ["claude-haiku-5.5"],
  });
  const proxy = await healthRow("antigravity", WORK, "setup.antigravity");
  expect(proxy?.detail).toContain("provider: proxy");
  expect(proxy?.detail).not.toContain("identity:");

  // A named profile's pin travels to its auth row.
  const pinned = parseProfileName("pinned");
  state.commitProfile(pinned, { credential, mode: "direct" });
  state.setHarnessIdentity(pinned, "antigravity", COPILOT_CLI_INTEGRATION_ID);
  const auth = await healthRow("auth", pinned, "setup.auth");
  expect(auth?.detail).toContain(
    `Antigravity's Copilot integration id pinned to '${COPILOT_CLI_INTEGRATION_ID}' ` +
      "(`agent profile pinned identity`)",
  );
}

// What would drift silently: agy's rendering carrying the profile's identity under a pin of its own
// (no Gemini model for it), Claude's or Codex's files moving under a pin that names agy alone, a
// proxy profile accepting a per-harness pin the daemon cannot send, or the profile-wide form
// leaving a harness pinned apart.
test(
  "set identity <id> --antigravity rewrites agy's rendering alone (the dry run plans exactly it), " +
    "the survey and `agent models --antigravity` show agy under its own header set, `set identity " +
    "auto` takes the harness pins with it, a proxy profile refuses the per-harness form, and " +
    "health reads each Direct file against the slot",
  async () => {
    isolate();
    stubIdentitySurvey();
    const agyEnvPath = antigravityEnvPath(null);
    try {
      await withColumns(200, async () => {
        await wireDirectDefault();
        await expectHarnessPinRendersThatHarnessAlone(agyEnvPath);
        await expectHarnessRowsUnderTheSurvey();
        await expectModelsUnderTheHarnessIdentity();
        await expectProfileWideFormClearsHarnessPins();
        await expectHarnessPinValidatedUnderItsOwnHeaders();
        await expectHarnessPinRefusedOffDirect();
        await expectHealthReadsTheFilesAgainstTheSlot();
      });
    } finally {
      setIntegrationProbeFetch(null);
    }
  },
);
