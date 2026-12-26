// Copilot's /chat/completions keeps a system message whose content is one string and drops the
// same text sent as an array of text parts, for the Claude models (Gemini keeps both). agy sends
// its whole system prompt as the one-part array, so its Claude sessions ran without it. Both
// routes to Copilot heal the body here: the Direct relay (direct_chat_relay.ts) and the daemon's
// shim (src/proxy/preload/chat_system_text_preload.ts).
import * as v from "valibot";
import { isRecord, parseJsonRecord } from "../lib/text/json.ts";

/** Copilot's chat route, the one path the heal applies to (the smoke's WIRE_PATHS.chat spells the
 *  same route; this owner keeps the daemon's shim off that module's closure). */
export const CHAT_COMPLETIONS_PATH = "/chat/completions";

/** The one content shape joined: text parts alone, in order. */
const TEXT_PARTS = v.array(v.object({ type: v.literal("text"), text: v.string() }));

/** Joins every system message's text parts into one string, in order, in place; true when a
 *  message changed. A string content, a part that is not text, and every other role stay. */
function flattenSystemText(payload: Record<string, unknown>): boolean {
  if (!Array.isArray(payload.messages)) return false;
  let changed = false;
  for (const message of payload.messages) {
    if (!isRecord(message) || message.role !== "system") continue;
    if (!v.is(TEXT_PARTS, message.content)) continue;
    message.content = message.content.map((part) => part.text).join("");
    changed = true;
  }
  return changed;
}

/** The chat-completions body `text` with its system text parts joined, or null when there is
 *  nothing to join (a string system message, other roles alone, a body that is not a JSON
 *  object), so a caller forwards the bytes it was given. */
export function healedChatBody(text: string): string | null {
  const payload = parseJsonRecord(text);
  if (payload === null) return null;
  return flattenSystemText(payload) ? JSON.stringify(payload) : null;
}
