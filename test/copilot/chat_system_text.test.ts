// Copilot drops a system message sent as an array of text parts for the Claude models and keeps
// the same text as one string (measured against its /chat/completions; agy sends the array). What
// would drift silently: the joiner reaching a user or tool message (the `/skill` preload travels
// there and works as an array), touching a part that is not text, or splitting the order.
import { healedChatBody } from "../../src/copilot/chat_system_text.ts";
import { expect, test } from "../helpers/testing.ts";

/** The one-part array agy sends. */
const AGY_PROMPT = [{ type: "text", text: "You are Antigravity. Available skills: a, b" }];

/** `after` null: nothing to join, so a caller forwards the body it was given. */
const rows: { name: string; payload: unknown; after: unknown }[] = [
  {
    name: "agy's shape: one text part becomes the string",
    payload: {
      model: "claude-x",
      messages: [
        { role: "system", content: AGY_PROMPT },
        { role: "user", content: "hi" },
      ],
    },
    after: {
      model: "claude-x",
      messages: [
        { role: "system", content: "You are Antigravity. Available skills: a, b" },
        { role: "user", content: "hi" },
      ],
    },
  },
  {
    name: "several text parts join in order, and every system message is joined",
    payload: {
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: "first" },
            { type: "text", text: " second" },
          ],
        },
        { role: "assistant", content: "ok" },
        { role: "system", content: [{ type: "text", text: "third" }] },
      ],
    },
    after: {
      messages: [
        { role: "system", content: "first second" },
        { role: "assistant", content: "ok" },
        { role: "system", content: "third" },
      ],
    },
  },
  {
    name: "a user message's text parts, and a tool message's, stay arrays",
    payload: {
      messages: [
        { role: "user", content: [{ type: "text", text: "/skill" }] },
        { role: "tool", tool_call_id: "c", content: [{ type: "text", text: "out" }] },
      ],
    },
    after: null,
  },
  {
    name: "a system message with a part that is not text stays whole",
    payload: {
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: "see" },
            { type: "image_url", image_url: { url: "data:x" } },
          ],
        },
      ],
    },
    after: null,
  },
  {
    name: "a string system message is already the kept shape",
    payload: { messages: [{ role: "system", content: "plain" }] },
    after: null,
  },
];

test("every system message's text parts become one string and nothing else moves; a body with nothing to join is answered null", () => {
  for (const { name, payload, after } of rows) {
    expect({ name, healed: healedChatBody(JSON.stringify(payload)) }).toEqual({
      name,
      healed: after === null ? null : JSON.stringify(after),
    });
  }
});
