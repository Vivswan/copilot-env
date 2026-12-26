// The daemon hands a client's /v1/chat/completions messages to Copilot's /chat/completions as
// they came (copilot-api's createChatCompletions serializes the payload whole), so agy's one-part
// system message reaches Copilot in the shape it drops for the Claude models
// (src/copilot/chat_system_text.ts). One fetch wrap heals the body where the bytes leave the
// process, for the Copilot API hosts alone: the daemon's other providers take the shape as sent
// (copilot-api builds text arrays with cache markers for them).
//   a POST to a Copilot host's /chat/completions with a string body -> system text parts joined
//   anything else                                                   -> untouched
// Loaded for every daemon (src/proxy/spawn.ts), after client_headers_preload.ts, whose host test
// it shares. Relies on copilot-api reaching Copilot through `globalThis.fetch`
// (fetchUpstreamWithLifecycle) with a string `init.body`, whose length fetch measures itself.
import { CHAT_COMPLETIONS_PATH, healedChatBody } from "../../copilot/chat_system_text.ts";
import { DAEMON_COPILOT_HOST_ENV } from "../daemon/daemon_env.ts";
import { isCopilotApiHost } from "./client_headers_preload.ts";

const configuredHost = process.env[DAEMON_COPILOT_HOST_ENV]?.trim() || null;

/** Whether the fetch is a POST to a Copilot host's chat-completions path: `init`'s method, else a
 *  Request's own, else GET. */
function isCopilotChatPost(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): boolean {
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method.toUpperCase() !== "POST") return false;
  const url = input instanceof Request ? input.url : String(input);
  if (!isCopilotApiHost(url, configuredHost)) return false;
  return new URL(url).pathname.endsWith(CHAT_COMPLETIONS_PATH);
}

const originalFetch = globalThis.fetch;
const wrapped = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> => {
  const body = init?.body;
  const healed =
    typeof body === "string" && isCopilotChatPost(input, init) ? healedChatBody(body) : null;
  return healed === null
    ? originalFetch(input, init)
    : originalFetch(input, { ...init, body: healed });
};
globalThis.fetch = wrapped as typeof fetch;
