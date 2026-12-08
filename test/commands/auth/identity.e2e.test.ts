import { afterEach, mock, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { stringify } from "smol-toml";
import { authAction, listingAction, runAuth } from "../../../src/commands/auth/auth.ts";
import {
  type IdentityViewPage,
  identityViewJson,
  identityViewLines,
} from "../../../src/commands/auth/identity_view.ts";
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
import type { ModelListEntry } from "../../../src/copilot/models/model_list.ts";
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
import {
  identityView as buildIdentityView,
  type ViewSources,
} from "../../../src/harness/identity_view.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import {
  ANTIGRAVITY_USER_AGENT,
  codexUserAgent,
} from "../../../src/harness/wiring/direct_user_agent.ts";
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
import {
  catalogEntries,
  catalogResponse,
  fetchStub,
  requestUrl,
} from "../../helpers/fetch_input.ts";
import { runCli } from "../../helpers/run.ts";
import { expect, test } from "../../helpers/testing.ts";
import { captureStderr, captureStdout, OCTOCAT_LOGINS, WORK } from "./auth_fixtures.ts";

const restoreEnv = envSnapshot();
let dir = "";

/** A discovery POST (the oracle, a ping) the stub refuses, so no unlisted model is verified. */
const refuseDiscovery = (): Response => new Response("not found", { status: 404 });

/** How the stubbed global fetch answers a discovery POST; one scenario swaps it to verify a model. */
let answerDiscovery: (url: string, init: RequestInit | undefined) => Response = refuseDiscovery;

afterEach(() => {
  restoreEnv();
  resetExitCode();
  setGithubLoginFetch(null);
  mock.restore();
  answerDiscovery = refuseDiscovery;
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
  // The view checks the unlisted models through the default fetch once an identity is in use:
  // the same catalogs answer its reads, and `answerDiscovery` its POSTs.
  const stub = fetchStub((url, init) =>
    init?.method === "POST" ? answerDiscovery(url, init) : stubbedSurveyFetch(url, init),
  );
  spyOn(globalThis, "fetch").mockImplementation(stub.fetch);
}

const PAT_REJECTION = "400 Personal Access Tokens are not supported for this endpoint";

const GENERIC_HOST = "https://api.githubcopilot.com";

/** The cells of each line of `lines`: a line split where two or more spaces separate its
 *  columns, a rule line dropped, so an expectation states the words and never the widths. */
function cells(lines: string[]): string[][] {
  return lines
    .filter((line) => line.trim() !== "" && !/^[\s-]+$/.test(line))
    .map((line) => line.trim().split(/\s{2,}/));
}

/** The key under the model rows: every line from its header to the end of the view. */
function keyOf(view: string): string[][] {
  const lines = view.trimEnd().split("\n");
  return cells(lines.slice(lines.findIndex((line) => /^\s+identity\s+used by\b/.test(line))));
}

/** The model rows above the key: every line between the count and the key's blank line. */
function modelRowsOf(view: string): string[][] {
  const lines = view.split("\n");
  return cells(lines.slice(1, lines.indexOf("")));
}

/** The key's header and identity rows for the PAT stub on the generic host in use: the CLI
 *  identity carries `cliUse` and the sandbox `sandboxUse` in the `used by` column. */
function patRows(cliUse: string[] = [], sandboxUse: string[] = []): string[][] {
  return [
    ["identity", "used by", "1", "2"],
    ["c", "codex", "rejected (400)", "rejected (400)"],
    ["d", "copilot-developer-cli", ...cliUse, "5 models", "37 models"],
    ["s", "copilot-developer-sandbox", ...sandboxUse, "2 models", "rejected (400)"],
    ["v", "vscode-chat", "rejected (400)", "rejected (400)"],
  ];
}

/** The key's host rows with the generic host in use and the account's host second. */
const GENERIC_IN_USE = [
  ["1", "api.githubcopilot.com (in use)"],
  ["2", "api.enterprise.githubcopilot.com (account)"],
];

/** Every rejection the PAT stub answers, as the lines under the key name them. */
const PAT_REJECTIONS = [
  [`codex on api.githubcopilot.com: ${PAT_REJECTION}`],
  [`codex on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
  [`copilot-developer-sandbox on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
  [`vscode-chat on api.githubcopilot.com: ${PAT_REJECTION}`],
  [`vscode-chat on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
];

/** The `used by` cell of an identity every harness sends. */
const EVERY_HARNESS = "Claude, Codex, Antigravity";

/** The default profile's view, through the action both registrations run. */
function identityView(): Promise<string> {
  return captureStdout(() => listingAction({}, null));
}

/** `--json` prints one JSON document. On an empty slot a harness's list probes for its identity
 *  and narrates the one it lands on (the stub rejects the codex identity), and that line must go
 *  to stderr, never ahead of the document. */
async function expectHarnessJsonIsOneDocument(): Promise<void> {
  const out = await captureStdout(() => listingAction({ codex: true, json: true }, null));
  const listing = JSON.parse(out) as { models: { id: string }[] };
  expect({ ...listing, models: listing.models.map((model) => model.id) }).toEqual({
    source: "direct",
    harness: "codex",
    identity: COPILOT_CLI_INTEGRATION_ID,
    models: ["m0", "m1", "m2", "m3", "m4"],
  });
}

/** The first view of a never-probed slot: every (host, identity) asked ONCE under one header
 *  set, plain text, the four candidate rows and no more, the next landing's pick named in
 *  `used by`, and every rejection listed after the key. */
async function expectFreshView(): Promise<void> {
  // One header set for every mode, so every (host, identity) is asked ONCE; the view selects
  // nothing and writes nothing.
  const asked: { target: string; userAgent: string }[] = [];
  const surveyFetch = (input: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    asked.push({
      target: `${requestUrl(input)} ${headers.get(INTEGRATION_ID_HEADER) ?? "-"}`,
      userAgent: headers.get("User-Agent") ?? "-",
    });
    return stubbedSurveyFetch(input, init);
  };
  setIntegrationProbeFetch(surveyFetch);
  const fresh = await identityView();
  const targets = asked.map((request) => request.target);
  expect(targets.filter((target, i) => targets.indexOf(target) !== i)).toEqual([]);
  // The account lookup goes out once under copilot-env's own User-Agent; every catalog read
  // shares one other, the profile's.
  const lookup = "https://api.github.com/copilot_internal/user -";
  expect(asked.filter((request) => request.target === lookup)).toEqual([
    { target: lookup, userAgent: "copilot-env" },
  ]);
  const catalogAgents = asked.filter((r) => r.target !== lookup).map((r) => r.userAgent);
  expect([...new Set(catalogAgents)]).toEqual([codexUserAgent()]);
  setIntegrationProbeFetch(stubbedSurveyFetch);
  // Color is a TTY affordance: the view a pipe or a test reads is plain text.
  expect(fresh).not.toContain("\x1b");
  // A slot never probed has nothing in use, so no harness is named; the next landing's pick is
  // the first candidate the host in use accepts (the codex identity is rejected there).
  expect(keyOf(fresh)).toEqual([
    ...patRows(["(the next landing's pick)"]),
    ...GENERIC_IN_USE,
    ["identity: auto", "host: auto"],
    [
      "Nothing stored yet for this profile: run `agent init` (or `agent start`) once; it probes " +
        "on the host in use and stores the identity and host it lands on.",
    ],
    ...PAT_REJECTIONS,
  ]);
  expect(new CopilotEnvState().readProfileDirectPair(null)).toEqual({});
}

/** A pin without a stored pair names no harness: the pin fixes the identity, so there is no
 *  pick to preview, and the host is still the probe's to find. */
async function expectPinWithoutPairNamesNoHarness(): Promise<void> {
  new CopilotEnvConfig().setProfile(null, { identity: COPILOT_CLI_INTEGRATION_ID });
  expect(keyOf(await identityView())).toEqual([
    ...patRows(),
    ...GENERIC_IN_USE,
    [`identity: pinned to ${COPILOT_CLI_INTEGRATION_ID}`, "host: auto"],
    [
      "The host is not stored yet for this profile: run `agent init` (or `agent start`) once; " +
        "it probes and stores what it lands on.",
    ],
    ...PAT_REJECTIONS,
  ]);
  new CopilotEnvConfig().setProfile(null, { identity: "auto" });
}

/** A pinned landing stored only the host; with the pin cleared the slot holds that half alone.
 *  The stored host is the host in use, so it leads the hosts, and the next landing re-selects
 *  from the generic host, so no pick is previewed. */
async function expectHalfStoredSlotPreviewsNothing(): Promise<void> {
  new CopilotEnvState().setProfileDirectPair(null, {
    host: "https://api.enterprise.githubcopilot.com",
  });
  expect(keyOf(await identityView())).toEqual([
    ["identity", "used by", "1", "2"],
    ["c", "codex", "rejected (400)", "rejected (400)"],
    ["d", "copilot-developer-cli", "37 models", "5 models"],
    ["s", "copilot-developer-sandbox", "rejected (400)", "2 models"],
    ["v", "vscode-chat", "rejected (400)", "rejected (400)"],
    ["1", "api.enterprise.githubcopilot.com (account, in use)"],
    ["2", "api.githubcopilot.com"],
    ["identity: auto", "host: auto"],
    [
      "The identity is not stored yet for this profile: run `agent init` (or `agent start`) " +
        "once; it probes and stores what it lands on.",
    ],
    [`codex on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
    [`codex on api.githubcopilot.com: ${PAT_REJECTION}`],
    [`copilot-developer-sandbox on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
    [`vscode-chat on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
    [`vscode-chat on api.githubcopilot.com: ${PAT_REJECTION}`],
  ]);
}

/** A harness pinned apart keeps its name on a slot holding half a pair: its files bake the pin
 *  whatever the profile lands on, and the harnesses following the profile are still not named. */
async function expectHarnessPinNamedOnHalfStoredSlot(): Promise<void> {
  new CopilotEnvState().setHarnessIdentity(null, "antigravity", COPILOT_SANDBOX_INTEGRATION_ID);
  expect(keyOf(await identityView()).slice(2, 4)).toEqual([
    ["d", "copilot-developer-cli", "37 models", "5 models"],
    ["s", "copilot-developer-sandbox", "Antigravity (pinned)", "rejected (400)", "2 models"],
  ]);
  new CopilotEnvState().setHarnessIdentity(null, "antigravity", null);
}

/** The model rows under the stored CLI identity on the generic host. Host 1's group is the host
 *  in use; host 2's shows only on the rows it differs on (the enterprise host lists all 37 under
 *  the CLI identity and rejects the sandbox), so m2 to m4, where both hosts agree, carry one
 *  group. The rows no harness can run (the CLI identity lists five here) come last. */
function storedPairModelRows(): string[][] {
  const unrunnable = catalogEntries(37)
    .map((model) => model.id)
    .filter((id) => !["m0", "m1", "m2", "m3", "m4"].includes(id))
    .sort((a, b) => a.localeCompare(b));
  return [
    ["model", "name", "1", "2", "details"],
    ["Other"],
    ["m0", ".ds.", ".d.."],
    ["m1", ".ds.", ".d.."],
    ["m2", ".d.."],
    ["m3", ".d.."],
    ["m4", ".d.."],
    ...unrunnable.map((id) => [id, "....", ".d.."]),
  ];
}

/** The stored pair is THE identity in use: every harness sends it, so its row names all three,
 *  and the pick preview is gone. `--json` prints the same view as one document. Returns the view,
 *  the baseline the agent-file control compares against. */
async function expectStoredPairInUse(): Promise<string> {
  new CopilotEnvState().setProfileDirectPair(null, {
    integrationId: COPILOT_CLI_INTEGRATION_ID,
    host: GENERIC_HOST,
  });
  const json = JSON.parse(await captureStdout(() => listingAction({ json: true }, null))) as {
    hosts: unknown;
    models: unknown[];
  };
  expect({ hosts: json.hosts, models: json.models.length }).toEqual({
    hosts: [
      { apiBase: GENERIC_HOST, role: "generic" },
      { apiBase: "https://api.enterprise.githubcopilot.com", role: "designated" },
    ],
    models: 37,
  });
  const stored = await identityView();
  expect(stored.split("\n")[0]).toBe("37 models via GitHub Copilot Direct:");
  expect(modelRowsOf(stored)).toEqual(storedPairModelRows());
  expect(keyOf(stored)).toEqual([
    ...patRows([EVERY_HARNESS]),
    ...GENERIC_IN_USE,
    ["identity: auto", "host: auto"],
    ...PAT_REJECTIONS,
  ]);
  return stored;
}

/** Negative control: an agent file baking another identity changes nothing; the files are
 *  outputs, and the view never reads them. */
async function expectAgentFileIgnored(claudeHome: string, stored: string): Promise<void> {
  configureClaudeConfig(claudeHome, {
    mode: "direct",
    credential: { kind: "command" },
    direct: directWiring(COPILOT_SANDBOX_INTEGRATION_ID, DEFAULT_COPILOT_API_BASE),
  });
  expect(await identityView()).toBe(stored);
}

/** A pin overlays the stored identity: every harness moves to it, and the note names the overlay. */
async function expectPinOverlaysStored(): Promise<void> {
  await runAuth(authAction({ identity: COPILOT_SANDBOX_INTEGRATION_ID }));
  expect(keyOf(await identityView())).toEqual([
    ...patRows([], [EVERY_HARNESS]),
    ...GENERIC_IN_USE,
    [`identity: pinned to ${COPILOT_SANDBOX_INTEGRATION_ID}`, "host: auto"],
    [
      "Slot: the probed identity is copilot-developer-cli; the pin overlays it at every " +
        "re-render and daemon start.",
    ],
    ...PAT_REJECTIONS,
  ]);
}

/** A model the stub's oracle names and its ping proves servable, in no catalog of any identity. */
const UNLISTED_MODEL = "claude-hidden";

/** A model discovery verifies servable though no catalog lists it reaches the view as one row,
 *  marked `unlisted`, under the identity in use (the pinned sandbox) on host 1 alone. The oracle
 *  (the POST to /responses) names it in its allowlist and its small ping answers 200; the
 *  oversized 1M probe is refused, so its window stays unknown. */
async function expectUnlistedModelReachesTheView(): Promise<void> {
  answerDiscovery = (url, init) => {
    if (url.endsWith("/responses")) {
      const allowlist = `Available models: [${UNLISTED_MODEL} m0 m1]`;
      return new Response(`model not supported. ${allowlist}`, { status: 400 });
    }
    const small = String(init?.body).length < 1000;
    return new Response("{}", { status: small ? 200 : 400 });
  };
  try {
    const rows = modelRowsOf(await identityView());
    expect(rows.filter((row) => row[0] === UNLISTED_MODEL)).toEqual([
      [UNLISTED_MODEL, "..s.", "....", "unlisted"],
    ]);
  } finally {
    answerDiscovery = refuseDiscovery;
  }
}

/** A pin that is not a built-in candidate is still probed and gets a row and a slot letter of
 *  its own, never a bare `-`; and a stored identity no candidate list names (set here directly: a
 *  landing never stores a pin) stays in use once the pin clears, so its row stays. */
async function expectForeignIdentityRows(): Promise<void> {
  const foreignRow = ["p", FOREIGN_ID, EVERY_HARNESS, "rejected (400)", "rejected (400)"];
  const foreignRejections = [
    [`${FOREIGN_ID} on api.githubcopilot.com: ${PAT_REJECTION}`],
    [`${FOREIGN_ID} on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
  ];
  new CopilotEnvConfig().setProfile(null, { identity: FOREIGN_ID });
  expect(keyOf(await identityView())).toEqual([
    ...patRows(),
    foreignRow,
    ...GENERIC_IN_USE,
    [`identity: pinned to ${FOREIGN_ID}`, "host: auto"],
    [
      "Slot: the probed identity is copilot-developer-cli; the pin overlays it at every " +
        "re-render and daemon start.",
    ],
    ...PAT_REJECTIONS,
    ...foreignRejections,
  ]);

  new CopilotEnvConfig().setProfile(null, { identity: "auto" });
  new CopilotEnvState().setProfileDirectPair(null, {
    integrationId: FOREIGN_ID,
    host: GENERIC_HOST,
  });
  expect(keyOf(await identityView())).toEqual([
    ...patRows(),
    foreignRow,
    ...GENERIC_IN_USE,
    ["identity: auto", "host: auto"],
    ...PAT_REJECTIONS,
    ...foreignRejections,
  ]);
}

/** A credential the proxy exchanges itself (device-flow) has no identity story of its own: the
 *  credential write took the pair with it, so the slot reads as never probed again. */
async function expectExchangedCredentialClearsSlot(): Promise<void> {
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "copilot",
    token: "ghu_device",
  });
  const exchanged = await identityView();
  expect(keyOf(exchanged).slice(0, 5)).toEqual(patRows(["(the next landing's pick)"]));
  expect(exchanged).toContain("Nothing stored yet for this profile");
  expect(exchanged).not.toContain("passthrough");
}

/** A running daemon keeps the identity and host it launched with, and the view says so. */
async function expectRunningDaemonNoted(): Promise<void> {
  writeRunState({ pid: process.pid, port: 4141 });
  expect(await identityView()).toContain(
    "Proxy: a daemon is running and keeps the identity and host it launched with; restart it " +
      "to apply a change: `agent stop`, then `agent start`.",
  );
}

// What would drift silently: a harness named on an identity it does not send, the survey asking
// a (host, identity) twice, a host's slot group shown where the hosts agree (or hidden where they
// differ), a verified unlisted model missing from the rows, a probe's status line ahead of the
// JSON document, or the view answering from an agent file instead of the slot.
test("identity view: one key row per identity with the harnesses sending it and a verdict per host, the host in use first, a slot group per host that differs, and never a read of the agent files", async () => {
  const { claudeHome } = isolate();
  const credential = { kind: "stored", provider: "gh-token", token: "github_pat_x" } as const;
  new CopilotEnvState().setCredential(null, credential);
  stubIdentitySurvey();
  // The tables are pinned at their natural width whatever terminal runs the tests.
  await withColumns(200, async () => {
    try {
      await expectFreshView();
      await expectHarnessJsonIsOneDocument();
      await expectPinWithoutPairNamesNoHarness();
      await expectHalfStoredSlotPreviewsNothing();
      await expectHarnessPinNamedOnHalfStoredSlot();
      const stored = await expectStoredPairInUse();
      await expectAgentFileIgnored(claudeHome, stored);
      await expectPinOverlaysStored();
      await expectUnlistedModelReachesTheView();
      await expectForeignIdentityRows();
      await expectExchangedCredentialClearsSlot();
      await expectRunningDaemonNoted();
    } finally {
      setIntegrationProbeFetch(null);
    }
  });
});

const ENTERPRISE_HOST = "https://api.enterprise.githubcopilot.com";

/** A model row of the painted view's fixture, with a vendor so the rows sit under one heading. */
function fixtureModel(id: string): ModelListEntry {
  return { ...catalogEntries(0, [id])[0], id, vendor: "Acme" } as ModelListEntry;
}

// The painted fixture: the stored CLI identity in use on the generic host. Every harness sends
// it, nothing sends the sandbox, and vscode-chat gave no catalog (a 503, then a 2xx that is not
// one). Every verdict kind is here, and these cases:
//   shared              both hosts agree on it
//   hidden              verified servable, in no catalog
//   extra, extra[1m]    verified servable as `extra`; the account host lists it as `extra[1m]`
//   alone               only the sandbox lists it
//   wide                the account host alone lists it
// The sandbox answers on the host in use alone, so across hosts `shared` and `alone` differ only
// by an unanswered catalog: no difference, and no second group.

/** The painted view's sources: every verdict kind, and the model cases listed above. */
const PAINTED_SOURCES: ViewSources = {
  survey: {
    hosts: [
      {
        apiBase: GENERIC_HOST,
        role: "generic",
        verdicts: [
          { name: CODEX_IDENTITY_NAME, verdict: { kind: "rejected", detail: PAT_REJECTION } },
          {
            name: COPILOT_CLI_INTEGRATION_ID,
            verdict: { kind: "accepted", models: [fixtureModel("shared")] },
          },
          {
            name: COPILOT_SANDBOX_INTEGRATION_ID,
            verdict: { kind: "accepted", models: [fixtureModel("alone")] },
          },
          {
            name: VSCODE_CHAT_INTEGRATION_ID,
            verdict: { kind: "inconclusive", detail: "503 upstream unavailable", status: 503 },
          },
        ],
      },
      {
        apiBase: ENTERPRISE_HOST,
        role: "designated",
        verdicts: [
          { name: CODEX_IDENTITY_NAME, verdict: { kind: "rejected", detail: PAT_REJECTION } },
          {
            name: COPILOT_CLI_INTEGRATION_ID,
            verdict: {
              kind: "accepted",
              models: [fixtureModel("shared"), fixtureModel("wide"), fixtureModel("extra[1m]")],
            },
          },
          {
            name: COPILOT_SANDBOX_INTEGRATION_ID,
            verdict: { kind: "inconclusive", detail: "network error: offline", status: null },
          },
          { name: VSCODE_CHAT_INTEGRATION_ID, verdict: { kind: "accepted", models: null } },
        ],
      },
    ],
    designatedUnknown: false,
  },
  hostInUse: GENERIC_HOST,
  sent: {
    claude: COPILOT_CLI_INTEGRATION_ID,
    codex: COPILOT_CLI_INTEGRATION_ID,
    antigravity: COPILOT_CLI_INTEGRATION_ID,
  },
  pinned: new Set(),
  unlisted: {
    identity: COPILOT_CLI_INTEGRATION_ID,
    rows: [fixtureModel("extra"), fixtureModel("hidden")],
  },
};

/** The page of PAINTED_SOURCES, plain, with a daemon running. */
const PAINTED_VIEW: IdentityViewPage = {
  view: buildIdentityView(PAINTED_SOURCES),
  pinned: null,
  configuredHost: null,
  stored: { integrationId: COPILOT_CLI_INTEGRATION_ID, host: GENERIC_HOST },
  slot: { kind: "in-use", identity: COPILOT_CLI_INTEGRATION_ID },
  designatedUnknown: false,
  daemonRunning: true,
  profile: null,
  color: false,
};

/** PAINTED_VIEW with agy pinned to vscode-chat, whose catalog gave no answer there, so no row is known to be unrunnable. */
const AGY_UNANSWERED_VIEW: IdentityViewPage = {
  ...PAINTED_VIEW,
  view: buildIdentityView({
    ...PAINTED_SOURCES,
    sent: { ...PAINTED_SOURCES.sent, antigravity: VSCODE_CHAT_INTEGRATION_ID },
    pinned: new Set(["antigravity"] as const),
  }),
};

/** The note a running daemon adds under the key. */
const DAEMON_NOTE =
  "Proxy: a daemon is running and keeps the identity and host it launched with; restart it " +
  "to apply a change: `agent stop`, then `agent start`.";

/** Opens every SGR sequence; a line painted dim end to end splits on it into exactly three parts. */
const ESC = "\x1b";

/** PAINTED_VIEW in plain text: the rows a harness can run first, the two it cannot last. */
const PAINTED_LINES = [
  "6 models via GitHub Copilot Direct:",
  "     model      name  1     2     details",
  "     ---------  ----  ----  ----  --------",
  "   Acme",
  "     extra            .d.?        unlisted",
  "     extra[1m]        .d.?        unlisted",
  "     hidden           .d.?  ..??  unlisted",
  "     shared           .d.?",
  "     alone            ..s?",
  "     wide             ...?  .d??",
  "",
  "   identity                   used by                     1               2",
  "-  -------------------------  --------------------------  --------------  -----------------------",
  "c  codex                                                  rejected (400)  rejected (400)",
  "d  copilot-developer-cli      Claude, Codex, Antigravity  1 model         3 models",
  "s  copilot-developer-sandbox                              1 model         unclear (network error)",
  "v  vscode-chat                                            unclear (503)   accepted",
  "1  api.githubcopilot.com (in use)",
  "2  api.enterprise.githubcopilot.com (account)",
  "identity: auto    host: auto",
  DAEMON_NOTE,
  `  codex on api.githubcopilot.com: ${PAT_REJECTION}`,
  `  codex on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`,
  "  copilot-developer-sandbox on api.enterprise.githubcopilot.com (account): network error: offline",
  "  vscode-chat on api.githubcopilot.com: 503 upstream unavailable",
];

// What would drift silently: an escape sequence widening a cell so the painted table no longer
// lines up with the plain one, a color landing on the wrong meaning (green on an identity nobody
// sends, no yellow on the slot a host differs on), or `unlisted` marking one spelling of a
// verified model and not the other.
test("identityViewLines: with color on, green is what a harness sends, yellow a rejection or the slot a host differs on, dim the rest, and the painted view strips back to the plain layout", async () => {
  await withColumns(160, () => {
    const colored = identityViewLines({ ...PAINTED_VIEW, color: true });
    expect(identityViewLines(PAINTED_VIEW)).toEqual(PAINTED_LINES);
    // Escapes never move a cell: stripped, the painted view IS the plain one, line for line.
    expect(colored.map(stripVTControlCharacters)).toEqual(PAINTED_LINES);
    const painted = colored.join("\n");
    const green = (text: string): string => `\x1b[32m${text}\x1b[39m`;
    const yellow = (text: string): string => `\x1b[33m${text}\x1b[39m`;
    const dim = (text: string): string => `\x1b[2m${text}\x1b[22m`;
    expect(painted).toContain("\x1b[1midentity\x1b[22m");
    expect(painted).toContain(`\x1b[36m${COPILOT_CLI_INTEGRATION_ID}\x1b[39m`);
    expect(painted).toContain(green("1 model"));
    expect(painted).toContain(yellow("rejected (400)"));
    expect(painted).toContain(dim("unclear (503)"));
    expect(painted).toContain(green("accepted"));
    expect(painted).toContain(`api.githubcopilot.com ${dim("(in use)")}`);
    // `shared`: the CLI identity's letter is green (every harness sends it), the rest dim.
    expect(painted).toContain(`${dim(".")}${green("d")}${dim(".")}${dim("?")}`);
    // `wide` on host 2: only the slot that differs from the host in use is yellow. `hidden` is
    // verified on the host in use alone, so host 2's missing letter is the yellow one.
    expect(painted).toContain(`${dim(".")}${yellow("d")}${dim("?")}${dim("?")}`);
    expect(painted).toContain(`${dim(".")}${yellow(".")}${dim("?")}${dim("?")}`);
    // `alone`: the sandbox lists it and nothing sends the sandbox, so its letter is dim; it and
    // `wide` are rows no harness can run here, dim and after the ones a harness can.
    expect(painted).toContain(`${dim(".")}${dim(".")}${dim("s")}${dim("?")}`);
    // The key's letters carry the same meaning: green on the identity every harness sends, dim
    // on the sandbox nobody sends.
    const keyRow = (letter: string): string | undefined =>
      colored.find((line) => stripVTControlCharacters(line).startsWith(`${letter}  copilot-`));
    expect(keyRow("d")).toContain(green("d"));
    expect(keyRow("s")).toContain(dim("s"));
    expect(painted).toContain(dim("alone"));
    expect(painted).toContain(dim("wide"));
    expect(painted).not.toContain(dim("shared"));
    // Every note and every reason is dim end to end: one open, one close, so the host label
    // inside a reason never nests a dim of its own.
    const dimWhole = (line: string | undefined, indent = ""): boolean =>
      line?.startsWith(`${indent}\x1b[2m`) === true &&
      line.endsWith("\x1b[22m") &&
      line.split(ESC).length === 3;
    expect(dimWhole(colored.find((line) => line.includes("a daemon is running")))).toBe(true);
    const reason = colored.find((line) => line.includes("codex on api.enterprise."));
    expect(reason).toContain("(account)");
    expect(dimWhole(reason, "  ")).toBe(true);
  });
});

// What would drift silently: a model shown as one no harness can run (dim, after its vendor's
// other rows) when a harness's own catalog simply gave no answer.
test("identityViewLines: a row is unrunnable only on known absence, so with agy on an identity whose catalog gave no answer every row keeps its id order and none is dim", async () => {
  await withColumns(160, () => {
    expect(identityViewLines(AGY_UNANSWERED_VIEW).slice(1, 10)).toEqual([
      "     model      name  1     2     details",
      "     ---------  ----  ----  ----  --------",
      "   Acme",
      "     alone            ..s?",
      "     extra            .d.?        unlisted",
      "     extra[1m]        .d.?        unlisted",
      "     hidden           .d.?  ..??  unlisted",
      "     shared           .d.?",
      "     wide             ...?  .d??",
    ]);
    const painted = identityViewLines({ ...AGY_UNANSWERED_VIEW, color: true }).join("\n");
    expect(painted).not.toContain("\x1b[2malone\x1b[22m");
    expect(painted).not.toContain("\x1b[2mwide\x1b[22m");
  });
});

// What would drift silently: rows dimmed as ones no harness can run, or an identity dimmed as one
// nobody sends, while two harnesses' identities are still unknown (a half-stored slot, one pin).
test("identityViewLines: with a harness's identity still unknown no row is unrunnable and no unsent identity is dim", async () => {
  const view = buildIdentityView({
    ...PAINTED_SOURCES,
    sent: { antigravity: COPILOT_SANDBOX_INTEGRATION_ID },
    pinned: new Set(["antigravity"] as const),
  });
  await withColumns(160, () => {
    const painted = identityViewLines({ ...PAINTED_VIEW, view, color: true }).join("\n");
    // `shared` is the CLI identity's alone: agy's pin does not list it, and Claude and Codex may.
    expect(painted).not.toContain("\x1b[2mshared\x1b[22m");
    expect(painted).toContain("\x1b[32ms\x1b[39m");
    expect(painted).not.toContain("\x1b[2md\x1b[22m");
  });
});

// What would drift silently: the slot groups renumbered over the ones shown, so a reader follows
// the second group to host 2's row in the key when it is host 3's.
test("identityViewLines: a slot group is headed by its host's digit in the key, so with host 2 agreeing on every row and host 3 differing the groups are headed 1 and 3", async () => {
  const cliCatalog = (ids: string[]) => [
    {
      name: COPILOT_CLI_INTEGRATION_ID,
      verdict: { kind: "accepted", models: ids.map(fixtureModel) } as const,
    },
  ];
  const view = buildIdentityView({
    ...PAINTED_SOURCES,
    unlisted: null,
    hostInUse: CONFIGURED_HOST,
    survey: {
      designatedUnknown: false,
      hosts: [
        { apiBase: GENERIC_HOST, role: "generic", verdicts: cliCatalog(["shared"]) },
        { apiBase: ENTERPRISE_HOST, role: "designated", verdicts: cliCatalog(["shared", "wide"]) },
        { apiBase: CONFIGURED_HOST, role: "configured", verdicts: cliCatalog(["shared"]) },
      ],
    },
  });
  await withColumns(160, () => {
    const page = { ...PAINTED_VIEW, view, configuredHost: CONFIGURED_HOST };
    const lines = identityViewLines(page).join("\n");
    expect(modelRowsOf(lines)).toEqual([
      ["model", "name", "1", "3", "details"],
      ["Acme"],
      ["shared", "d"],
      ["wide", ".", "d"],
    ]);
    expect(hostRowsOf(lines)).toEqual([
      "1  copilot.example (host, in use)",
      "2  api.githubcopilot.com",
      "3  api.enterprise.githubcopilot.com (account)",
    ]);
  });
});

// What would drift silently: two identities outside the known four sharing one slot letter, so a
// model only the second lists reads as the first's row in the key.
test("identityViewLines: two custom identities take a slot letter each, the same in the model rows and in the key", async () => {
  const catalog = (name: string, id: string) => ({
    name,
    verdict: { kind: "accepted" as const, models: [fixtureModel(id)] },
  });
  const view = buildIdentityView({
    ...PAINTED_SOURCES,
    unlisted: null,
    sent: { claude: "work-bot", codex: "work-bot", antigravity: "example-user" },
    survey: {
      designatedUnknown: false,
      hosts: [
        {
          apiBase: GENERIC_HOST,
          role: "generic",
          verdicts: [catalog("work-bot", "first"), catalog("example-user", "second")],
        },
      ],
    },
  });
  await withColumns(160, () => {
    const lines = identityViewLines({ ...PAINTED_VIEW, view }).join("\n");
    expect(modelRowsOf(lines)).toEqual([["Acme"], ["first", "p."], ["second", ".q"]]);
    expect(keyOf(lines).slice(1, 3)).toEqual([
      ["p", "work-bot", "Claude, Codex", "1 model"],
      ["q", "example-user", "Antigravity", "1 model"],
    ]);
  });
});

// What would drift silently: a model's per-host identity groups falling out of step with `hosts`
// (a script reads group N as host N), or a verdict carrying every catalog row instead of its size.
test("identityViewJson: each model's identities are grouped per host in the hosts' order, and each identity carries its harnesses and a verdict per host with the catalog's size", () => {
  const cli = COPILOT_CLI_INTEGRATION_ID;
  const sandbox = COPILOT_SANDBOX_INTEGRATION_ID;
  const rejected = { kind: "rejected", detail: PAT_REJECTION };
  expect(identityViewJson(PAINTED_VIEW)).toEqual({
    source: "direct",
    identity: "auto",
    host: "auto",
    hosts: [
      { apiBase: GENERIC_HOST, role: "generic" },
      { apiBase: ENTERPRISE_HOST, role: "designated" },
    ],
    designatedUnknown: false,
    identities: [
      { identity: CODEX_IDENTITY_NAME, harnesses: [], hosts: [rejected, rejected] },
      {
        identity: cli,
        harnesses: [
          { id: "claude", pinned: false },
          { id: "codex", pinned: false },
          { id: "antigravity", pinned: false },
        ],
        hosts: [
          { kind: "accepted", models: 1 },
          { kind: "accepted", models: 3 },
        ],
      },
      {
        identity: sandbox,
        harnesses: [],
        hosts: [
          { kind: "accepted", models: 1 },
          { kind: "inconclusive", detail: "network error: offline", status: null },
        ],
      },
      {
        identity: VSCODE_CHAT_INTEGRATION_ID,
        harnesses: [],
        hosts: [
          { kind: "inconclusive", detail: "503 upstream unavailable", status: 503 },
          { kind: "accepted", models: null },
        ],
      },
    ],
    models: [
      { ...fixtureModel("alone"), identities: [[sandbox], []] },
      { ...fixtureModel("extra"), unlisted: true, identities: [[cli], [cli]] },
      { ...fixtureModel("extra[1m]"), unlisted: true, identities: [[cli], [cli]] },
      { ...fixtureModel("hidden"), unlisted: true, identities: [[cli], []] },
      { ...fixtureModel("shared"), identities: [[cli], [cli]] },
      { ...fixtureModel("wide"), identities: [[], [cli]] },
    ],
  });
});

/** The view's host rows: the line of each digit under the key. */
function hostRowsOf(view: string): string[] {
  return view.split("\n").filter((line) => /^\d {2}\S/.test(line));
}

// What would drift silently: the host in use losing its first place (the model rows' first slot
// group is read as it), a host surveyed twice under two roles, or a missing account column read
// as "the same host".
test("identity view: the hosts are the generic host, the account's when it differs, and the host in use (the literal, else the stored host), which leads them", async () => {
  isolate();
  const credential = { kind: "stored", provider: "gh-token", token: "github_pat_x" } as const;
  new CopilotEnvState().setCredential(null, credential);
  await withColumns(200, async () => {
    try {
      // The account is served on the generic host: one host, in use.
      stubIdentitySurvey("https://api.githubcopilot.com");
      expect(hostRowsOf(await identityView())).toEqual(["1  api.githubcopilot.com (in use)"]);

      // A literal adds its host and leads: the stored codex identity is in use there, where
      // every identity is accepted.
      new CopilotEnvState().setProfileDirectPair(null, { integrationId: null, host: GENERIC_HOST });
      new CopilotEnvConfig().setProfile(null, { host: CONFIGURED_HOST });
      stubIdentitySurvey();
      const three = await identityView();
      expect(hostRowsOf(three)).toEqual([
        "1  copilot.example (host, in use)",
        "2  api.githubcopilot.com",
        "3  api.enterprise.githubcopilot.com (account)",
      ]);
      expect(keyOf(three).slice(0, 2)).toEqual([
        ["identity", "used by", "1", "2", "3"],
        ["c", "codex", EVERY_HARNESS, "9 models", "rejected (400)", "rejected (400)"],
      ]);
      expect(three).toContain(`identity: auto    host: ${CONFIGURED_HOST}`);

      // Under `auto` the stored host is the host in use: a host of its own when the account
      // lookup fails (no account host to merge into), tagged as stored.
      new CopilotEnvConfig().delProfile(null, "host");
      new CopilotEnvState().setProfileDirectPair(null, {
        integrationId: COPILOT_CLI_INTEGRATION_ID,
        host: ENTERPRISE_HOST,
      });
      setIntegrationProbeFetch((input, init) => {
        if (requestUrl(input).includes("/copilot_internal/user")) {
          return Promise.resolve(new Response("upstream", { status: 503 }));
        }
        return stubbedSurveyFetch(input, init);
      });
      const storedHost = await identityView();
      expect(hostRowsOf(storedHost)).toEqual([
        "1  api.enterprise.githubcopilot.com (stored, in use)",
        "2  api.githubcopilot.com",
      ]);
      // `--json` follows the same order: m5 is the CLI identity's on the stored host alone, so
      // its first group, the host in use, names it and its second is empty.
      const json = JSON.parse(await captureStdout(() => listingAction({ json: true }, null))) as {
        hosts: { apiBase: string }[];
        designatedUnknown: boolean;
        models: { id: string; identities: string[][] }[];
      };
      expect(json.hosts.map((host) => host.apiBase)).toEqual([ENTERPRISE_HOST, GENERIC_HOST]);
      // The failed account lookup reaches a script too, as the note under the key reaches a reader.
      expect(json.designatedUnknown).toBe(true);
      expect(json.models.find((model) => model.id === "m5")?.identities).toEqual([
        [COPILOT_CLI_INTEGRATION_ID],
        [],
      ]);
      expect(keyOf(storedHost)[2]).toEqual([
        "d",
        "copilot-developer-cli",
        EVERY_HARNESS,
        "37 models",
        "5 models",
      ]);
      expect(storedHost).toContain(
        "Host: the account's designated host could not be looked up (transient); only the hosts " +
          "above were surveyed.",
      );

      // A literal equal to the account's host is one host, in its account role.
      stubIdentitySurvey();
      new CopilotEnvConfig().setProfile(null, { host: ENTERPRISE_HOST });
      expect(hostRowsOf(await identityView())).toEqual([
        "1  api.enterprise.githubcopilot.com (account, in use)",
        "2  api.githubcopilot.com",
      ]);
      // `--json` names the same hosts in the same roles, and groups each model's identities in
      // that order.
      const merged = JSON.parse(await captureStdout(() => listingAction({ json: true }, null))) as {
        hosts: unknown[];
        designatedUnknown: boolean;
        models: { id: string; identities: string[][] }[];
      };
      expect(merged.designatedUnknown).toBe(false);
      expect(merged.hosts).toEqual([
        { apiBase: ENTERPRISE_HOST, role: "designated" },
        { apiBase: GENERIC_HOST, role: "generic" },
      ]);
      expect(merged.models.find((model) => model.id === "m5")?.identities).toEqual([
        [COPILOT_CLI_INTEGRATION_ID],
        [],
      ]);
    } finally {
      setIntegrationProbeFetch(null);
    }
  });
});

// What would drift silently: the key overflowing a default terminal, `used by` wrapping under
// the identity column instead of inside its own, or a stacked key losing the slot letter that
// ties an identity to the model rows.
test("identity view: at 80 columns the key stays a table with `used by` wrapping inside its own column, and at 60 it stacks with each identity's slot letter leading its block", async () => {
  isolate();
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "gh-token",
    token: "github_pat_x",
  });
  stubIdentitySurvey();
  try {
    await withColumns(80, async () => {
      const lines = (await identityView()).split("\n");
      expect(lines.filter((line) => line.length > 80)).toEqual([]);
      const header = lines.find((line) => /^\s+identity\s+used by/.test(line));
      const usedByAt = header?.indexOf("used by") ?? -1;
      expect(usedByAt).toBeGreaterThan(0);
      // The pick's label breaks inside `used by`; the continuation starts where the column
      // does, with every cell before it blank.
      const continuation = lines.find((line) => /^\s+landing's pick\)$/.test(line));
      expect(continuation?.search(/\S/)).toBe(usedByAt);
    });
    await withColumns(60, async () => {
      const lines = (await identityView()).split("\n");
      expect(lines.filter((line) => line.length > 60)).toEqual([]);
      const block = lines.indexOf("d");
      expect(lines.slice(block, block + 5)).toEqual([
        "d",
        "  identity: copilot-developer-cli",
        "  used by: (the next landing's pick)",
        "  1: 5 models",
        "  2: 37 models",
      ]);
    });
  } finally {
    setIntegrationProbeFetch(null);
  }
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

// What would drift silently: a read flag typed after a bare `--set` pinned as the identity (since
// Commander hands a required argument the next word, and with no credential nothing refuses it),
// or `--del` beside a read flag dropping the pin where it should be refused.
test("identity keeps the pin's flags and the read's apart: a flag is refused as `--set`'s value and pins nothing, and `--del --json` is refused and drops nothing", () => {
  isolate();
  for (const value of ["--json", "--proxy", " --json"]) {
    const refused = runCli(["identity", "--set", value], { env: { ...process.env } });
    expect(refused.exitCode, value).toBe(1);
    expect(refused.stderr, value).toContain("expected a header-safe identity token");
  }
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();

  new CopilotEnvConfig().setProfile(null, { identity: COPILOT_CLI_INTEGRATION_ID });
  const mixed = runCli(["identity", "--del", "--json"], { env: { ...process.env } });
  expect(mixed.exitCode).toBe(1);
  expect(mixed.stderr).toContain("option '--del' cannot be used with option '--json'");
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_CLI_INTEGRATION_ID);
});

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
 *  (the CLI identity on the generic host, which the survey stub accepts), the picker by key (so
 *  the wiring fetches no catalog for agy), and the agent files rendered. */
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

/** The key under a harness pin: Claude and Codex stay on the profile's identity, and agy sits on
 *  its own, marked as pinned. */
async function expectHarnessesInTheKey(): Promise<void> {
  expect(keyOf(await identityView())).toEqual([
    ...patRows(["Claude, Codex"], ["Antigravity (pinned)"]),
    ...GENERIC_IN_USE,
    ["identity: auto", "host: auto"],
    ...PAT_REJECTIONS,
  ]);
}

/** `agent models --antigravity` lists the models under agy's own header set: its
 *  User-Agent's catalog under its pinned identity (the model the stub serves agy's family
 *  alone), and none of the rows the CLI identity alone lists. The profile's view reads the
 *  catalogs under the profile's header set, so agy's own model is not in it. */
async function expectModelsUnderTheHarnessIdentity(): Promise<void> {
  const listing = await captureStdout(() => listingAction({ antigravity: true }, null));
  expect(listing.trimEnd().split("\n")).toEqual([
    `3 models for Antigravity as ${COPILOT_SANDBOX_INTEGRATION_ID}, via GitHub Copilot Direct:`,
    "   Other",
    `     ${AGY_ONLY_MODEL}`,
    "     m0",
    "     m1",
  ]);
  expect(await identityView()).not.toContain(AGY_ONLY_MODEL);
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
    "the key and `agent models --antigravity` show agy under its own header set, `set identity " +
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
        await expectHarnessesInTheKey();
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
