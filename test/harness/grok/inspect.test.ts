// The inspector is the inverse of the writer: `agent health`, `check --grok`, the route decision,
// the `gk` start, and the live start share it, so each arm is pinned once over hand-written files.
// What would drift silently: a file we could not read classifying as "none" (which lets a live
// prompt answer through grok's own provider), a selection the user pointed at their own model
// reading as wired, a table grok would not route through our credential (an `api_key`, a backend
// not ours) reading as wired, a table posting to another host reading as this profile's route, or
// a rendering's absence hiding behind a wired config, a credential header or a disabled id on the
// selected table reading as wired, or a `-m` judged by id alone while its table posts elsewhere.
// A row's `selection` is the caller's effective model (a `-m`, a GROK_DEFAULT_MODEL); absent, the
// file's `[models] default` is the table judged.
import type { GrokEnvRead } from "../../../src/harness/grok/env.ts";
import {
  type GrokRouteExpectation,
  type GrokWiringStatus,
  inspectGrokWiring,
} from "../../../src/harness/grok/inspect.ts";
import type { TextReadResult } from "../../../src/lib/fs/facade.ts";
import { displayUrl } from "../../../src/lib/net/display_url.ts";
import { expect, test } from "../../helpers/testing.ts";

const text = (value: string): TextReadResult => ({ kind: "text", text: value });

const ABSENT: TextReadResult = { kind: "absent" };

const UNREADABLE: TextReadResult = { kind: "unreadable", error: "EACCES" };

const ENV: GrokEnvRead = { kind: "env", env: { COPILOT_ENV_GROK_API_KEY: "gho_x" } };

const NO_ENV: GrokEnvRead = { kind: "absent" };

const EXPECTED: GrokRouteExpectation = { port: 4141, directBaseUrl: "https://copilot.example" };

/** A table as the writer renders it on Direct, by hand; `over` adds or replaces lines. */
function directTable(id: string, over = ""): string {
  return [
    `[model."${id}"]`,
    `model = "${id}"`,
    'base_url = "https://copilot.example"',
    'api_backend = "chat_completions"',
    'env_key = "COPILOT_ENV_GROK_API_KEY"',
    over,
    `[model."${id}".extra_headers]`,
    'Openai-Intent = "conversation-edits"',
    'Copilot-Integration-Id = "vscode-chat"',
    "",
  ].join("\n");
}

function proxyTable(id: string, port = 4141): string {
  return [
    `[model."${id}"]`,
    `model = "${id}"`,
    `base_url = "http://127.0.0.1:${port}/v1"`,
    'api_backend = "chat_completions"',
    'env_key = "COPILOT_ENV_GROK_API_KEY"',
    "",
  ].join("\n");
}

/** The user's own table beside ours, and the selection. */
const THEIRS = '[model."grok-4.6"]\nmodel = "grok-4.6"\napi_key = "xai-k"\n\n';

function selection(id: string): string {
  return `[models]\ndefault = "${id}"\nsession_summary = "${id}"\n`;
}

interface Row {
  name: string;
  config: TextReadResult;
  env: GrokEnvRead;
  expected?: GrokRouteExpectation;
  selection?: string;
  status: Partial<GrokWiringStatus>;
}

const ROWS: Row[] = [
  {
    name: "Direct tables with the default on ours = direct, the picker in file order, the headers' id read, the slot's host matched",
    config: text(
      THEIRS +
        directTable("claude-haiku-5.5") +
        directTable("gpt-4o-mini") +
        selection("claude-haiku-5.5"),
    ),
    env: ENV,
    status: {
      providerMode: "direct",
      wired: true,
      credential: "static",
      baseUrl: "https://copilot.example",
      baseUrlMatches: true,
      integrationId: "vscode-chat",
      models: ["claude-haiku-5.5", "gpt-4o-mini"],
      defaultModel: "claude-haiku-5.5",
      selected: "claude-haiku-5.5",
    },
  },
  {
    name: "a selection the caller names (a -m) is the table judged: wired through it when it is ours and on this profile's route",
    config: text(
      directTable("claude-haiku-5.5") + directTable("gpt-4o-mini") + selection("claude-haiku-5.5"),
    ),
    env: ENV,
    selection: "gpt-4o-mini",
    status: { wired: true, defaultModel: "claude-haiku-5.5", selected: "gpt-4o-mini" },
  },
  {
    name: "a selection the caller names is judged by ITS table, whatever the default's does: re-pointed at another host it is wired, not matching",
    config: text(
      directTable("claude-haiku-5.5") +
        directTable("gpt-4o-mini").replace("https://copilot.example", "https://gateway.example") +
        selection("claude-haiku-5.5"),
    ),
    env: ENV,
    selection: "gpt-4o-mini",
    status: {
      providerMode: "direct",
      wired: true,
      selected: "gpt-4o-mini",
      baseUrl: "https://gateway.example",
      baseUrlMatches: false,
    },
  },
  {
    name: "a Direct table on another Copilot host than the slot's is wired, not matching",
    config: text(directTable("claude-haiku-5.5") + selection("claude-haiku-5.5")),
    env: ENV,
    expected: { port: 4141, directBaseUrl: "https://api.enterprise.example" },
    status: { providerMode: "direct", wired: true, baseUrlMatches: false },
  },
  {
    name: "with no slot pair to compare, any Copilot host matches",
    config: text(directTable("claude-haiku-5.5") + selection("claude-haiku-5.5")),
    env: ENV,
    expected: { port: 4141, directBaseUrl: null },
    status: { providerMode: "direct", baseUrlMatches: true },
  },
  {
    name: "a wired config with no rendering = wired, the credential none",
    config: text(directTable("claude-haiku-5.5") + selection("claude-haiku-5.5")),
    env: NO_ENV,
    status: { providerMode: "direct", wired: true, credential: "none", env: null },
  },
  {
    name: "proxy tables on the resolved port = proxy, matching",
    config: text(proxyTable("claude-haiku-5.5") + selection("claude-haiku-5.5")),
    env: ENV,
    status: {
      providerMode: "proxy",
      wired: true,
      baseUrl: "http://127.0.0.1:4141/v1",
      baseUrlMatches: true,
      integrationId: null,
    },
  },
  {
    name: "proxy tables on another port are still proxy, not matching",
    config: text(proxyTable("claude-haiku-5.5", 4242) + selection("claude-haiku-5.5")),
    env: ENV,
    status: { providerMode: "proxy", wired: true, baseUrlMatches: false },
  },
  {
    name: "the user may pick another of our models as the default: still wired",
    config: text(
      directTable("claude-haiku-5.5") + directTable("gpt-4o-mini") + selection("gpt-4o-mini"),
    ),
    env: ENV,
    status: { providerMode: "direct", wired: true, defaultModel: "gpt-4o-mini" },
  },
  {
    name: "no config = none, no picker",
    config: ABSENT,
    env: NO_ENV,
    status: {
      providerMode: "none",
      wired: false,
      credential: "none",
      models: [],
      defaultModel: null,
    },
  },
  {
    name: "a rendering beside no table of ours = none with a static credential (the empty picker)",
    config: text(THEIRS),
    env: ENV,
    status: { providerMode: "none", credential: "static", models: [] },
  },
  {
    name: "tables with no [models] default = none, the picker reported",
    config: text(directTable("claude-haiku-5.5")),
    env: ENV,
    status: { providerMode: "none", models: ["claude-haiku-5.5"], defaultModel: null },
  },
  {
    name: "a default naming the user's own model is other/custom, with our tables beside it",
    config: text(THEIRS + directTable("claude-haiku-5.5") + selection("grok-4.6")),
    env: ENV,
    status: {
      providerMode: "other",
      otherReason: "custom",
      models: ["claude-haiku-5.5"],
      defaultModel: "grok-4.6",
    },
  },
  {
    name: "a default of the user's beside NO table of ours is the empty picker (none, the credential static), the default reported",
    config: text(THEIRS + selection("grok-4.6")),
    env: ENV,
    status: { providerMode: "none", credential: "static", models: [], defaultModel: "grok-4.6" },
  },
  {
    name: "an explicit selection (a -m) naming a managed table needs no [models] default: wired through it, the default null",
    config: text(directTable("claude-haiku-5.5") + directTable("gpt-4o-mini")),
    env: ENV,
    selection: "gpt-4o-mini",
    status: { providerMode: "direct", wired: true, defaultModel: null, selected: "gpt-4o-mini" },
  },
  {
    name: "the global [models.extra_headers] Copilot-Integration-Id is read when the table carries none; the table's own wins",
    config: text(
      `${directTable("claude-haiku-5.5").replace('Copilot-Integration-Id = "vscode-chat"\n', "")}${directTable("gpt-4o-mini")}${selection("claude-haiku-5.5")}\n[models.extra_headers]\nCopilot-Integration-Id = "copilot-developer-cli"\n`,
    ),
    env: ENV,
    status: { wired: true, integrationId: "copilot-developer-cli" },
  },
  {
    name: "the table's own Copilot-Integration-Id wins over the global one",
    config: text(
      `${directTable("claude-haiku-5.5")}${selection("claude-haiku-5.5")}\n[models.extra_headers]\nCopilot-Integration-Id = "copilot-developer-cli"\n`,
    ),
    env: ENV,
    status: { wired: true, integrationId: "vscode-chat" },
  },
  {
    name: "a managed table carrying api_key is other/table: grok takes it ahead of our credential",
    config: text(directTable("claude-haiku-5.5", 'api_key = "k"') + selection("claude-haiku-5.5")),
    env: ENV,
    status: {
      providerMode: "other",
      otherReason: "table",
      issue: expect.stringContaining("api_key"),
    },
  },
  {
    name: "a managed table with no api_backend runs grok's default, chat_completions: wired",
    config: text(
      directTable("claude-haiku-5.5").replace('api_backend = "chat_completions"\n', "") +
        selection("claude-haiku-5.5"),
    ),
    env: ENV,
    status: { providerMode: "direct", wired: true },
  },
  {
    name: "a managed table carrying an Authorization header under extra_headers (any case) is other/table: grok sends it in place of our bearer",
    config: text(
      directTable("claude-haiku-5.5", "").replace(
        'Openai-Intent = "conversation-edits"',
        'Openai-Intent = "conversation-edits"\nauthorization = "Bearer other"',
      ) + selection("claude-haiku-5.5"),
    ),
    env: ENV,
    status: {
      providerMode: "other",
      otherReason: "table",
      issue: "carries authorization under extra_headers, which replaces the rendered credential",
    },
  },
  {
    name: "another credential-looking header (X-Api-Key) rides beside the bearer and keeps it: wired",
    config: text(
      directTable("claude-haiku-5.5", "").replace(
        'Openai-Intent = "conversation-edits"',
        'Openai-Intent = "conversation-edits"\nX-Api-Key = "k"',
      ) + selection("claude-haiku-5.5"),
    ),
    env: ENV,
    status: { providerMode: "direct", wired: true },
  },
  {
    name: "the global [models] extra_headers Authorization lies under every table: other/table naming it",
    config: text(
      `${directTable("claude-haiku-5.5")}${selection("claude-haiku-5.5")}\n[models.extra_headers]\nAuthorization = "Bearer WRONG"\n`,
    ),
    env: ENV,
    status: {
      providerMode: "other",
      otherReason: "table",
      issue: expect.stringContaining("[models] extra_headers Authorization"),
    },
  },
  {
    name: "a managed table mapping a credential header under env_http_headers is other/table too",
    config: text(
      `${directTable("claude-haiku-5.5")}[model."claude-haiku-5.5".env_http_headers]\nauthorization = "MY_VAR"\n\n${selection("claude-haiku-5.5")}`,
    ),
    env: ENV,
    status: {
      providerMode: "other",
      otherReason: "table",
      issue: expect.stringContaining("authorization under env_http_headers"),
    },
  },
  {
    name: "the selected id listed in [models] disabled_models is other/disabled: grok refuses the model",
    config: text(
      directTable("claude-haiku-5.5") +
        `${selection("claude-haiku-5.5")}disabled_models = ["claude-haiku-5.5"]\n`,
    ),
    env: ENV,
    status: { providerMode: "other", otherReason: "disabled", selected: "claude-haiku-5.5" },
  },
  {
    name: "a disabled_models glob is matched against the table's KEY: `fa*` disables [model.fast]",
    config: text(
      `${directTable("fast").replace('model = "fast"', 'model = "claude-haiku-5.5"')}${selection("fast")}disabled_models = ["gpt-*", "fa*"]\n`,
    ),
    env: ENV,
    status: { providerMode: "other", otherReason: "disabled", selected: "fast" },
  },
  {
    name: "a disabled_models glob is matched against the table's model ID too, `?` standing for one character",
    config: text(
      `${directTable("fast").replace('model = "fast"', 'model = "claude-haiku-5.5"')}${selection("fast")}disabled_models = ["claude-?aiku-*"]\n`,
    ),
    env: ENV,
    status: { providerMode: "other", otherReason: "disabled" },
  },
  {
    name: "a disabled_models glob that matches neither the key nor the id leaves the wiring",
    config: text(
      `${directTable("fast").replace('model = "fast"', 'model = "claude-haiku-5.5"')}${selection("fast")}disabled_models = ["gpt-*", "claude-haiku-5.5-mini", "fas"]\n`,
    ),
    env: ENV,
    status: { providerMode: "direct", wired: true },
  },
  {
    name: "a managed table on the responses backend is wired: grok posts <base_url>/responses, the route Copilot's responses-only models (grok-4.6) take",
    config: text(
      directTable("grok-4.6").replace('"chat_completions"', '"responses"') + selection("grok-4.6"),
    ),
    env: ENV,
    status: { providerMode: "direct", wired: true, selected: "grok-4.6", baseUrlMatches: true },
  },
  {
    name: "a managed table on a backend that is not ours (grok's messages) is other/table, the two of ours named",
    config: text(
      directTable("claude-haiku-5.5").replace('"chat_completions"', '"messages"') +
        selection("claude-haiku-5.5"),
    ),
    env: ENV,
    status: {
      providerMode: "other",
      otherReason: "table",
      issue: 'api_backend is "messages", not "chat_completions" or "responses"',
    },
  },
  {
    name: "a managed table whose base_url is neither a Copilot host nor the daemon is other/table, the URL named",
    config: text(
      directTable("claude-haiku-5.5").replace(
        "https://copilot.example",
        "https://gateway.example/v1",
      ) + selection("claude-haiku-5.5"),
    ),
    env: ENV,
    status: { providerMode: "other", otherReason: "table", baseUrl: "https://gateway.example/v1" },
  },
  {
    name: "a config that is not TOML is other/malformed, never none",
    config: text("[model.x\nbroken"),
    env: ENV,
    status: { providerMode: "other", otherReason: "malformed" },
  },
  {
    name: "a config that cannot be read is other/read-error, never none",
    config: UNREADABLE,
    env: ENV,
    status: { providerMode: "other", otherReason: "read-error" },
  },
  {
    name: "a rendering file that is not ours is other/env-malformed",
    config: text(directTable("claude-haiku-5.5") + selection("claude-haiku-5.5")),
    env: { kind: "malformed" },
    status: { providerMode: "other", otherReason: "env-malformed", models: ["claude-haiku-5.5"] },
  },
  {
    name: "a rendering file that cannot be read is other/env-read-error",
    config: text(directTable("claude-haiku-5.5") + selection("claude-haiku-5.5")),
    env: { kind: "unreadable" },
    status: { providerMode: "other", otherReason: "env-read-error" },
  },
];

test("inspectGrokWiring: the selection decides the arm over the managed tables, judged against the profile's route; a file that cannot be read is never none", () => {
  for (const row of ROWS) {
    const status = inspectGrokWiring(
      row.config,
      row.env,
      row.expected ?? EXPECTED,
      row.selection ?? null,
    );
    expect(status, row.name).toMatchObject(row.status);
  }
});

// A base_url can carry a credential in its query or its authority, in any shape; a report shows a
// destination by host and path alone, and anything a strict parse does not take prints as
// unparseable, so no raw base_url text reaches a line.
test("displayUrl prints an http(s) URL's origin and path alone, and anything else as <unparseable base_url>", () => {
  const rows: [string, string][] = [
    ["https://copilot.example", "https://copilot.example/"],
    ["http://127.0.0.1:4141/v1", "http://127.0.0.1:4141/v1"],
    ["https://copilot.example/v1?api-key=SECRET&v=2#f", "https://copilot.example/v1"],
    ["http://user:SECRET@host.example/v1", "http://host.example/v1"],
    ["//user:SECRET@host.example/v1?k=v", "<unparseable base_url>"],
    ["127.0.0.1:4141/v1?api-key=SECRET", "<unparseable base_url>"],
    ["user:SECRET@gateway.example/v1?k=v", "<unparseable base_url>"],
    ["not a url at all", "<unparseable base_url>"],
  ];
  for (const [url, shown] of rows) {
    expect(displayUrl(url), url).toBe(shown);
    expect(displayUrl(url), url).not.toContain("SECRET");
  }
});
