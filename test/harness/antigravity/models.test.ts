// The picker agy shows is rendered by us because agy 1.5.25 discovers models through a path the
// Direct URL cannot serve. Pinned here: the catalog narrowing to the chat-completions route and
// the client identity the fetch runs under (agy's own User-Agent family: Copilot keys its catalog
// on it).
import {
  chatCompletionModels,
  fetchAntigravityModels,
} from "../../../src/harness/antigravity/models.ts";
import { expect, test } from "../../helpers/testing.ts";

function pickerEntry(id: string, category: string, endpoints: string[]): Record<string, unknown> {
  return {
    id,
    model_picker_enabled: true,
    model_picker_category: category,
    policy: { state: "enabled", terms: "" },
    capabilities: { type: "chat" },
    supported_endpoints: endpoints,
  };
}

/** Hand-written in Copilot's /models shape: chat-completions ids among responses-only ones, a pickerless legacy id, an embeddings model. */
const CATALOG = {
  data: [
    pickerEntry("claude-haiku-5.5", "lightweight", ["/v1/messages", "/chat/completions"]),
    pickerEntry("gpt-6-sol", "powerful", ["/responses", "ws:/responses"]),
    pickerEntry("mai-code-2", "powerful", ["/chat/completions", "/responses"]),
    { id: "gpt-4o", model_picker_enabled: false, capabilities: { type: "chat" } },
    {
      id: "text-embedding-3-small",
      model_picker_enabled: true,
      capabilities: { type: "embeddings" },
      supported_endpoints: ["/embeddings"],
    },
  ],
};

test("chatCompletionModels keeps the pickable chat ids serving /chat/completions, in catalog order, and refuses a body that is no catalog", () => {
  expect(chatCompletionModels(CATALOG)).toEqual(["claude-haiku-5.5", "mai-code-2"]);
  expect(chatCompletionModels({ data: [] })).toEqual([]);
  expect(() => chatCompletionModels({ models: [] })).toThrow(/no data array/);
});

test("fetchAntigravityModels asks the slot's host under agy's User-Agent family with the slot's integration id, and names an HTTP failure", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (url: string, init?: RequestInit): Promise<Response> => {
    seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return Promise.resolve(Response.json(CATALOG));
  };
  const pair = { integrationId: "vscode-chat", apiBase: "https://api.githubcopilot.com" };
  expect(await fetchAntigravityModels("gho_x", pair, fetchImpl)).toEqual([
    "claude-haiku-5.5",
    "mai-code-2",
  ]);
  expect(seen).toEqual([
    {
      url: "https://api.githubcopilot.com/models",
      headers: {
        authorization: "Bearer gho_x",
        "openai-intent": "conversation-edits",
        // agy's own family: Copilot serves it the catalog agy's requests may address.
        "user-agent": "antigravity/cli",
        "copilot-integration-id": "vscode-chat",
      },
    },
  ]);
  const denied = (): Promise<Response> =>
    Promise.resolve(new Response("", { status: 401, statusText: "Unauthorized" }));
  await expect(fetchAntigravityModels("gho_x", pair, denied)).rejects.toThrow(
    "GET https://api.githubcopilot.com/models returned 401 Unauthorized",
  );
});
