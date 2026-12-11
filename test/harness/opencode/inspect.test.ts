// The inspector is the inverse of the writer: `agent health`, `check --opencode`, the route
// decision, the `oc` start, and the live start share it, so each arm is pinned once over
// hand-written files. What would drift silently: a file we could not read classifying as "none"
// (which lets a live prompt answer through another provider), a `model` the user pointed at
// another provider reading as wired, an entry OpenCode would not route through our credential (a
// literal apiKey, a package outside the three wires, a foreign Authorization, a messages model on
// Direct without the bearer Copilot's Messages route takes) reading as wired, a model posting to
// another host reading as this profile's route, or a key file's absence hiding behind a wired
// config. A row's `selection` is the caller's effective id (a `-m copilot-env/<id>`); absent, the
// file's `model` is the one judged. The key path is spelled as the suite's platform spells it; the
// reference as the writer spells it, absolute with forward slashes.

import { resolve, sep } from "node:path";
import {
  inspectOpencodeWiring,
  OPENCODE_PACKAGES,
  type OpencodeRouteExpectation,
  type OpencodeWiringStatus,
} from "../../../src/harness/opencode/inspect.ts";
import type { OpencodeKeyRead } from "../../../src/harness/opencode/key.ts";
import type { TextReadResult } from "../../../src/lib/fs/facade.ts";
import { expect, test } from "../../helpers/testing.ts";

const HOST = "https://copilot.example";

const KEY_PATH = resolve("/home/user/.local/share/copilot-env/opencode/work.key");

const KEY_REF = `{file:${KEY_PATH.split(sep).join("/")}}`;

const BEARER = `Bearer ${KEY_REF}`;

const text = (doc: Record<string, unknown>): TextReadResult => ({
  kind: "text",
  text: JSON.stringify(doc),
});

const ABSENT: TextReadResult = { kind: "absent" };

const UNREADABLE: TextReadResult = { kind: "unreadable", error: "EACCES" };

const KEY: OpencodeKeyRead = { kind: "key", token: "gho_x" };

const NO_KEY: OpencodeKeyRead = { kind: "absent" };

const EXPECTED: OpencodeRouteExpectation = { port: 4141, directBaseUrl: HOST };

/** The managed entry as the writer renders it on Direct, by hand: a messages model with the
 *  `/v1` base and the bearer, a responses model, a chat model; `over` replaces entry keys. */
function directEntry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "GitHub Copilot (copilot-env)",
    package: OPENCODE_PACKAGES.chat,
    settings: { baseURL: HOST, apiKey: KEY_REF },
    headers: { "Openai-Intent": "conversation-edits", "Copilot-Integration-Id": "vscode-chat" },
    models: {
      "claude-haiku-5.5": {
        name: "Claude Haiku 5.5",
        package: OPENCODE_PACKAGES.messages,
        settings: { baseURL: `${HOST}/v1` },
        headers: { Authorization: BEARER },
        limit: { context: 200000, output: 32000 },
      },
      "gpt-6-luna": { package: OPENCODE_PACKAGES.responses },
      "gpt-4o-mini": {},
    },
    ...over,
  };
}

/** The same entry on the proxy: the daemon's `/v1` base, no headers, the models without a base. */
function proxyEntry(port = 4141): Record<string, unknown> {
  return {
    name: "GitHub Copilot (copilot-env)",
    package: OPENCODE_PACKAGES.chat,
    settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: KEY_REF },
    models: {
      "claude-haiku-5.5": { package: OPENCODE_PACKAGES.messages },
      "gpt-6-luna": { package: OPENCODE_PACKAGES.responses },
      "gpt-4o-mini": {},
    },
  };
}

/** The user's own provider beside ours. */
const THEIRS = {
  anthropic: { settings: { apiKey: "sk-ant-example" }, models: { "claude-x": {} } },
};

function config(
  entry: Record<string, unknown> | null,
  model?: unknown,
  extra: Record<string, unknown> = {},
): TextReadResult {
  const providers: Record<string, unknown> = { ...THEIRS };
  if (entry !== null) providers["copilot-env"] = entry;
  const doc: Record<string, unknown> = { providers, ...extra };
  if (model !== undefined) doc.model = model;
  return text(doc);
}

/** A model entry of the Direct fixture changed in place. */
function withModel(id: string, model: Record<string, unknown>): Record<string, unknown> {
  const entry = directEntry();
  const models = entry.models as Record<string, unknown>;
  return { ...entry, models: { ...models, [id]: model } };
}

interface Row {
  name: string;
  config: TextReadResult;
  key?: OpencodeKeyRead;
  expected?: OpencodeRouteExpectation;
  selection?: string;
  variant?: string;
  status: Partial<OpencodeWiringStatus>;
}

const ROWS: Row[] = [
  {
    name: "a Direct entry with `model` on ours = direct through the messages model's own /v1 base, the picker in file order, the headers' id read, the slot's host matched",
    config: config(directEntry(), "copilot-env/claude-haiku-5.5"),
    status: {
      providerMode: "direct",
      wired: true,
      credential: "static",
      baseUrl: `${HOST}/v1`,
      baseUrlMatches: true,
      integrationId: "vscode-chat",
      models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-4o-mini"],
      defaultModel: "copilot-env/claude-haiku-5.5",
      selected: "claude-haiku-5.5",
      token: "gho_x",
    },
  },
  {
    name: "a `#variant` on the selection is dropped: the model is the one judged",
    config: config(directEntry(), "copilot-env/claude-haiku-5.5#high"),
    status: { wired: true, selected: "claude-haiku-5.5" },
  },
  {
    name: "a selection the caller names (a -m) is the model judged: the chat model posts to the bare host",
    config: config(directEntry(), "copilot-env/claude-haiku-5.5"),
    selection: "gpt-4o-mini",
    status: { wired: true, baseUrl: HOST, baseUrlMatches: true, selected: "gpt-4o-mini" },
  },
  {
    name: "a chat model carrying the /v1 base is wired, not matching: Copilot serves the OpenAI wires at the root",
    config: config(
      withModel("gpt-4o-mini", { settings: { baseURL: `${HOST}/v1` } }),
      "copilot-env/gpt-4o-mini",
    ),
    status: { providerMode: "direct", wired: true, baseUrlMatches: false },
  },
  {
    name: "a messages model on Direct without the managed bearer is other/entry: Copilot's Messages route refuses x-api-key",
    config: config(
      withModel("claude-haiku-5.5", {
        package: OPENCODE_PACKAGES.messages,
        settings: { baseURL: `${HOST}/v1` },
      }),
      "copilot-env/claude-haiku-5.5",
    ),
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("without the managed Authorization header"),
    },
  },
  {
    name: "a Direct entry on another Copilot host than the slot's is wired, not matching",
    config: config(directEntry(), "copilot-env/gpt-4o-mini"),
    expected: { port: 4141, directBaseUrl: "https://api.enterprise.example" },
    status: { providerMode: "direct", wired: true, baseUrlMatches: false },
  },
  {
    name: "with no slot pair to compare, any Copilot host matches",
    config: config(directEntry(), "copilot-env/gpt-4o-mini"),
    expected: { port: 4141, directBaseUrl: null },
    status: { providerMode: "direct", baseUrlMatches: true },
  },
  {
    name: "a wired config with no key file = wired, the credential none",
    config: config(directEntry(), "copilot-env/gpt-4o-mini"),
    key: NO_KEY,
    status: { providerMode: "direct", wired: true, credential: "none", token: null },
  },
  {
    name: "a proxy entry on the resolved port = proxy, matching, every wire under the daemon's /v1 base",
    config: config(proxyEntry(), "copilot-env/claude-haiku-5.5"),
    status: {
      providerMode: "proxy",
      wired: true,
      baseUrl: "http://127.0.0.1:4141/v1",
      baseUrlMatches: true,
      integrationId: null,
    },
  },
  {
    name: "a proxy entry on another port is still proxy, not matching",
    config: config(proxyEntry(4242), "copilot-env/gpt-4o-mini"),
    status: { providerMode: "proxy", wired: true, baseUrlMatches: false },
  },
  {
    name: "the user may pick another of our models as the selection: still wired through it",
    config: config(directEntry(), "copilot-env/gpt-6-luna"),
    status: { providerMode: "direct", wired: true, selected: "gpt-6-luna", baseUrl: HOST },
  },
  {
    name: "no config = none, no picker",
    config: ABSENT,
    key: NO_KEY,
    status: {
      providerMode: "none",
      wired: false,
      credential: "none",
      models: [],
      defaultModel: null,
    },
  },
  {
    name: "a key file beside no entry of ours = none with a static credential (the empty picker)",
    config: config(null),
    status: { providerMode: "none", credential: "static", models: [] },
  },
  {
    name: "an entry with no `model` = none, the picker reported",
    config: config(directEntry()),
    status: {
      providerMode: "none",
      models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-4o-mini"],
      defaultModel: null,
    },
  },
  {
    name: "a `model` string naming another provider is other/custom, with our entry beside it",
    config: config(directEntry(), "anthropic/claude-x"),
    status: {
      providerMode: "other",
      otherReason: "custom",
      models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-4o-mini"],
      defaultModel: "anthropic/claude-x",
    },
  },
  {
    name: "a `model` of the user's beside NO entry of ours is the empty picker (none, the credential static), the selection reported",
    config: config(null, "anthropic/claude-x"),
    status: {
      providerMode: "none",
      credential: "static",
      models: [],
      defaultModel: "anthropic/claude-x",
    },
  },
  {
    name: "the object form of `model` is the user's and starts: the entry's first model is judged, the value reported",
    config: config(directEntry(), { providerID: "anthropic", model: "claude-x" }),
    status: {
      providerMode: "direct",
      wired: true,
      selected: "claude-haiku-5.5",
      defaultModel: '{"providerID":"anthropic","model":"claude-x"}',
    },
  },
  {
    name: "an `{env:}` reference as `model` is the user's and starts the same way",
    config: config(directEntry(), "{env:OPENCODE_MODEL}"),
    status: {
      providerMode: "direct",
      wired: true,
      selected: "claude-haiku-5.5",
      defaultModel: '"{env:OPENCODE_MODEL}"',
    },
  },
  {
    name: "a `model` naming ours with an id the entry does not list is other/unlisted",
    config: config(directEntry(), "copilot-env/gone"),
    status: { providerMode: "other", otherReason: "unlisted", defaultModel: "copilot-env/gone" },
  },
  {
    name: "an explicit selection (a -m) naming a listed model needs no `model` key: wired through it, the file's selection null",
    config: config(directEntry()),
    selection: "gpt-6-luna",
    status: { providerMode: "direct", wired: true, defaultModel: null, selected: "gpt-6-luna" },
  },
  {
    name: "a literal settings.apiKey in the entry is other/entry: OpenCode sends it, not the key file",
    config: config(
      directEntry({ settings: { baseURL: HOST, apiKey: "ghu_literal" } }),
      "copilot-env/gpt-4o-mini",
    ),
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("not the key file copilot-env renders"),
    },
  },
  {
    name: "a settings.apiKey naming another file is other/entry, both files named",
    config: config(
      directEntry({ settings: { baseURL: HOST, apiKey: "{file:/home/user/other.key}" } }),
      "copilot-env/gpt-4o-mini",
    ),
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("/home/user/other.key"),
    },
  },
  {
    name: "an Authorization header of the user's under the entry is other/entry; the managed bearer on a messages model is not",
    config: config(
      directEntry({
        headers: { "Openai-Intent": "conversation-edits", authorization: "Bearer other" },
      }),
      "copilot-env/gpt-4o-mini",
    ),
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("carries authorization under headers"),
    },
  },
  {
    name: "the managed bearer under the entry's own headers is not foreign (the same credential every route takes): wired",
    config: config(
      directEntry({ headers: { "Openai-Intent": "conversation-edits", Authorization: BEARER } }),
      "copilot-env/gpt-4o-mini",
    ),
    status: { providerMode: "direct", wired: true },
  },
  {
    name: "the root `model`'s `#<variant>` is discarded, as OpenCode discards it for its default: a foreign variant does not refuse the start",
    config: config(
      withModel("claude-haiku-5.5", {
        package: OPENCODE_PACKAGES.messages,
        settings: { baseURL: `${HOST}/v1` },
        headers: { Authorization: BEARER },
        variants: [{ id: "fast", headers: { Authorization: "Bearer other" } }],
      }),
      "copilot-env/claude-haiku-5.5#fast",
    ),
    status: { providerMode: "direct", wired: true, selected: "claude-haiku-5.5" },
  },
  {
    name: "an explicit `-m copilot-env/<id>#<variant>` merges the variant in, as OpenCode does: its foreign bearer wins the merge and is other/entry",
    config: config(
      withModel("claude-haiku-5.5", {
        package: OPENCODE_PACKAGES.messages,
        settings: { baseURL: `${HOST}/v1` },
        headers: { Authorization: BEARER },
        variants: [{ id: "fast", headers: { Authorization: "Bearer other" } }],
      }),
      "copilot-env/claude-haiku-5.5",
    ),
    selection: "claude-haiku-5.5",
    variant: "fast",
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("carries Authorization under headers"),
    },
  },
  {
    name: "the selected variant's own base URL is the route judged: one off Copilot and the daemon is other/entry",
    config: config(
      withModel("gpt-4o-mini", {
        variants: [{ id: "fast", settings: { baseURL: "https://gateway.example/api/v2" } }],
      }),
      "copilot-env/gpt-4o-mini",
    ),
    selection: "gpt-4o-mini",
    variant: "fast",
    status: {
      providerMode: "other",
      otherReason: "entry",
      baseUrl: "https://gateway.example/api/v2",
      issue: expect.stringContaining("neither a Copilot host nor the daemon"),
    },
  },
  {
    name: "repeated variant ids merge settings and headers key by key in array order, as OpenCode folds them: a later row's other keys leave the earlier row's base and bearer standing, and both are judged",
    config: config(
      withModel("gpt-4o-mini", {
        variants: [
          {
            id: "fast",
            settings: { baseURL: "https://gateway.example/api/v2" },
            headers: { Authorization: "Bearer other" },
          },
          { id: "fast", settings: { temperature: 0.2 }, headers: { "X-Request-Tags": "team" } },
        ],
      }),
      "copilot-env/gpt-4o-mini",
    ),
    selection: "gpt-4o-mini",
    variant: "fast",
    status: {
      providerMode: "other",
      otherReason: "entry",
      baseUrl: "https://gateway.example/api/v2",
      issue: expect.stringContaining("carries Authorization under headers"),
    },
  },
  {
    name: "`#default` selects the base model: a configured variant named default is never applied, so its foreign bearer is not judged",
    config: config(
      withModel("gpt-4o-mini", {
        variants: [{ id: "default", headers: { Authorization: "Bearer other" } }],
      }),
      "copilot-env/gpt-4o-mini",
    ),
    selection: "gpt-4o-mini",
    variant: "default",
    status: { providerMode: "direct", wired: true },
  },
  {
    name: "the selected variant's own credential setting is other/entry: OpenCode merges it over the model's and the entry's",
    config: config(
      withModel("gpt-4o-mini", { variants: [{ id: "fast", settings: { apiKey: "literal" } }] }),
      "copilot-env/gpt-4o-mini",
    ),
    selection: "gpt-4o-mini",
    variant: "fast",
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("not the key file copilot-env renders"),
    },
  },
  {
    name: "repeated variant rows merge headers by lowercased name: a later row's `authorization` replaces an earlier row's managed `Authorization`, so the foreign bearer is what OpenCode sends",
    config: config(
      withModel("claude-haiku-5.5", {
        package: OPENCODE_PACKAGES.messages,
        settings: { baseURL: `${HOST}/v1` },
        variants: [
          { id: "fast", headers: { Authorization: BEARER } },
          { id: "fast", headers: { authorization: "Bearer other" } },
        ],
      }),
      "copilot-env/claude-haiku-5.5",
    ),
    selection: "claude-haiku-5.5",
    variant: "fast",
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("carries authorization under headers"),
    },
  },
  {
    name: "three variant rows in mixed case: a later row's `Authorization` restores the managed bearer over a middle row's foreign `authorization`, so the selection is wired",
    config: config(
      withModel("claude-haiku-5.5", {
        package: OPENCODE_PACKAGES.messages,
        settings: { baseURL: `${HOST}/v1` },
        variants: [
          { id: "fast", headers: { Authorization: BEARER } },
          { id: "fast", headers: { authorization: "Bearer other" } },
          { id: "fast", headers: { Authorization: BEARER } },
        ],
      }),
      "copilot-env/claude-haiku-5.5",
    ),
    selection: "claude-haiku-5.5",
    variant: "fast",
    status: { providerMode: "direct", wired: true },
  },
  {
    name: "the identity reported is the Copilot-Integration-Id winning the merge: a model's own spelling overrides the entry's",
    config: config(
      directEntry({
        headers: {
          "Openai-Intent": "conversation-edits",
          "Copilot-Integration-Id": "copilot-developer-cli",
        },
        models: { "gpt-4o-mini": { headers: { "copilot-integration-id": "vscode-chat" } } },
      }),
      "copilot-env/gpt-4o-mini",
    ),
    status: { providerMode: "direct", wired: true, integrationId: "vscode-chat" },
  },
  {
    name: "the managed bearer inherited from the entry satisfies the messages route: the effective headers decide, not the model's own",
    config: config(
      directEntry({
        headers: {
          "Openai-Intent": "conversation-edits",
          "Copilot-Integration-Id": "vscode-chat",
          Authorization: BEARER,
        },
        models: {
          "claude-haiku-5.5": {
            package: OPENCODE_PACKAGES.messages,
            settings: { baseURL: `${HOST}/v1` },
          },
        },
      }),
      "copilot-env/claude-haiku-5.5",
    ),
    status: { providerMode: "direct", wired: true, baseUrlMatches: true },
  },
  {
    name: "an X-Api-Key of the user's under the entry is other/entry too: the daemon and Copilot read it ahead of the rendered credential",
    config: config(
      directEntry({ headers: { "Openai-Intent": "conversation-edits", "X-Api-Key": "k" } }),
      "copilot-env/gpt-4o-mini",
    ),
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("carries X-Api-Key under headers"),
    },
  },
  {
    name: "a second spelling of Authorization beside the managed bearer on a messages model is other/entry: OpenCode's merge would send that one",
    config: config(
      withModel("claude-haiku-5.5", {
        package: OPENCODE_PACKAGES.messages,
        settings: { baseURL: `${HOST}/v1` },
        headers: { Authorization: BEARER, authorization: "Bearer other" },
      }),
      "copilot-env/claude-haiku-5.5",
    ),
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("carries authorization under headers"),
    },
  },
  {
    name: "a model on a package outside the three wires is other/entry, the three named",
    config: config(
      withModel("gpt-4o-mini", { package: "@acme/opencode-provider" }),
      "copilot-env/gpt-4o-mini",
    ),
    status: {
      providerMode: "other",
      otherReason: "entry",
      issue: expect.stringContaining("@opencode/ai/providers/anthropic"),
    },
  },
  {
    name: "an entry whose baseURL is neither a Copilot host nor the daemon is other/entry, the URL named",
    config: config(
      directEntry({ settings: { baseURL: "https://gateway.example/api/v2", apiKey: KEY_REF } }),
      "copilot-env/gpt-4o-mini",
    ),
    status: {
      providerMode: "other",
      otherReason: "entry",
      baseUrl: "https://gateway.example/api/v2",
    },
  },
  {
    name: "a config that is not JSON (a JSONC comment) is other/malformed, never none",
    config: { kind: "text", text: '{ // mine\n "model": "copilot-env/gpt-4o-mini" }' },
    status: { providerMode: "other", otherReason: "malformed" },
  },
  {
    name: "a config that cannot be read is other/read-error, never none",
    config: UNREADABLE,
    status: { providerMode: "other", otherReason: "read-error" },
  },
  {
    name: "a key file that holds no one-line value is other/key-malformed",
    config: config(directEntry(), "copilot-env/gpt-4o-mini"),
    key: { kind: "malformed" },
    status: {
      providerMode: "other",
      otherReason: "key-malformed",
      models: ["claude-haiku-5.5", "gpt-6-luna", "gpt-4o-mini"],
    },
  },
  {
    name: "a key file that cannot be read is other/key-read-error",
    config: config(directEntry(), "copilot-env/gpt-4o-mini"),
    key: { kind: "unreadable" },
    status: { providerMode: "other", otherReason: "key-read-error" },
  },
];

test("inspectOpencodeWiring: the selection decides the arm over the managed entry, judged against the profile's route; a file that cannot be read is never none", () => {
  for (const row of ROWS) {
    const status = inspectOpencodeWiring(
      row.config,
      row.key ?? KEY,
      KEY_PATH,
      row.expected ?? EXPECTED,
      row.selection ?? null,
      row.variant ?? null,
    );
    expect(status, row.name).toMatchObject(row.status);
  }
});
