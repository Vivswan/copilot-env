import { afterEach, mock, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { stringify } from "smol-toml";
import stringWidth from "string-width";
import {
  authAction,
  identityAction,
  listingAction,
  runAuth,
} from "../../../src/commands/auth/auth.ts";
import {
  type IdentityViewPage,
  identityViewJson,
  identityViewLines,
} from "../../../src/commands/auth/identity_view.ts";
import { runPrintProxyToken } from "../../../src/commands/run/proxy_token.ts";
import { resyncProfile } from "../../../src/commands/wire/sync.ts";
import { setGithubLoginFetch } from "../../../src/copilot/auth/github_login.ts";
import {
  CODEX_EXEC_USER_AGENT,
  COPILOT_CLI_INTEGRATION_ID,
  COPILOT_SANDBOX_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  setIntegrationProbeFetch,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../../src/copilot/integration_identity.ts";
import { forgetDiscoveryAnswers } from "../../../src/copilot/models/discovery.ts";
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
import { HARNESS_IDS } from "../../../src/harness/harness.ts";
import {
  identityView as buildIdentityView,
  type ViewSources,
} from "../../../src/harness/identity_view.ts";
import { enabledHarnesses, harnessFor } from "../../../src/harness/registry.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import {
  ANTIGRAVITY_USER_AGENT,
  codexUserAgent,
  GROK_USER_AGENT,
  userAgentFamily,
} from "../../../src/harness/wiring/direct_user_agent.ts";
import { evaluateAll } from "../../../src/health/checks.ts";
import { gatherFacts } from "../../../src/health/probe.ts";
import type { CheckResult } from "../../../src/health/types.ts";
import { withDryRun } from "../../../src/lib/fs/dry_run.ts";
import { readTextResult } from "../../../src/lib/fs/facade.ts";
import type { Fetch } from "../../../src/lib/net/fetch.ts";
import * as terminalPrompt from "../../../src/lib/terminal/prompt.ts";
import { CODEX_IDENTITY_NAME } from "../../../src/store/config_registry.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { CopilotApiPaths } from "../../../src/store/paths.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { stubGithubLogins, writeAntigravityEnv } from "../../helpers/agent_files.ts";
import { withColumns } from "../../helpers/columns.ts";
import { envSnapshot, isolateAgentHomes, resetExitCode } from "../../helpers/env.ts";
import { offlineProbeDeps } from "../../helpers/fakes/probe_deps.ts";
import {
  catalogEntries,
  catalogResponse,
  fetchStub,
  requestUrl,
} from "../../helpers/fetch_input.ts";
import { captureChannels } from "../../helpers/output.ts";
import { runCli } from "../../helpers/run.ts";
import { expect, test } from "../../helpers/testing.ts";
import { captureStderr, captureStdout, OCTOCAT_LOGINS, WORK, words } from "./auth_fixtures.ts";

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

/** OpenCode's own User-Agent family (`opencode/latest/<version>/cli`), as userAgentFamily reads it; a stub routes OpenCode's requests on it. */
const OPENCODE_USER_AGENT = "opencode/latest";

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

/** Installs `survey` as the probe fetch and, behind the global fetch, as the answer to the
 *  unlisted check's catalog reads once an identity is in use (its POSTs go to `answerDiscovery`),
 *  read at call time so a test that wraps the survey stub is followed. */
function installSurveyFetch(survey: Fetch): void {
  stubbedSurveyFetch = survey;
  setIntegrationProbeFetch(survey);
  const stub = fetchStub((url, init) =>
    init?.method === "POST" ? answerDiscovery(url, init) : stubbedSurveyFetch(url, init),
  );
  spyOn(globalThis, "fetch").mockImplementation(stub.fetch);
}

/** The probe answers for a PAT: the CLI identity is accepted on both hosts (a 5-model generic
 *  catalog, 37 on the account host), the sandbox on the generic host only (2 models), and the
 *  codex identity (no id header), vscode-chat, and any other id are rejected. CONFIGURED_HOST
 *  accepts every identity (9 models); `designated` is the account host the user lookup names. */
function stubIdentitySurvey(designated = "https://api.enterprise.githubcopilot.com"): void {
  installSurveyFetch((input, init) => {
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
  });
}

/** Runs `run` with each stubbed row a picker chat model on every route, with `limits` when given: Codex's and Antigravity's parsers admit no bare `{id}` row. */
async function withCallableRows<T>(run: () => Promise<T>, limits?: object): Promise<T> {
  const plain = stubbedSurveyFetch;
  stubbedSurveyFetch = async (input, init) => {
    const res = await plain(input, init);
    const body = res.ok ? ((await res.clone().json()) as { data?: object[] }) : {};
    if (body.data === undefined) return res;
    const callable = {
      model_picker_enabled: true,
      capabilities: { type: "chat", limits },
      supported_endpoints: ["/responses", "/chat/completions", "/v1/messages"],
    };
    return Response.json({ data: body.data.map((row) => ({ ...row, ...callable })) });
  };
  try {
    return await run();
  } finally {
    stubbedSurveyFetch = plain;
  }
}

const PAT_REJECTION = "400 Personal Access Tokens are not supported for this endpoint";

const GENERIC_HOST = "https://api.githubcopilot.com";

/** The cells of each line of `lines`: a line split where two or more spaces separate its
 *  columns, a rule line dropped, a no-break space read as a space, so an expectation states the
 *  words and never the widths. */
function cells(lines: string[]): string[][] {
  return lines
    .filter((line) => line.trim() !== "" && !/^[\s-]+$/.test(line))
    .map((line) =>
      line
        .trim()
        .split(/ {2,}/)
        .map((cell) => cell.replaceAll("\u00a0", " ")),
    );
}

/** The key: every line from the view's first to its first blank one (the header, a row per
 *  identity, the notes, the reasons). */
function keyOf(view: string): string[][] {
  const lines = view.trimEnd().split("\n");
  const end = lines.indexOf("");
  return cells(end === -1 ? lines : lines.slice(0, end));
}

/** The model table's lines: between the key's blank line and the hint's. A view with no model rows has none. */
function modelLinesOf(lines: string[]): string[] {
  const start = lines.indexOf("");
  const end = lines.lastIndexOf("");
  return start === -1 || end === start ? [] : lines.slice(start + 1, end);
}

/** The model rows under the key: the cells of the model table's lines. */
function modelRowsOf(view: string): string[][] {
  return cells(modelLinesOf(view.trimEnd().split("\n")));
}

/** The key's harness columns, in registry order. */
const HARNESS_LABELS = ["Claude", "Codex", "Antigravity", "Grok", "OpenCode"];

/** The key's host headers with the generic host in use and the account's host second. */
const PAT_HOST_HEADERS = [
  "api.githubcopilot.com (1, in use)",
  "api.enterprise.githubcopilot.com (2, account)",
];

/** An identity row's harness cells when no harness sends it. */
const NOBODY = ["-", "-", "-", "-", "-"];

/** An identity row's harness cells when a probe put every harness on it: the slot's, and Grok's and OpenCode's own under their User-Agents. */
const EVERY_AUTO = ["auto", "auto", "auto", "auto", "auto"];

/** An identity row's harness cells when the slot's probe put every harness reading the slot on it and the own-User-Agent probes (agy's, Grok's, OpenCode's) put them elsewhere. */
const SLOT_AUTO = ["auto", "auto", "-", "-", "-"];

/** An identity row's harness cells when the own-User-Agent probes alone (agy's, Grok's, OpenCode's) put them there. */
const OWN_AUTO = ["-", "-", "auto", "auto", "auto"];

/** An identity row's harness cells when the profile's pin put every harness reading the slot on it; agy, Grok, and OpenCode never follow the profile's pin. */
const SLOT_PINNED = ["pinned", "pinned", "-", "-", "-"];

/** An identity row's harness cells when it is the next landing's pick for every harness reading the slot; agy, Grok, and OpenCode probe under their own User-Agents at that landing, so no pick is previewed for them. */
const SLOT_NEXT = ["next", "next", "-", "-", "-"];

/** The key's host headers, in column order: the header's cells after `identity` and the harnesses. */
function hostHeadersOf(view: string): string[] {
  return (keyOf(view)[0] ?? []).slice(1 + HARNESS_LABELS.length);
}

/** The view's last line on the default profile, under a blank one: the pin's command. */
const SWITCH_HINT = "To switch: agent identity --set <id>";

/** The key's header and identity rows for the PAT stub on the generic host in use: the CLI
 *  identity's harness cells are `cli` and the sandbox's `sandbox`. */
function patRows(cli: string[] = NOBODY, sandbox: string[] = NOBODY): string[][] {
  return [
    ["identity", ...HARNESS_LABELS, ...PAT_HOST_HEADERS],
    ["c", "codex", ...NOBODY, "rejected (400)", "rejected (400)"],
    ["d", "copilot-developer-cli", ...cli, "5 models", "37 models"],
    ["s", "copilot-developer-sandbox", ...sandbox, "2 models", "rejected (400)"],
    ["v", "vscode-chat", ...NOBODY, "rejected (400)", "rejected (400)"],
  ];
}

/** Every rejection the PAT stub answers, as the lines under the key name them. */
const PAT_REJECTIONS = [
  [`codex on api.githubcopilot.com: ${PAT_REJECTION}`],
  [`codex on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
  [`copilot-developer-sandbox on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
  [`vscode-chat on api.githubcopilot.com: ${PAT_REJECTION}`],
  [`vscode-chat on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
];

/** The default profile's view, through the action both registrations run. Every view ends with
 *  a blank line and the pin's command, model rows or not. */
async function identityView(): Promise<string> {
  const view = await captureStdout(() => listingAction({}, null));
  expect(view.trimEnd().split("\n").slice(-2)).toEqual(["", SWITCH_HINT]);
  return view;
}

/** `identity --set <value>` on the default profile, through the action both registrations run. */
async function setIdentityFlag(value: string): Promise<void> {
  await identityAction({ set: value }, null);
}

/** `--json` prints one JSON document. On an empty slot a harness's list probes for its identity
 *  and narrates the one it lands on (the stub rejects the codex identity), and that line must go
 *  to stderr, never ahead of the document. */
async function expectHarnessJsonIsOneDocument(): Promise<void> {
  // Codex's catalog parse keeps an entry only with both token limits.
  const out = await withCallableRows(
    () => captureStdout(() => listingAction({ codex: true, json: true }, null)),
    { max_context_window_tokens: 1000, max_prompt_tokens: 900 },
  );
  const listing = JSON.parse(out) as { models: { id: string }[] };
  expect({ ...listing, models: listing.models.map((model) => model.id) }).toEqual({
    source: "direct",
    harness: "codex",
    identity: COPILOT_CLI_INTEGRATION_ID,
    aliases: {},
    models: ["m0", "m1", "m2", "m3", "m4"],
  });
}

/** The first view of a never-probed slot: every (host, identity) asked ONCE under one header
 *  set, plain text, the four candidate rows and no more, the next landing's pick marked `next`
 *  under every harness reading the slot (Grok's and OpenCode's own probes run at the landing, so
 *  nothing is previewed for them), and every rejection listed under the key's rows. */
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
  // A slot never probed has nothing in use, so no harness sends anything; the next landing's
  // pick is the first candidate the host in use accepts (the codex identity is rejected there).
  expect(keyOf(fresh)).toEqual([...patRows(SLOT_NEXT), ...PAT_REJECTIONS]);
  expect(new CopilotEnvState().readProfileDirectPair(null)).toEqual({});
}

/** A pin without a stored pair shows on its row: every harness reading the slot follows the
 *  profile, so each is `pinned` there (agy, Grok, and OpenCode, which never do, stay unmarked),
 *  no pick is previewed (no `next`), and the note names the missing host. */
async function expectPinWithoutPairShowsThePin(): Promise<void> {
  new CopilotEnvConfig().setProfile(null, { identity: COPILOT_CLI_INTEGRATION_ID });
  expect(keyOf(await identityView())).toEqual([
    ...patRows(SLOT_PINNED),
    ["Host not stored for this profile."],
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
    [
      "identity",
      ...HARNESS_LABELS,
      "api.enterprise.githubcopilot.com (1, account, in use)",
      "api.githubcopilot.com (2)",
    ],
    ["c", "codex", ...NOBODY, "rejected (400)", "rejected (400)"],
    ["d", "copilot-developer-cli", ...NOBODY, "37 models", "5 models"],
    ["s", "copilot-developer-sandbox", ...NOBODY, "rejected (400)", "2 models"],
    ["v", "vscode-chat", ...NOBODY, "rejected (400)", "rejected (400)"],
    ["Identity not stored for this profile."],
    [`codex on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
    [`codex on api.githubcopilot.com: ${PAT_REJECTION}`],
    [`copilot-developer-sandbox on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
    [`vscode-chat on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
    [`vscode-chat on api.githubcopilot.com: ${PAT_REJECTION}`],
  ]);
}

/** A harness pinned apart keeps its `pinned` cell on a slot holding half a pair: its files bake
 *  the pin whatever the profile lands on, and the harnesses following the profile stay unmarked. */
async function expectHarnessPinNamedOnHalfStoredSlot(): Promise<void> {
  new CopilotEnvState().setHarnessIdentity(null, "antigravity", COPILOT_SANDBOX_INTEGRATION_ID);
  expect(keyOf(await identityView()).slice(2, 4)).toEqual([
    ["d", "copilot-developer-cli", ...NOBODY, "37 models", "5 models"],
    ["s", "copilot-developer-sandbox", "-", "-", "pinned", "-", "-", "rejected (400)", "2 models"],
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

/** The stored pair is THE identity in use: every harness sends it (Grok and OpenCode by their
 *  own probes, which the stub accepts under their User-Agents too), so its row marks all five
 *  `auto`, and the pick preview is gone. `--json` prints the same view as one document. Returns
 *  the view, the baseline the agent-file control compares against. */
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
  expect(modelRowsOf(stored)).toEqual(storedPairModelRows());
  expect(keyOf(stored)).toEqual([...patRows(EVERY_AUTO), ...PAT_REJECTIONS]);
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

/** A pin overlays the stored identity: every harness reading the slot moves to it as `pinned`,
 *  and agy, Grok, and OpenCode stay on the id their own probes accept. */
async function expectPinOverlaysStored(): Promise<void> {
  await setIdentityFlag(COPILOT_SANDBOX_INTEGRATION_ID);
  expect(keyOf(await identityView())).toEqual([
    ...patRows(OWN_AUTO, SLOT_PINNED),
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

/** What would drift silently: the unlisted check asking Copilot again for a catalog the survey
 *  of the same run read, or Grok's or OpenCode's own probe read as such a repeat. Counted where
 *  both fetch seams land, with the survey's and discovery's in-process memos cleared, while
 *  `run`'s view verifies an unlisted model. */
async function expectEachCatalogAskedOnce(run: () => Promise<void>): Promise<void> {
  const answer = stubbedSurveyFetch;
  const asked = mock(answer);
  stubbedSurveyFetch = asked;
  forgetDiscoveryAnswers();
  setIntegrationProbeFetch(asked);
  try {
    await run();
  } finally {
    stubbedSurveyFetch = answer;
    setIntegrationProbeFetch(answer);
  }
  const requests = asked.mock.calls
    .filter(([url]) => url.endsWith("/models"))
    .map(([url, init]) => {
      const headers = new Headers(init?.headers);
      const family = userAgentFamily(headers.get("User-Agent") ?? "-");
      return `${url} ${headers.get(INTEGRATION_ID_HEADER) ?? "-"} ${family}`;
    });
  const identities = [
    "-",
    COPILOT_CLI_INTEGRATION_ID,
    COPILOT_SANDBOX_INTEGRATION_ID,
    VSCODE_CHAT_INTEGRATION_ID,
  ];
  const catalogs = [GENERIC_HOST, ENTERPRISE_HOST].flatMap((host) =>
    identities.map((identity) => `${host}/models ${identity} ${CODEX_EXEC_USER_AGENT}`),
  );
  // agy's, Grok's, and OpenCode's own probes are one more read each, under their User-Agents on
  // the host in use: Copilot keys the catalog on the pair, so the survey's read of the same id
  // stands in for nothing.
  const ownProbes = [ANTIGRAVITY_USER_AGENT, GROK_USER_AGENT, OPENCODE_USER_AGENT].map(
    (family) => `${GENERIC_HOST}/models ${COPILOT_CLI_INTEGRATION_ID} ${family}`,
  );
  expect(requests.sort()).toEqual([...catalogs, ...ownProbes].sort());
}

/** A pin that is not a built-in candidate is still probed and gets a row and a slot letter of
 *  its own, never a bare `-`; and a stored identity no candidate list names (set here directly: a
 *  landing never stores a pin) stays in use once the pin clears, so its row stays. Grok and
 *  OpenCode, whose own probes accept the CLI id under their User-Agents, sit on that row either
 *  way. */
async function expectForeignIdentityRows(): Promise<void> {
  const foreignRow = (harnessCells: string[]): string[] => [
    "p",
    FOREIGN_ID,
    ...harnessCells,
    "rejected (400)",
    "rejected (400)",
  ];
  const foreignRejections = [
    [`${FOREIGN_ID} on api.githubcopilot.com: ${PAT_REJECTION}`],
    [`${FOREIGN_ID} on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`],
  ];
  new CopilotEnvConfig().setProfile(null, { identity: FOREIGN_ID });
  expect(keyOf(await identityView())).toEqual([
    ...patRows(OWN_AUTO),
    foreignRow(SLOT_PINNED),
    ...PAT_REJECTIONS,
    ...foreignRejections,
  ]);

  new CopilotEnvConfig().setProfile(null, { identity: "auto" });
  new CopilotEnvState().setProfileDirectPair(null, {
    integrationId: FOREIGN_ID,
    host: GENERIC_HOST,
  });
  expect(keyOf(await identityView())).toEqual([
    ...patRows(OWN_AUTO),
    foreignRow(SLOT_AUTO),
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
  expect(keyOf(exchanged).slice(0, 5)).toEqual(patRows(SLOT_NEXT));
  expect(exchanged).not.toContain("passthrough");
}

// What would drift silently: a harness marked on an identity it does not send, the survey asking
// a (host, identity) twice, a host's slot group shown where the hosts agree (or hidden where they
// differ), a verified unlisted model missing from the rows, a probe's status line ahead of the
// JSON document, or the view answering from an agent file instead of the slot.
test("identity view: one key row per identity with a cell per harness and a verdict per host, the host in use first, a slot group per host that differs, and never a read of the agent files", async () => {
  const { claudeHome } = isolate();
  const credential = { kind: "stored", provider: "gh-token", token: "github_pat_x" } as const;
  new CopilotEnvState().setCredential(null, credential);
  new CopilotEnvState().recordDefaultMode("direct");
  stubIdentitySurvey();
  // The tables are pinned at their natural width whatever terminal runs the tests.
  await withColumns(200, async () => {
    try {
      await expectFreshView();
      await expectHarnessJsonIsOneDocument();
      await expectPinWithoutPairShowsThePin();
      await expectHalfStoredSlotPreviewsNothing();
      await expectHarnessPinNamedOnHalfStoredSlot();
      const stored = await expectStoredPairInUse();
      await expectAgentFileIgnored(claudeHome, stored);
      await expectPinOverlaysStored();
      await expectEachCatalogAskedOnce(expectUnlistedModelReachesTheView);
      await expectForeignIdentityRows();
      await expectExchangedCredentialClearsSlot();
    } finally {
      setIntegrationProbeFetch(null);
    }
  });
});

/** The one line every report says when no id is accepted under grok's User-Agent. */
const NO_GROK_IDENTITY =
  "no Copilot identity accepts grok's User-Agent on this credential; the proxy route carries grok through the daemon's identity";

/** The same line for OpenCode, whose own probe the stub answers as it answers grok's. */
const NO_OPENCODE_IDENTITY =
  "no Copilot identity accepts opencode's User-Agent on this credential; the proxy route carries opencode through the daemon's identity";

/** The same line for agy, whose own probe this seat refuses on every header-formed id. */
const NO_AGY_IDENTITY =
  "no Copilot identity accepts antigravity's User-Agent on this credential; the proxy route carries antigravity through the daemon's identity";

/** Copilot's answer to one own-User-Agent probe, by the id it carries. */
type OwnAnswer = (id: string | null) => Response;

/** The probe answers for a seat accepting the codex identity (no id header) under the codex
 *  User-Agent and rejecting every header-formed id there, the account served on the generic host;
 *  a request under grok's own User-Agent answers as `grok` says and one under OpenCode's as
 *  `opencode` says, so a case states what Copilot accepts under each apart from the slot. agy's
 *  own probe meets the slot's answers: every header-formed id refused, so on Direct agy sends none. */
function stubCodexSlotSurvey(grok: OwnAnswer, opencode: OwnAnswer): void {
  installSurveyFetch((input, init) => {
    const url = requestUrl(input);
    if (url.includes("/copilot_internal/user")) {
      return Promise.resolve(Response.json({ endpoints: { api: GENERIC_HOST } }));
    }
    const headers = new Headers(init?.headers);
    const id = headers.get(INTEGRATION_ID_HEADER);
    const agent = headers.get("User-Agent") ?? "";
    if (agent.startsWith(GROK_USER_AGENT)) return Promise.resolve(grok(id));
    if (agent.startsWith(`${OPENCODE_USER_AGENT}/`)) return Promise.resolve(opencode(id));
    if (id === null) return Promise.resolve(catalogResponse(3));
    return Promise.resolve(
      new Response("Personal Access Tokens are not supported for this endpoint", { status: 400 }),
    );
  });
}

/** One own-User-Agent harness's cells on the codex row and the CLI row of codexSlotKey. */
interface OwnCells {
  codex: string;
  cli: string;
}

/** agy's cells on a Direct profile of stubCodexSlotSurvey: none accepted under its User-Agent, so no row. */
const AGY_NONE: OwnCells = { codex: "-", cli: "-" };

/** The key of the codex slot stubCodexSlotSurvey serves: Claude and Codex on the codex row,
 *  agy's, Grok's, and OpenCode's cells as the case says, the notes, then the rejections. */
function codexSlotKey(
  agy: OwnCells,
  grok: OwnCells,
  opencode: OwnCells,
  notes: string[][],
): string[][] {
  const rejected = "rejected (400)";
  return [
    ["identity", ...HARNESS_LABELS, "api.githubcopilot.com (1, in use)"],
    ["c", "codex", "auto", "auto", agy.codex, grok.codex, opencode.codex, "3 models"],
    ["d", "copilot-developer-cli", "-", "-", agy.cli, grok.cli, opencode.cli, rejected],
    ["s", "copilot-developer-sandbox", ...NOBODY, rejected],
    ["v", "vscode-chat", ...NOBODY, rejected],
    ...notes,
    [`copilot-developer-cli on api.githubcopilot.com: ${PAT_REJECTION}`],
    [`copilot-developer-sandbox on api.githubcopilot.com: ${PAT_REJECTION}`],
    [`vscode-chat on api.githubcopilot.com: ${PAT_REJECTION}`],
  ];
}

/** Copilot accepting the CLI id alone under an own User-Agent: a 2-model catalog for it, a refusal for every other id. */
const acceptsCliId: OwnAnswer = (id) =>
  id === COPILOT_CLI_INTEGRATION_ID ? catalogResponse(2) : new Response("refused", { status: 400 });

/** Copilot answering 503 to every id under an own User-Agent: no id verified. */
const upstreamDown: OwnAnswer = () => new Response("upstream", { status: 503 });

/** Copilot refusing every id under an own User-Agent: none accepted. */
const refusesEveryId: OwnAnswer = () => new Response("refused", { status: 400 });

/** One case per state of Grok's and OpenCode's own probes on a Direct profile (agy's meets the slot's refusals there: none) and the proxy profile that runs none: the mode, Copilot's answer under both User-Agents, the cells, the notes, the json lists. */
const OWN_IDENTITY_CASES = [
  {
    fact: "the id Copilot accepts under grok-shell and OpenCode's User-Agent (copilot-developer-cli) puts Grok and OpenCode on that row as auto while the slot is codex",
    mode: "direct" as const,
    grok: acceptsCliId,
    opencode: acceptsCliId,
    agy: AGY_NONE,
    grokCells: { codex: "-", cli: "auto" },
    opencodeCells: { codex: "-", cli: "auto" },
    notes: [["Antigravity: none"]] as string[][],
    notVerified: [] as string[],
    sendsNone: { antigravity: NO_AGY_IDENTITY } as Record<string, string>,
  },
  {
    fact: "a 503 to every id under grok-shell and OpenCode's User-Agent puts Grok and OpenCode on no row (each rendering keeps an id the view cannot read), one word each under the key",
    mode: "direct" as const,
    grok: upstreamDown,
    opencode: upstreamDown,
    agy: AGY_NONE,
    grokCells: { codex: "-", cli: "-" },
    opencodeCells: { codex: "-", cli: "-" },
    notes: [["Antigravity: none"], ["Grok: unverified"], ["OpenCode: unverified"]],
    notVerified: ["grok", "opencode"],
    sendsNone: { antigravity: NO_AGY_IDENTITY },
  },
  {
    fact: "every id refused under grok-shell and OpenCode's User-Agent puts Grok and OpenCode on no row: none, one word each under the key, the resolver's lines in --json alone",
    mode: "direct" as const,
    grok: refusesEveryId,
    opencode: refusesEveryId,
    agy: AGY_NONE,
    grokCells: { codex: "-", cli: "-" },
    opencodeCells: { codex: "-", cli: "-" },
    notes: [["Antigravity: none"], ["Grok: none"], ["OpenCode: none"]],
    notVerified: [],
    sendsNone: {
      antigravity: NO_AGY_IDENTITY,
      grok: NO_GROK_IDENTITY,
      opencode: NO_OPENCODE_IDENTITY,
    },
  },
  {
    fact: "a proxy profile runs no probe of Grok's or OpenCode's own: they sit with the other harnesses on the slot's row though their User-Agents would be refused, with no note",
    mode: "proxy" as const,
    grok: refusesEveryId,
    opencode: refusesEveryId,
    agy: { codex: "auto", cli: "-" },
    grokCells: { codex: "auto", cli: "-" },
    opencodeCells: { codex: "auto", cli: "-" },
    notes: [],
    notVerified: [],
    sendsNone: {},
  },
];

// What would drift silently: Grok or OpenCode placed under the slot's identity (the codex row,
// which their User-Agents cannot form) while their files bake the id Copilot accepts under their
// own, a probe Copilot did not answer shown as accepted under an id the view never read, a seat
// accepting none under an own User-Agent shown as sending the slot's identity, or a proxy profile
// probed as if Grok or OpenCode sent its own headers there, in the key or in `--json`.
for (const own of OWN_IDENTITY_CASES) {
  test(`identity view: ${own.fact}`, async () => {
    isolate();
    const state = new CopilotEnvState();
    state.setCredential(null, { kind: "stored", provider: "gh-token", token: "github_pat_x" });
    state.setProfileDirectPair(null, { integrationId: null, host: GENERIC_HOST });
    state.recordDefaultMode(own.mode);
    stubCodexSlotSurvey(own.grok, own.opencode);
    try {
      await withColumns(200, async () => {
        const { stdout, stderr } = await captureChannels(() => listingAction({}, null));
        expect(keyOf(stdout)).toEqual(
          codexSlotKey(own.agy, own.grokCells, own.opencodeCells, own.notes),
        );
        // The view renders nothing, so the writer's "unverified" line is not its to say.
        expect(stderr).not.toContain("Could not verify the Copilot integration identity");
      });
      const json = JSON.parse(await captureStdout(() => listingAction({ json: true }, null))) as {
        identities: { identity: string; harnesses: unknown[] }[];
        notVerified: unknown;
        sendsNone: unknown;
      };
      const reader = (id: string): { id: string; pinned: boolean } => ({ id, pinned: false });
      const ownIds = ["antigravity", "grok", "opencode"];
      const onCodex = ["claude", "codex", ...(own.mode === "proxy" ? ownIds : [])];
      expect(json.identities.map(({ identity, harnesses }) => [identity, harnesses])).toEqual([
        [CODEX_IDENTITY_NAME, onCodex.map(reader)],
        [
          COPILOT_CLI_INTEGRATION_ID,
          [
            ...(own.grokCells.cli === "auto" ? [reader("grok")] : []),
            ...(own.opencodeCells.cli === "auto" ? [reader("opencode")] : []),
          ],
        ],
        [COPILOT_SANDBOX_INTEGRATION_ID, []],
        [VSCODE_CHAT_INTEGRATION_ID, []],
      ]);
      expect({ notVerified: json.notVerified, sendsNone: json.sendsNone }).toEqual({
        notVerified: own.notVerified,
        sendsNone: own.sendsNone,
      });
    } finally {
      setIntegrationProbeFetch(null);
    }
  });
}

// What would drift silently: Grok or OpenCode labelled `auto` on a proxy profile pinned to an id,
// where the daemon sends that pin for every client.
test("identity view: on a proxy profile pinned to an id, Grok and OpenCode read pinned with the slot's readers", async () => {
  isolate();
  const state = new CopilotEnvState();
  state.setCredential(null, { kind: "stored", provider: "gh-token", token: "github_pat_x" });
  state.setProfileDirectPair(null, { integrationId: null, host: GENERIC_HOST });
  state.recordDefaultMode("proxy");
  new CopilotEnvConfig().setProfile(null, { identity: COPILOT_CLI_INTEGRATION_ID });
  stubCodexSlotSurvey(refusesEveryId, refusesEveryId);
  try {
    await withColumns(200, async () => {
      expect(keyOf(await identityView()).slice(1, 3)).toEqual([
        ["c", "codex", ...NOBODY, "3 models"],
        [
          "d",
          "copilot-developer-cli",
          "pinned",
          "pinned",
          "pinned",
          "pinned",
          "pinned",
          "rejected (400)",
        ],
      ]);
    });
  } finally {
    setIntegrationProbeFetch(null);
  }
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
  harnesses: HARNESS_IDS,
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
    grok: COPILOT_CLI_INTEGRATION_ID,
    opencode: COPILOT_CLI_INTEGRATION_ID,
  },
  pinned: new Set(),
  unlisted: {
    identity: COPILOT_CLI_INTEGRATION_ID,
    rows: [fixtureModel("extra"), fixtureModel("hidden")],
  },
};

/** The page of PAINTED_SOURCES, plain. */
const PAINTED_VIEW: IdentityViewPage = {
  view: buildIdentityView(PAINTED_SOURCES),
  own: {},
  mode: "direct",
  pinned: null,
  configuredHost: null,
  slot: { kind: "in-use", identity: COPILOT_CLI_INTEGRATION_ID },
  designatedUnknown: false,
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

/** Opens every SGR sequence; a line painted dim end to end splits on it into exactly three parts. */
const ESC = "\x1b";

/** PAINTED_VIEW in plain text: the key, the model rows (the two no harness can run last), then the pin's command. */
const PAINTED_LINES = [
  "   identity                   Claude  Codex  Antigravity  Grok  OpenCode  api.githubcopilot.com (1,\u00a0in\u00a0use)  api.enterprise.githubcopilot.com (2,\u00a0account)",
  "-  -------------------------  ------  -----  -----------  ----  --------  ---------------------------------  ---------------------------------------------",
  "c  codex                      -       -      -            -     -         rejected (400)                     rejected (400)",
  "d  copilot-developer-cli      auto    auto   auto         auto  auto      1 model                            3 models",
  "s  copilot-developer-sandbox  -       -      -            -     -         1 model                            unclear (network error)",
  "v  vscode-chat                -       -      -            -     -         unclear (503)                      accepted",
  `  codex on api.githubcopilot.com: ${PAT_REJECTION}`,
  `  codex on api.enterprise.githubcopilot.com (account): ${PAT_REJECTION}`,
  "  copilot-developer-sandbox on api.enterprise.githubcopilot.com (account): network error: offline",
  "  vscode-chat on api.githubcopilot.com: 503 upstream unavailable",
  "",
  "  model      name  1     2     details",
  "  ---------  ----  ----  ----  --------",
  "Acme",
  "  extra            .d.?        unlisted",
  "  extra[1m]        .d.?        unlisted",
  "  hidden           .d.?  ..??  unlisted",
  "  shared           .d.?",
  "  alone            ..s?",
  "  wide             ...?  .d??",
  "",
  SWITCH_HINT,
];

/** PAINTED_SOURCES with two Claude rows (a `[1m]` twin among them) in the CLI identity's catalog on
 *  the host in use: the one view whose rows a family alias names. */
function paintedWithClaudeRows(): IdentityViewPage {
  const claudeRows = [
    fixtureModel("claude-zeta-5"),
    fixtureModel("claude-zeta-5[1m]"),
    fixtureModel("shared"),
  ];
  const hosts = PAINTED_SOURCES.survey.hosts.map((host, i) =>
    i === 0
      ? {
          ...host,
          verdicts: host.verdicts.map((row) =>
            row.name === COPILOT_CLI_INTEGRATION_ID
              ? { ...row, verdict: { kind: "accepted" as const, models: claudeRows } }
              : row,
          ),
        }
      : host,
  );
  return {
    ...PAINTED_VIEW,
    view: buildIdentityView({ ...PAINTED_SOURCES, survey: { ...PAINTED_SOURCES.survey, hosts } }),
  };
}

// What would drift silently: the view's alias column missing while the harness lists carry it
// (`agent models` with no flag is this view), a `[1m]` row losing the name its bare twin shows, a
// column widening a view with no alias (PAINTED_LINES above has none), or the document's map
// naming a spelling alias.
test("identityViewLines and identityViewJson: a family alias sits beside the model it resolves to and its [1m] twin under an `alias` header, and the document carries the map", async () => {
  const page = paintedWithClaudeRows();
  await withColumns(160, () => {
    const lines = identityViewLines(page);
    expect(lines.slice(lines.indexOf("") + 1, lines.lastIndexOf(""))).toEqual([
      "  model              name  1     2     alias               details",
      "  -----------------  ----  ----  ----  ------------------  --------",
      "Acme",
      "  claude-zeta-5            .d.?  ..??  zeta, claude-small",
      "  claude-zeta-5[1m]        .d.?  ..??  zeta, claude-small",
      "  extra                    .d.?                            unlisted",
      "  extra[1m]                .d.?                            unlisted",
      "  hidden                   .d.?  ..??                      unlisted",
      "  shared                   .d.?",
      "  alone                    ..s?",
      "  wide                     ...?  .d??",
    ]);
  });
  expect((identityViewJson(page) as { aliases: unknown }).aliases).toEqual({
    zeta: "claude-zeta-5",
    "zeta[1m]": "claude-zeta-5",
    "claude-small": "claude-zeta-5",
  });
});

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
    // A host header is bold like every header, its bracket included.
    expect(painted).toContain("\x1b[1mapi.githubcopilot.com (1,\u00a0in\u00a0use)\x1b[22m");
    // `shared`: the CLI identity's letter is green (every harness sends it), the rest dim.
    expect(painted).toContain(`${dim(".")}${green("d")}${dim(".")}${dim("?")}`);
    // `wide` on host 2: only the slot that differs from the host in use is yellow. `hidden` is
    // verified on the host in use alone, so host 2's missing letter is the yellow one.
    expect(painted).toContain(`${dim(".")}${yellow("d")}${dim("?")}${dim("?")}`);
    expect(painted).toContain(`${dim(".")}${yellow(".")}${dim("?")}${dim("?")}`);
    // `alone`: the sandbox lists it and nothing sends the sandbox, so its letter is dim; it and
    // `wide` are rows no harness can run here, dim and after the ones a harness can.
    expect(painted).toContain(`${dim(".")}${dim(".")}${dim("s")}${dim("?")}`);
    // The key carries the same meaning: a green letter and green `auto` cells on the identity
    // every harness sends, a dim letter and dim `-` cells on the sandbox nobody sends.
    const keyRow = (letter: string): string | undefined =>
      colored.find((line) => stripVTControlCharacters(line).startsWith(`${letter}  copilot-`));
    expect(keyRow("d")).toContain(green("d"));
    expect(keyRow("d")).toContain(green("auto"));
    expect(keyRow("s")).toContain(dim("s"));
    expect(keyRow("s")).toContain(dim("-"));
    expect(painted).toContain(dim("alone"));
    expect(painted).toContain(dim("wide"));
    expect(painted).not.toContain(dim("shared"));
    // Every reason is dim end to end: one open, one close, so the host label inside it never
    // nests a dim of its own.
    const dimWhole = (line: string | undefined, indent = ""): boolean =>
      line?.startsWith(`${indent}\x1b[2m`) === true &&
      line.endsWith("\x1b[22m") &&
      line.split(ESC).length === 3;
    const reason = colored.find((line) => line.includes("codex on api.enterprise."));
    expect(reason).toContain("(account)");
    expect(dimWhole(reason, "  ")).toBe(true);
  });
});

// What would drift silently: a model shown as one no harness can run (dim, after its vendor's
// other rows) when a harness's own catalog simply gave no answer.
test("identityViewLines: a row is unrunnable only on known absence, so with agy on an identity whose catalog gave no answer every row keeps its id order and none is dim", async () => {
  await withColumns(160, () => {
    expect(modelLinesOf(identityViewLines(AGY_UNANSWERED_VIEW))).toEqual([
      "  model      name  1     2     details",
      "  ---------  ----  ----  ----  --------",
      "Acme",
      "  alone            ..s?",
      "  extra            .d.?        unlisted",
      "  extra[1m]        .d.?        unlisted",
      "  hidden           .d.?  ..??  unlisted",
      "  shared           .d.?",
      "  wide             ...?  .d??",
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

// What would drift silently: a harness pinned to its own identity marked `next` on the row the
// next landing would pick, though its files bake the pin whatever the profile lands on; or Grok
// or OpenCode marked `next` beside the slot's readers, though their own probes run at that landing.
test("identityViewLines: a harness pinned apart, or one probing under its own User-Agent, is not shown as taking the next landing's pick", async () => {
  const page: IdentityViewPage = {
    ...PAINTED_VIEW,
    view: buildIdentityView({
      ...PAINTED_SOURCES,
      sent: { antigravity: COPILOT_SANDBOX_INTEGRATION_ID },
      pinned: new Set(["antigravity"] as const),
    }),
    slot: { kind: "empty", wouldPick: COPILOT_CLI_INTEGRATION_ID },
  };
  await withColumns(160, () => {
    expect(keyOf(identityViewLines(page).join("\n")).slice(2, 4)).toEqual([
      ["d", "copilot-developer-cli", "next", "next", "-", "-", "-", "1 model", "3 models"],
      [
        "s",
        "copilot-developer-sandbox",
        "-",
        "-",
        "pinned",
        "-",
        "-",
        "1 model",
        "unclear (network error)",
      ],
    ]);
  });
});

// What would drift silently: the profile's pin vanishing from the view when every harness has its
// own pin, so pinned and unpinned profiles print the same key.
test("identityViewLines: a profile pin no harness sends is named in a note, since no cell can show it, with each harness as it stands", async () => {
  const sandbox = COPILOT_SANDBOX_INTEGRATION_ID;
  const cli = COPILOT_CLI_INTEGRATION_ID;
  const readersPinned = { claude: sandbox, codex: sandbox, antigravity: sandbox };
  const threePins = new Set(["claude", "codex", "antigravity"] as const);
  /** The note of a page pinned to the CLI id over `sources`, with Grok's own state `own`, as words (the line wraps at 200 columns). */
  const noteOf = (sources: Partial<ViewSources>, own: IdentityViewPage["own"]): string =>
    words(
      identityViewLines({
        ...PAINTED_VIEW,
        view: buildIdentityView({ ...PAINTED_SOURCES, ...sources }),
        own,
        pinned: cli,
      }).join("\n"),
    );
  const lead = `The profile's identity is pinned to ${cli}, and no harness sends it: `;
  const allPinned = {
    sent: { ...readersPinned, grok: sandbox, opencode: sandbox },
    pinned: new Set([...threePins, "grok", "opencode"] as const),
  };
  await withColumns(200, () => {
    // Every harness carries its own pin: the readers' set alone.
    expect(noteOf(allPinned, {})).toContain(
      `${lead}Claude, Codex, Antigravity, Grok, and OpenCode are pinned to ${sandbox}.`,
    );
    // Grok resolved another id on its own, sends none, or is not verified: named as it stands.
    expect(
      noteOf(
        { sent: { ...readersPinned, grok: VSCODE_CHAT_INTEGRATION_ID }, pinned: threePins },
        { grok: { kind: "accepted", name: VSCODE_CHAT_INTEGRATION_ID } },
      ),
    ).toContain(
      `${lead}Claude, Codex, and Antigravity are pinned to ${sandbox}; Grok resolved ${VSCODE_CHAT_INTEGRATION_ID} under its own User-Agent.`,
    );
    expect(
      noteOf({ sent: readersPinned, pinned: threePins }, { grok: { kind: "none", reason: "x" } }),
    ).toContain(`${lead}Claude, Codex, and Antigravity are pinned to ${sandbox}; Grok sends none.`);
    expect(
      noteOf({ sent: readersPinned, pinned: threePins }, { grok: { kind: "unverified" } }),
    ).toContain(
      `${lead}Claude, Codex, and Antigravity are pinned to ${sandbox}; Grok's identity is not verified.`,
    );
    // No profile pin: nothing to say.
    expect(
      words(
        identityViewLines({
          ...PAINTED_VIEW,
          view: buildIdentityView({ ...PAINTED_SOURCES, ...allPinned }),
        }).join("\n"),
      ),
    ).not.toContain(lead);
    // Claude's own pin on the profile's pinned identity puts `pinned` on that row: nothing to add.
    expect(
      noteOf({ sent: { ...readersPinned, claude: cli }, pinned: threePins }, {}),
    ).not.toContain(lead);
    // Grok's own probe landing on the pinned identity puts `auto` on that row: not empty, nothing to add.
    expect(
      noteOf(
        { sent: { ...readersPinned, grok: cli }, pinned: threePins },
        { grok: { kind: "accepted", name: cli } },
      ),
    ).not.toContain(lead);
  });
});

// What would drift silently: the slot groups renumbered over the ones shown, so a reader follows
// the second group to host 2's column in the key when it is host 3's.
test("identityViewLines: a slot group is headed by the number in its host's key header, so with host 2 agreeing on every row and host 3 differing the groups are headed 1 and 3", async () => {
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
  // Three host headers on one line need more than the 160 columns the two-host fixtures use.
  await withColumns(200, () => {
    const page = { ...PAINTED_VIEW, view, configuredHost: CONFIGURED_HOST };
    const lines = identityViewLines(page).join("\n");
    expect(modelRowsOf(lines)).toEqual([
      ["model", "name", "1", "3", "details"],
      ["Acme"],
      ["shared", "d"],
      ["wide", ".", "d"],
    ]);
    expect(hostHeadersOf(lines)).toEqual([
      "copilot.example (1, pinned, in use)",
      "api.githubcopilot.com (2)",
      "api.enterprise.githubcopilot.com (3, account)",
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
      ["p", "work-bot", "auto", "auto", "-", "-", "-", "1 model"],
      ["q", "example-user", "-", "-", "auto", "-", "-", "1 model"],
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
    aliases: {},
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
          { id: "grok", pinned: false },
          { id: "opencode", pinned: false },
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
    notVerified: [],
    sendsNone: {},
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

// What would drift silently: the host in use losing its first place (the model rows' first slot
// group is read as it), a host surveyed twice under two roles, or a missing account column read
// as "the same host".
test("identity view: the hosts are the generic host, the account's when it differs, and the host in use (the literal, else the stored host), which leads them", async () => {
  isolate();
  const credential = { kind: "stored", provider: "gh-token", token: "github_pat_x" } as const;
  new CopilotEnvState().setCredential(null, credential);
  new CopilotEnvState().recordDefaultMode("direct");
  await withColumns(200, async () => {
    try {
      // The account is served on the generic host: one host, in use.
      stubIdentitySurvey("https://api.githubcopilot.com");
      expect(hostHeadersOf(await identityView())).toEqual(["api.githubcopilot.com (1, in use)"]);

      // A literal adds its host, tagged `pinned`, and leads: the stored codex identity is in use
      // there, where every identity is accepted.
      new CopilotEnvState().setProfileDirectPair(null, { integrationId: null, host: GENERIC_HOST });
      new CopilotEnvConfig().setProfile(null, { host: CONFIGURED_HOST });
      stubIdentitySurvey();
      const three = await identityView();
      const threeHosts = [
        "copilot.example (1, pinned, in use)",
        "api.githubcopilot.com (2)",
        "api.enterprise.githubcopilot.com (3, account)",
      ];
      expect(hostHeadersOf(three)).toEqual(threeHosts);
      // Grok cannot form the codex identity: it sits on the first id its own probe accepts there.
      expect(keyOf(three).slice(0, 3)).toEqual([
        ["identity", ...HARNESS_LABELS, ...threeHosts],
        ["c", "codex", ...SLOT_AUTO, "9 models", "rejected (400)", "rejected (400)"],
        ["d", "copilot-developer-cli", ...OWN_AUTO, "9 models", "5 models", "37 models"],
      ]);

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
      expect(hostHeadersOf(storedHost)).toEqual([
        "api.enterprise.githubcopilot.com (1, stored, in use)",
        "api.githubcopilot.com (2)",
      ]);
      // `--json` follows the same order: m5 is the CLI identity's on the stored host alone, so
      // its first group, the host in use, names it and its second is empty.
      const json = JSON.parse(await captureStdout(() => listingAction({ json: true }, null))) as {
        hosts: { apiBase: string }[];
        designatedUnknown: boolean;
        models: { id: string; identities: string[][] }[];
      };
      expect(json.hosts.map((host) => host.apiBase)).toEqual([ENTERPRISE_HOST, GENERIC_HOST]);
      // The failed account lookup reaches a script too, as the note in the key reaches a reader.
      expect(json.designatedUnknown).toBe(true);
      expect(json.models.find((model) => model.id === "m5")?.identities).toEqual([
        [COPILOT_CLI_INTEGRATION_ID],
        [],
      ]);
      expect(keyOf(storedHost)[2]).toEqual([
        "d",
        "copilot-developer-cli",
        ...EVERY_AUTO,
        "37 models",
        "5 models",
      ]);
      expect(storedHost).toContain(
        "Host: the account's designated host could not be looked up (transient); only the hosts " +
          "above were surveyed.",
      );

      // A literal equal to the account's host is one host: the account's, and pinned.
      stubIdentitySurvey();
      new CopilotEnvConfig().setProfile(null, { host: ENTERPRISE_HOST });
      expect(hostHeadersOf(await identityView())).toEqual([
        "api.enterprise.githubcopilot.com (1, account, pinned, in use)",
        "api.githubcopilot.com (2)",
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

// What would drift silently: a key line overflowing the terminal, a host header breaking inside
// its bracket (or its second line drifting out from under its column), or a stacked key losing
// the slot letter that ties an identity to the model rows.
test("identity view: at 130 columns the key is a table whose host headers break between the name and the bracket, and at 100 it stacks with each identity's slot letter leading its block", async () => {
  isolate();
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "gh-token",
    token: "github_pat_x",
  });
  stubIdentitySurvey();
  try {
    // This key needs 154 columns for its headers on one line and 129 for its widest words, so at
    // 130 both host headers break once and at 100 the table gives way to one block per identity.
    await withColumns(130, async () => {
      const lines = (await identityView()).split("\n");
      expect(lines.filter((line) => stringWidth(line) > 130)).toEqual([]);
      const [names = "", brackets = "", rule = ""] = lines;
      expect(cells([names, brackets])).toEqual([
        [
          "identity",
          ...HARNESS_LABELS,
          "api.githubcopilot.com",
          "api.enterprise.githubcopilot.com",
        ],
        ["(1, in use)", "(2, account)"],
      ]);
      // Each bracket sits under its own host's name, starting where the name does.
      expect(brackets.indexOf("(1,")).toBe(names.indexOf("api.githubcopilot.com"));
      expect(brackets.indexOf("(2,")).toBe(names.indexOf("api.enterprise.githubcopilot.com"));
      expect(rule.startsWith("-  ---")).toBe(true);
    });
    await withColumns(100, async () => {
      const lines = (await identityView()).split("\n");
      expect(lines.filter((line) => stringWidth(line) > 100)).toEqual([]);
      const block = lines.indexOf("d");
      expect(lines.slice(block, block + 9).map((line) => line.replaceAll("\u00a0", " "))).toEqual([
        "d",
        "  identity: copilot-developer-cli",
        "  Claude: next",
        "  Codex: next",
        "  Antigravity: -",
        "  Grok: -",
        "  OpenCode: -",
        "  api.githubcopilot.com (1, in use): 5 models",
        "  api.enterprise.githubcopilot.com (2, account): 37 models",
      ]);
      // Every identity leads its own block, and a row nobody sends keeps its harness lines.
      expect(lines.filter((line) => /^[a-z]$/.test(line))).toEqual(["c", "d", "s", "v"]);
      expect(lines.filter((line) => line === "  Claude: -")).toHaveLength(3);
      for (const label of HARNESS_LABELS) {
        expect(lines.filter((line) => line.startsWith(`  ${label}: `))).toHaveLength(4);
      }
    });
  } finally {
    setIntegrationProbeFetch(null);
  }
});

/** Every surveyed host rejecting the id refuses the pin, naming each host's answer. */
async function expectEveryHostRejectionRefuses(): Promise<void> {
  await expect(setIdentityFlag(VSCODE_CHAT_INTEGRATION_ID)).rejects.toThrow(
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
  const narrated = await captureStderr(() => setIdentityFlag(COPILOT_SANDBOX_INTEGRATION_ID));
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_SANDBOX_INTEGRATION_ID);
  // consola's fancy reporter strips the backticks around the id; the CI reporter keeps them.
  expect(narrated).toMatch(
    new RegExp(
      `api\\.enterprise\\.githubcopilot\\.com \\(account\\): rejects \`?${COPILOT_SANDBOX_INTEGRATION_ID}\`? ` +
        `\\(${PAT_REJECTION}\\); pinning on api\\.githubcopilot\\.com accepting it\\.`,
    ),
  );

  await setIdentityFlag("auto");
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
  const unknown = await captureStderr(() => setIdentityFlag(COPILOT_SANDBOX_INTEGRATION_ID));
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_SANDBOX_INTEGRATION_ID);
  expect(unknown).toContain(
    "The account's designated host could not be looked up (transient); pinning unverified.",
  );
}

/** Under a literal every request goes there, so its rejection alone refuses the pin even though
 *  another host accepts the identity (the enterprise host rejects the sandbox id in this stub). */
async function expectLiteralHostRejectionRefuses(): Promise<void> {
  await setIdentityFlag("auto");
  stubIdentitySurvey();
  new CopilotEnvConfig().setProfile(null, { host: "https://api.enterprise.githubcopilot.com" });
  await expect(setIdentityFlag(COPILOT_SANDBOX_INTEGRATION_ID)).rejects.toThrow(
    "api.enterprise.githubcopilot.com (account, pinned, in use) rejects this credential under " +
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
  await expect(setIdentityFlag(COPILOT_SANDBOX_INTEGRATION_ID)).rejects.toThrow(
    "api.githubcopilot.com rejects this credential under " +
      `\`${COPILOT_SANDBOX_INTEGRATION_ID}\`; not pinned, every request goes to the host auto ` +
      `selects for this identity: ${PAT_REJECTION}`,
  );
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();
  await setIdentityFlag(COPILOT_CLI_INTEGRATION_ID);
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_CLI_INTEGRATION_ID);
}

// What would drift silently: a read flag beside `--set` pinning something (the menu's pick, or the
// flag itself handed in as the value, since with no credential nothing else refuses it), or
// `--del` beside a read flag dropping the pin where it should be refused.
test("identity keeps the pin's flags and the read's apart: a read flag after `--set` is refused as the pair, a flag handed in as its value is refused by the id grammar, neither pins, and `--del --json` is refused and drops nothing", () => {
  isolate();
  const refusals: { argv: string[]; needle: string }[] = [
    // The value is optional, so Commander never reads the next option as it: the pair conflicts.
    {
      argv: ["--set", "--json"],
      needle: "option '--set [id|auto]' cannot be used with option '--json'",
    },
    {
      argv: ["--set", "--proxy"],
      needle: "option '--set [id|auto]' cannot be used with option '--proxy'",
    },
    // The two spellings that do hand a flag in as the value.
    { argv: ["--set=--json"], needle: "expected a header-safe identity token" },
    { argv: ["--set", " --json"], needle: "expected a header-safe identity token" },
  ];
  for (const { argv, needle } of refusals) {
    const refused = runCli(["identity", ...argv], { env: { ...process.env } });
    expect(refused.exitCode, argv.join(" ")).toBe(1);
    expect(refused.stderr, argv.join(" ")).toContain(needle);
  }
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();

  new CopilotEnvConfig().setProfile(null, { identity: COPILOT_CLI_INTEGRATION_ID });
  const mixed = runCli(["identity", "--del", "--json"], { env: { ...process.env } });
  expect(mixed.exitCode).toBe(1);
  expect(mixed.stderr).toContain("option '--del' cannot be used with option '--json'");
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_CLI_INTEGRATION_ID);
});

// What would drift silently: `--set` with no value answering "argument missing" again (the menu
// lost its only entry once before), a prompt waiting on a stdin that is no terminal, or the
// refusal naming a typed form that drops the harness flag or the profile name.
test("identity --set with no value and no terminal is refused with the typed form to run instead, for the default, one harness, and a named profile, and pins nothing", () => {
  isolate();
  const state = new CopilotEnvState();
  // Direct, so the harness row is not the Direct-only refusal.
  state.recordDefaultMode("direct");
  state.commitProfile(WORK, {
    credential: { kind: "stored", provider: "gh-token", token: "github_pat_work" },
    mode: "direct",
  });
  const rows: { argv: string[]; typed: string }[] = [
    { argv: ["identity", "--set"], typed: "agent profile set identity <id|auto>  " },
    {
      argv: ["identity", "--set", "--antigravity"],
      typed: "agent profile set identity <id|auto> --antigravity  ",
    },
    { argv: ["profile", "identity", "--set"], typed: "agent profile set identity <id|auto>  " },
    {
      argv: ["profile", "work", "identity", "--set"],
      typed: "agent profile work set identity <id|auto>  ",
    },
  ];
  for (const { argv, typed } of rows) {
    const refused = runCli(argv, { env: { ...process.env } });
    expect(refused.exitCode, argv.join(" ")).toBe(1);
    expect(refused.stderr, argv.join(" ")).toContain("no terminal to choose the identity in.");
    expect(refused.stderr, argv.join(" ")).toContain(`  ${typed}`);
  }
  const config = new CopilotEnvConfig();
  expect([config.pinnedIntegrationId(null), config.pinnedIntegrationId(WORK)]).toEqual([
    null,
    null,
  ]);
  expect([state.readHarnessIdentities(null), state.readHarnessIdentities(WORK)]).toEqual([{}, {}]);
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
  await captureStderr(() => resyncProfile(null, enabledHarnesses()));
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
      "`agent profile set identity auto --antigravity` returns it to resolving under its own User-Agent at each sync).",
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

/** The key under a harness pin: Claude and Codex stay `auto` on the profile's identity (Grok and
 *  OpenCode sit there too, by their own probes), and agy sits on its own, `pinned`. */
async function expectHarnessesInTheKey(): Promise<void> {
  expect(keyOf(await identityView())).toEqual([
    ...patRows(["auto", "auto", "-", "auto", "auto"], ["-", "-", "pinned", "-", "-"]),
    ...PAT_REJECTIONS,
  ]);
}

/** A pin for Grok, which cannot form the profile's identity, says what `auto` returns it to (its
 *  own User-Agent's resolution, never the profile's), and `auto --grok` says the same while taking
 *  Grok's pin alone. */
async function expectOwnUserAgentPinWording(): Promise<void> {
  const pinned = await captureStderr(() =>
    runAuth({
      kind: "identity",
      profile: null,
      choice: { kind: "pin", id: COPILOT_CLI_INTEGRATION_ID },
      harness: "grok",
    }),
  );
  expect(pinned).toContain(
    `identity = ${COPILOT_CLI_INTEGRATION_ID} for Grok (pinned; \`agent profile set identity auto --grok\` ` +
      "returns it to resolving under its own User-Agent at each sync).",
  );
  const restored = await captureStderr(() =>
    runAuth({ kind: "identity", profile: null, choice: { kind: "auto" }, harness: "grok" }),
  );
  expect(restored).toContain(
    "identity = auto for Grok: resolved under its own User-Agent at each sync.",
  );
  expect(new CopilotEnvState().readHarnessIdentities(null)).toEqual({
    antigravity: COPILOT_SANDBOX_INTEGRATION_ID,
  });
}

/** `agent models --antigravity` lists the models under agy's own header set: its
 *  User-Agent's catalog under its pinned identity (the model the stub serves agy's family
 *  alone), and none of the rows the CLI identity alone lists. The profile's view reads the
 *  catalogs under the profile's header set, so agy's own model is not in it. */
async function expectModelsUnderTheHarnessIdentity(): Promise<void> {
  const listing = await withCallableRows(() =>
    captureStdout(() => listingAction({ antigravity: true }, null)),
  );
  expect(listing.trimEnd().split("\n")).toEqual([
    `3 models for Antigravity as ${COPILOT_SANDBOX_INTEGRATION_ID}`,
    "read from GitHub Copilot Direct; profile mode: direct (GitHub Copilot Direct):",
    "Other",
    `  ${AGY_ONLY_MODEL}`,
    "  m0",
    "  m1",
  ]);
  expect(await identityView()).not.toContain(AGY_ONLY_MODEL);
}

/** The profile-wide forms take the harness pins with them: every harness bakes the profile's. */
async function expectProfileWideFormClearsHarnessPins(): Promise<void> {
  const said = await captureStderr(() => setIdentityFlag("auto"));
  expect(said).toContain("identity = auto for every harness");
  expect(said).toContain(
    "Re-rendered the Direct files of Claude, Codex, Antigravity, Grok, OpenCode.",
  );
  expect(new CopilotEnvState().readHarnessIdentities(null)).toEqual({});
  expect(antigravityHeaderId()).toBe(COPILOT_CLI_INTEGRATION_ID);
}

/** A harness pin is validated under the harness's own header set: an identity Copilot accepts
 *  under agy's User-Agent alone pins for agy and is refused for the profile (every host rejects
 *  it under the codex User-Agent). */
async function expectHarnessPinValidatedUnderItsOwnHeaders(): Promise<void> {
  await expect(setIdentityFlag(AGY_ONLY_ID)).rejects.toThrow(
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
  await captureStderr(() => setIdentityFlag("auto"));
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
  await captureStderr(() => resyncProfile(null, [harnessFor("antigravity")]));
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
  expect([stale?.status, stale?.fix]).toEqual(["warn", "agent profile sync"]);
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
        await expectOwnUserAgentPinWording();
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

// --- the menu: `identity --set` with no value -------------------------------------------------------

/** The menu in place of a terminal: each queued pick answers the next menu, and a menu with no
 *  pick queued rejects. */
function spyOnMenu() {
  const unanswered = new Error("a menu nothing answers");
  return spyOn(terminalPrompt, "prompt").mockRejectedValue(unanswered);
}

type MenuSpy = ReturnType<typeof spyOnMenu>;

/** The survey stub with the codex identity (the request with no id header) accepted as well, so
 *  the chooser's own rule is all that keeps it off the menu. */
function acceptCodexToo(): void {
  const patAnswers = stubbedSurveyFetch;
  stubbedSurveyFetch = (input, init) => {
    const codex = !new Headers(init?.headers).has(INTEGRATION_ID_HEADER);
    return codex && requestUrl(input).endsWith("/models")
      ? Promise.resolve(catalogResponse(3))
      : patAnswers(input, init);
  };
  setIntegrationProbeFetch(stubbedSurveyFetch);
}

/** What one menu asked: its question, and each option as `value: label`. */
interface AskedMenu {
  question: string;
  options: string[];
}

/** What the menus asked since the spy was last cleared, in order. */
function askedMenus(menu: MenuSpy): AskedMenu[] {
  return menu.mock.calls.map(([question, asked]) => ({
    question,
    options: ("options" in asked ? asked.options : []).map((option) =>
      typeof option === "string" ? option : `${option.value}: ${option.label}`,
    ),
  }));
}

/** `identity --set [--antigravity]` with no value, through the action both registrations run. */
async function openIdentityMenu(rawProfile: string | null, antigravity = false): Promise<void> {
  await identityAction({ set: true, antigravity }, rawProfile);
}

/** The menu's verdicts for the PAT stub, one per host in the key's words. */
const MENU_VERDICTS = {
  [COPILOT_CLI_INTEGRATION_ID]:
    "api.githubcopilot.com 5 models, api.enterprise.githubcopilot.com (account) 37 models",
  [COPILOT_SANDBOX_INTEGRATION_ID]:
    "api.githubcopilot.com 2 models, api.enterprise.githubcopilot.com (account) rejected (400)",
};

/** What the menu asks with no harness flag. */
const MENU_QUESTION = "Which Copilot client identity should be pinned?";

/** What the menu asks under `--antigravity`. */
const AGY_MENU_QUESTION = "Which Copilot client identity should be pinned for Antigravity?";

/** The pin's own lines in a captured stderr: what carried it, what it set, what it re-rendered. */
function pinNarration(stderr: string): string[] {
  const own = /; pinning on |identity = |Re-rendered the Direct files/;
  return stderr.split("\n").filter((line) => own.test(line));
}

/** The pick is the value: the whole view prints before the menu asks, the menu offers auto and
 *  every identity a host accepted (never codex, though a host accepts it here, and never one
 *  rejected everywhere), and the pin narrates exactly what the typed value narrates. */
async function expectMenuPickPinsLikeTheTypedValue(menu: MenuSpy): Promise<void> {
  const typed = await captureStderr(() => setIdentityFlag(COPILOT_SANDBOX_INTEGRATION_ID));
  expect(pinNarration(typed)).toHaveLength(3);
  await captureStderr(() => setIdentityFlag("auto"));
  const view = await identityView();

  menu.mockClear();
  menu.mockResolvedValueOnce(COPILOT_SANDBOX_INTEGRATION_ID);
  let printedBeforeAsked = "";
  const picked = await captureChannels(() => openIdentityMenu(null), {
    onStdout: (chunk) => {
      if (menu.mock.calls.length === 0) printedBeforeAsked += chunk;
    },
  });
  expect(printedBeforeAsked).toBe(view);
  expect(askedMenus(menu)).toEqual([
    {
      question: MENU_QUESTION,
      options: [
        "auto: auto - probe per credential (current)",
        ...([COPILOT_CLI_INTEGRATION_ID, COPILOT_SANDBOX_INTEGRATION_ID] as const).map(
          (id) => `${id}: ${id} - ${MENU_VERDICTS[id]}`,
        ),
      ],
    },
  ]);
  expect(pinNarration(words(picked.stderr))).toEqual(pinNarration(typed));
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_SANDBOX_INTEGRATION_ID);
}

/** With a harness flag the pick is that harness's own: agy's rendering moves and the profile's pin
 *  stays, the menu marks agy's pin as current (never the profile's, which is set and differs
 *  here), and its `auto` returns agy to the profile's. */
async function expectHarnessMenuPinsThatHarnessAlone(menu: MenuSpy): Promise<void> {
  await captureStderr(() => setIdentityFlag(COPILOT_CLI_INTEGRATION_ID));
  menu.mockClear();
  menu.mockResolvedValueOnce(COPILOT_SANDBOX_INTEGRATION_ID).mockResolvedValueOnce("auto");

  const said = await captureStderr(() => openIdentityMenu(null, true));
  expect(said).toContain(`identity = ${COPILOT_SANDBOX_INTEGRATION_ID} for Antigravity (pinned; `);
  expect(new CopilotEnvState().readHarnessIdentities(null)).toEqual({
    antigravity: COPILOT_SANDBOX_INTEGRATION_ID,
  });
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe(COPILOT_CLI_INTEGRATION_ID);
  expect(antigravityHeaderId()).toBe(COPILOT_SANDBOX_INTEGRATION_ID);

  await captureStderr(() => openIdentityMenu(null, true));
  expect(new CopilotEnvState().readHarnessIdentities(null)).toEqual({});
  expect(antigravityHeaderId()).toBe(COPILOT_CLI_INTEGRATION_ID);
  const current = (asked: AskedMenu): string[] =>
    asked.options.filter((option) => option.includes("(current"));
  expect(askedMenus(menu).map((asked) => [asked.question, ...current(asked)])).toEqual([
    [AGY_MENU_QUESTION, "auto: auto - the profile's identity (current)"],
    [
      AGY_MENU_QUESTION,
      `${COPILOT_SANDBOX_INTEGRATION_ID}: ${COPILOT_SANDBOX_INTEGRATION_ID} - ` +
        `${MENU_VERDICTS[COPILOT_SANDBOX_INTEGRATION_ID]} (current pin)`,
    ],
  ]);
}

/** A named profile's menu pins that profile's key and leaves the default's. On a proxy profile the
 *  harness form is refused as a typed value is, before the menu asks and before the credential is
 *  looked for: the profile here has none, and logging in could not make a pick land. */
async function expectNamedProfileMenu(menu: MenuSpy): Promise<void> {
  const state = new CopilotEnvState();
  state.commitProfile(WORK, {
    credential: { kind: "stored", provider: "gh-token", token: "github_pat_work" },
    mode: "proxy",
  });
  menu.mockClear();
  menu.mockResolvedValueOnce(COPILOT_SANDBOX_INTEGRATION_ID);
  await captureStderr(() => openIdentityMenu("work"));
  const config = new CopilotEnvConfig();
  expect([config.pinnedIntegrationId(WORK), config.pinnedIntegrationId(null)]).toEqual([
    COPILOT_SANDBOX_INTEGRATION_ID,
    COPILOT_CLI_INTEGRATION_ID,
  ]);

  state.recordProfileMode(parseProfileName("idle"), "proxy");
  await expect(openIdentityMenu("idle", true)).rejects.toThrow(
    "Antigravity's identity cannot differ from the profile's: profile 'idle' is wired to the " +
      "proxy, which sends one identity for every client.\n" +
      "  `<id|auto>` for Antigravity alone is Direct's: each Direct harness sends its own headers",
  );
  expect(askedMenus(menu).map((asked) => asked.question)).toEqual([MENU_QUESTION]);
}

// What would drift silently: the pick never reaching the store, the harness flag not reaching the
// pick (the whole profile pinned where one harness was named), the menu marking the profile's pin
// as current under a harness flag, the view printed after the question it informs, or a proxy
// profile told to log in for a harness pick that could never land.
test(
  "identity --set with no value, in a terminal, prints the view and then asks: the pick is pinned " +
    "as the typed value is, for every harness, for one harness alone under its flag, or for a " +
    "named profile, and a proxy profile's harness form is refused before any question",
  async () => {
    isolate();
    stubIdentitySurvey();
    acceptCodexToo();
    const menu = spyOnMenu();
    const hadTty = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      await withColumns(200, async () => {
        await wireDirectDefault();
        await expectMenuPickPinsLikeTheTypedValue(menu);
        await expectHarnessMenuPinsThatHarnessAlone(menu);
        await expectNamedProfileMenu(menu);
      });
    } finally {
      process.stdin.isTTY = hadTty;
      setIntegrationProbeFetch(null);
    }
  },
);
