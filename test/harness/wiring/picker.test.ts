// The picker a harness renders is read from Copilot's catalog under THAT harness's identity
// (Copilot keys the catalog on the client), narrowed to the wires the harness posts, each entry
// on the first of them its endpoints list, with the name and context window each entry lists.
// Pinned here once for both harnesses that render one.

import { mock } from "bun:test";
import { CODEX_EXEC_USER_AGENT } from "../../../src/copilot/integration_identity.ts";
import { grokUserAgentFor } from "../../../src/harness/wiring/direct_user_agent.ts";
import {
  CHAT_WIRE,
  fetchPickerModels,
  type PickerModel,
  type PickerWire,
  pickerModels,
  proxyCatalogAccess,
  resolvePicker,
} from "../../../src/harness/wiring/picker.ts";
import { CI_NO_LIVE_LOOKUPS_ENV } from "../../../src/lib/os/live_lookups.ts";
import type { NonEmpty } from "../../../src/lib/text/json.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

function pickerEntry(
  id: string,
  endpoints: string[],
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    model_picker_enabled: true,
    model_picker_category: "lightweight",
    policy: { state: "enabled", terms: "" },
    capabilities: { type: "chat" },
    supported_endpoints: endpoints,
    ...over,
  };
}

/** A hand-written effort list in the shape of a catalog entry's `supports.reasoning_effort`. */
const GROK_EFFORTS: NonEmpty<string> = ["low", "medium", "high", "xhigh"];

/** Hand-written in Copilot's /models shape. */
const CATALOG = {
  data: [
    // Chat and messages with a name and limits, so its row carries a name and a context window.
    pickerEntry("claude-haiku-5.5", ["/v1/messages", "/chat/completions"], {
      name: "Claude Haiku 5.5",
      capabilities: { type: "chat", limits: { max_context_window_tokens: 200_000 } },
    }),
    // Responses-only with a ws variant to skip, an empty efforts list that says nothing.
    pickerEntry("gpt-6-sol", ["/responses", "ws:/responses"], {
      capabilities: { type: "chat", supports: { reasoning_effort: [] } },
    }),
    // Both routes, responses listed first, so the wire order decides and it lands on chat.
    pickerEntry("mai-code-2", ["/responses", "/chat/completions"]),
    // grok's built-in id as Copilot lists it, /responses alone, the one entry listing efforts.
    pickerEntry("grok-4.6", ["/responses"], {
      name: "Grok 4.6",
      capabilities: { type: "chat", supports: { reasoning_effort: GROK_EFFORTS } },
    }),
    // A pickable legacy id listing no endpoint, so no wire takes it.
    { id: "gpt-4o-pickable", model_picker_enabled: true, capabilities: { type: "chat" } },
    // A pickerless legacy id listing no endpoint: out on the flag, and on the wire as well.
    { id: "gpt-4o", model_picker_enabled: false, capabilities: { type: "chat" } },
    // A pickable embeddings model on its own route: out on the type, and on the wire as well.
    {
      id: "text-embedding-3-small",
      model_picker_enabled: true,
      capabilities: { type: "embeddings" },
      supported_endpoints: ["/embeddings"],
    },
  ],
};

/** Both wires, chat first, so a model serving both lands on chat whatever order its endpoints list. */
const BOTH_WIRES: readonly PickerWire[] = ["chat", "responses"];

// The rows the configured-picker case expects: a stored entry, two ids as the catalog lists them, the same two bare.

/** Stored with metadata of its own: stands in whenever the catalog does not list its id. */
const MINI: PickerModel = {
  id: "gpt-4o-mini",
  wire: "chat",
  name: "Mini",
  contextWindow: 1,
  reasoningEfforts: null,
  maxOutput: null,
};

/** As the catalog lists grok-4.6. */
const GROK_LISTED: PickerModel = {
  id: "grok-4.6",
  wire: "responses",
  name: "Grok 4.6",
  contextWindow: null,
  reasoningEfforts: GROK_EFFORTS,
  maxOutput: null,
};

/** As the catalog lists claude-haiku-5.5. */
const HAIKU_LISTED: PickerModel = {
  id: "claude-haiku-5.5",
  wire: "chat",
  name: "Claude Haiku 5.5",
  contextWindow: 200_000,
  reasoningEfforts: null,
  maxOutput: null,
};

/** grok-4.6 with no catalog answer and nothing stored. */
const GROK_BARE: PickerModel = {
  id: "grok-4.6",
  wire: "chat",
  name: null,
  contextWindow: null,
  reasoningEfforts: null,
  maxOutput: null,
};

/** claude-haiku-5.5 the same way. */
const HAIKU_BARE: PickerModel = { ...GROK_BARE, id: "claude-haiku-5.5" };

// What would drift silently: agy's picker gaining a responses-only id its gateway cannot post to,
// grok's losing them, a model serving both routes rendered on the responses wire (the harness's
// wire order decides, never the catalog's endpoint order), or an entry listing no endpoint at all
// (the shape of Copilot's legacy ids) rendered on a wire it never named.
test(
  "pickerModels keeps the pickable chat ids in catalog order, each on the first wire its endpoints " +
    "list (none listed: out), with the name, context window, and efforts the entry lists (an empty " +
    "list says nothing); the chat wire " +
    "alone is agy's picker; a body that is no catalog is refused",
  () => {
    const haiku = {
      id: "claude-haiku-5.5",
      name: "Claude Haiku 5.5",
      contextWindow: 200_000,
      reasoningEfforts: null,
      maxOutput: null,
    };
    expect(pickerModels(CATALOG, CHAT_WIRE)).toEqual([
      { ...haiku, wire: "chat" },
      {
        id: "mai-code-2",
        wire: "chat",
        name: null,
        contextWindow: null,
        reasoningEfforts: null,
        maxOutput: null,
      },
    ]);
    expect(pickerModels(CATALOG, BOTH_WIRES)).toEqual([
      { ...haiku, wire: "chat" },
      {
        id: "gpt-6-sol",
        wire: "responses",
        name: null,
        contextWindow: null,
        reasoningEfforts: null,
        maxOutput: null,
      },
      {
        id: "mai-code-2",
        wire: "chat",
        name: null,
        contextWindow: null,
        reasoningEfforts: null,
        maxOutput: null,
      },
      {
        id: "grok-4.6",
        wire: "responses",
        name: "Grok 4.6",
        contextWindow: null,
        reasoningEfforts: GROK_EFFORTS,
        maxOutput: null,
      },
    ]);
    expect(pickerModels({ data: [] }, BOTH_WIRES)).toEqual([]);
    expect(() => pickerModels({ models: [] }, CHAT_WIRE)).toThrow(/no data array/);
  },
);

// grok 1.0.106 sends `grok-shell/<version> (<os>; <arch>)` (the probe, 2026-12-09); the catalog it
// drew was measured under that full form, so the picker's fetch spells it the same way.
test("grokUserAgentFor spells grok's full native User-Agent: the version, then the platform and the arch as grok names them", () => {
  const rows: [string, string, string][] = [
    ["linux", "x64", "grok-shell/1.0.106 (linux; x86_64)"],
    ["darwin", "arm64", "grok-shell/1.0.106 (macos; aarch64)"],
    ["win32", "x64", "grok-shell/1.0.106 (windows; x86_64)"],
    ["freebsd", "ppc64", "grok-shell/1.0.106 (freebsd; ppc64)"],
  ];
  for (const [platform, arch, want] of rows) {
    expect(grokUserAgentFor("1.0.106", platform, arch), `${platform}/${arch}`).toBe(want);
  }
});

// What would drift silently: the catalog read under another client's identity (Copilot would
// list models the harness's own requests cannot address), a bare family where the harness sends
// a versioned User-Agent, or an empty route said without the pair it was read under (Copilot
// keys the catalog on it: the live run's 0 tables came from grok-shell with no id).
test("fetchPickerModels asks the slot's host under the harness's own versioned User-Agent with the slot's integration id, and names an HTTP failure and an empty route with the pair and the count", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (url: string, init?: RequestInit): Promise<Response> => {
    seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return Promise.resolve(Response.json(CATALOG));
  };
  const pair = { integrationId: "vscode-chat", apiBase: "https://copilot.example" };
  const fetched = await fetchPickerModels("grok", "gho_x", pair, BOTH_WIRES, fetchImpl);
  expect(fetched.map((m) => `${m.id}:${m.wire}`)).toEqual([
    "claude-haiku-5.5:chat",
    "gpt-6-sol:responses",
    "mai-code-2:chat",
    "grok-4.6:responses",
  ]);
  await fetchPickerModels("antigravity", "gho_x", pair, CHAT_WIRE, fetchImpl);
  expect(seen.map((request) => request.url)).toEqual([
    "https://copilot.example/models",
    "https://copilot.example/models",
  ]);
  expect(seen[0]?.headers).toEqual({
    authorization: "Bearer gho_x",
    "openai-intent": "conversation-edits",
    // grok's full form with the probed build's version under the live-lookup seam (no grok asked).
    "user-agent": grokUserAgentFor("1.0.106", process.platform, process.arch),
    "copilot-integration-id": "vscode-chat",
  });
  expect(seen[1]?.headers["user-agent"]).toBe("antigravity/cli");
  const denied = (): Promise<Response> =>
    Promise.resolve(new Response("", { status: 401, statusText: "Unauthorized" }));
  await expect(fetchPickerModels("grok", "gho_x", pair, BOTH_WIRES, denied)).rejects.toThrow(
    "GET https://copilot.example/models returned 401 Unauthorized",
  );
  // A catalog with nothing on the harness's wires names them: a messages-only id is on neither.
  const bare = (): Promise<Response> =>
    Promise.resolve(Response.json({ data: [pickerEntry("claude-next", ["/v1/messages"])] }));
  await expect(fetchPickerModels("grok", "gho_x", pair, BOTH_WIRES, bare)).rejects.toThrow(
    "https://copilot.example/models lists 0 chat-completions or responses models under grok-shell with vscode-chat (1 listed)",
  );
  const bareNoId = { integrationId: null, apiBase: "https://copilot.example" };
  await expect(
    fetchPickerModels("antigravity", "gho_x", bareNoId, CHAT_WIRE, bare),
  ).rejects.toThrow(
    "lists 0 chat-completions models under antigravity/cli with no integration id (1 listed)",
  );
});

// What would drift silently: the proxy route's picker fetched under the harness's own identity,
// listing models the daemon (which speaks to Copilot as codex_exec) cannot serve, or the Direct
// route fetched under the daemon's.
test("resolvePicker fetches as the client the access names: the daemon's codex_exec on the proxy route, the harness itself on Direct; proxyCatalogAccess names the daemon with the profile's stored pair", async () => {
  const restoreEnv = envSnapshot([CI_NO_LIVE_LOOKUPS_ENV]);
  const dir = isolateProxyHome("copilot-picker-");
  try {
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const agents: string[] = [];
    const fetchImpl = (_url: string, init?: RequestInit): Promise<Response> => {
      agents.push(new Headers(init?.headers).get("user-agent") ?? "");
      return Promise.resolve(Response.json(CATALOG));
    };
    const pair = { integrationId: "vscode-chat", apiBase: "https://copilot.example" };
    const policy = { configured: null, stored: [], refresh: true, fetchImpl, onFailure: () => {} };
    const viaDaemon = await resolvePicker({
      ...policy,
      access: () => Promise.resolve({ token: "gho_x", pair, client: "codex" }),
    });
    // A policy naming no wires is agy's: the chat wire alone.
    expect(viaDaemon.map((model) => model.id)).toEqual(["claude-haiku-5.5", "mai-code-2"]);
    await resolvePicker({
      ...policy,
      access: () => Promise.resolve({ token: "gho_x", pair, client: "grok" }),
    });
    expect(agents[0]?.startsWith(`${CODEX_EXEC_USER_AGENT}/`)).toBe(true);
    expect(agents[1]?.startsWith("grok-shell/")).toBe(true);

    // The key names the ids; the catalog gives each its wire, name, and limits on a refresh (a
    // responses-only id named before any table of it exists is no chat table), the stored entry
    // standing in for an id the catalog does not list or when the fetch fails (said), bare
    // otherwise; no refresh fetches nothing.
    const access = () => Promise.resolve({ token: "gho_x", pair, client: "grok" as const });
    const configured = {
      configured: ["grok-4.6", "gpt-4o-mini", "claude-haiku-5.5"],
      stored: [MINI],
      access,
      wires: BOTH_WIRES,
    };
    const onFailure = mock((_message: string): void => {});
    expect(await resolvePicker({ ...configured, refresh: true, fetchImpl, onFailure })).toEqual([
      GROK_LISTED,
      MINI,
      HAIKU_LISTED,
    ]);
    const failing = (): Promise<Response> => Promise.resolve(new Response("", { status: 503 }));
    expect(
      await resolvePicker({ ...configured, refresh: true, fetchImpl: failing, onFailure }),
    ).toEqual([GROK_BARE, MINI, HAIKU_BARE]);
    expect(onFailure.mock.calls).toEqual([["GET https://copilot.example/models returned 503 "]]);
    const before = agents.length;
    expect(await resolvePicker({ ...configured, refresh: false, fetchImpl, onFailure })).toEqual([
      GROK_BARE,
      MINI,
      HAIKU_BARE,
    ]);
    expect(agents.length).toBe(before);

    // The proxy access: the stored pair, the given token, the daemon as the client; no request.
    new CopilotEnvState().setProfileDirectPair(null, {
      integrationId: "vscode-chat",
      host: "https://copilot.example",
    });
    expect(await proxyCatalogAccess(null, "gho_x")()).toEqual({
      token: "gho_x",
      pair: { integrationId: "vscode-chat", apiBase: "https://copilot.example" },
      client: "codex",
    });
  } finally {
    restoreEnv();
    removeDir(dir);
  }
});
