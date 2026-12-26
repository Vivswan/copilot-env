import { join } from "node:path";
import { runWithPreload } from "../../helpers/fakes/daemon.ts";
import { freePort } from "../../helpers/net.ts";
import { CHILD_VALUES, childValuesEnv, ROOT } from "../../helpers/run.ts";
import { expect, test } from "../../helpers/testing.ts";

// The shim wraps globalThis.fetch for the Copilot API hosts, so it is exercised as a real
// `--preload` subprocess under the running bun, the way launchDaemon loads it, against two loopback
// servers: the one the daemon's host pin names, and another that stands for a provider of the
// daemon's own. What would drift silently: a request the wrap must not touch arriving rewritten
// (another path, a GET, a body that is not JSON, a user message's parts, or any body bound for the
// other provider, whose text arrays carry cache markers copilot-api built).

/** The shim under test, loaded by path as launchDaemon loads it. */
const SHIM = join(ROOT, "src", "proxy", "preload", "chat_system_text_preload.ts");

/** The daemon's host pin, as the spawn names it. */
const HOST_ENV = "COPILOT_ENV_DAEMON_COPILOT_HOST";

/** The one-part array agy sends. */
const SYSTEM_PARTS = [{ type: "text", text: "You are Antigravity. Available skills: a" }];

/** The requests the child sends: which server, method, path, and body as a string (null for none). */
const REQUESTS: Record<
  string,
  { to: "copilot" | "other"; method: string; path: string; body: string | null }
> = {
  "array-system": {
    to: "copilot",
    method: "POST",
    path: "/chat/completions",
    body: JSON.stringify({
      model: "claude-x",
      messages: [
        { role: "system", content: SYSTEM_PARTS },
        { role: "user", content: "hi" },
      ],
    }),
  },
  "string-system": {
    to: "copilot",
    method: "POST",
    path: "/chat/completions",
    body: JSON.stringify({ messages: [{ role: "system", content: "plain" }] }),
  },
  "user-parts": {
    to: "copilot",
    method: "POST",
    path: "/chat/completions",
    body: JSON.stringify({ messages: [{ role: "user", content: SYSTEM_PARTS }] }),
  },
  "other-path": {
    to: "copilot",
    method: "POST",
    path: "/responses",
    body: JSON.stringify({ messages: [{ role: "system", content: SYSTEM_PARTS }] }),
  },
  "not-json": { to: "copilot", method: "POST", path: "/chat/completions", body: "not json" },
  get: { to: "copilot", method: "GET", path: "/chat/completions", body: null },
  "other-provider": {
    to: "other",
    method: "POST",
    path: "/v1/chat/completions",
    body: JSON.stringify({
      messages: [
        { role: "system", content: [{ ...SYSTEM_PARTS[0], cache_control: { type: "ephemeral" } }] },
      ],
    }),
  },
};

/** What each server saw for each named request, printed by the child as one JSON line. The
 *  Copilot stand-in binds the port the host pin names, since the shim reads the pin at load. */
async function runPreloaded(): Promise<Record<string, unknown>> {
  const copilotPort = await freePort();
  const source = [
    `const { requests, copilotPort } = ${CHILD_VALUES};`,
    "const echo = async (req) => Response.json({ method: req.method, path: new URL(req.url).pathname, body: await req.text() });",
    "const copilot = Bun.serve({ port: copilotPort, hostname: '127.0.0.1', fetch: echo });",
    "const other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: echo });",
    "const seen = {};",
    "for (const [name, { to, method, path, body }] of Object.entries(requests)) {",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: JavaScript source for the child process; its template runs there
    "  const origin = to === 'copilot' ? `http://127.0.0.1:${copilot.port}` : `http://127.0.0.1:${other.port}`;",
    "  const res = await fetch(origin + path, { method, headers: { 'content-type': 'application/json' }, ...(body === null ? {} : { body }) });",
    "  seen[name] = { to, ...(await res.json()) };",
    "}",
    "console.log(JSON.stringify(seen));",
    "await copilot.stop();",
    "await other.stop();",
  ].join("\n");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...childValuesEnv({ requests: REQUESTS, copilotPort }),
    [HOST_ENV]: `http://127.0.0.1:${copilotPort}`,
    // Both spellings: Bun reads the lowercase one first, and a runner may export either.
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  return JSON.parse(runWithPreload(SHIM, source, { env })) as Record<string, unknown>;
}

test("only a POST to the Copilot host's /chat/completions with system text parts arrives rewritten", async () => {
  const healed = JSON.stringify({
    model: "claude-x",
    messages: [
      { role: "system", content: SYSTEM_PARTS[0]?.text },
      { role: "user", content: "hi" },
    ],
  });
  const asSent = (name: string): unknown => {
    const { to, method, path, body } = REQUESTS[name] as (typeof REQUESTS)[string];
    return { to, method, path, body: body ?? "" };
  };
  expect(await runPreloaded()).toEqual({
    "array-system": { to: "copilot", method: "POST", path: "/chat/completions", body: healed },
    "string-system": asSent("string-system"),
    "user-parts": asSent("user-parts"),
    "other-path": asSent("other-path"),
    "not-json": asSent("not-json"),
    get: asSent("get"),
    "other-provider": asSent("other-provider"),
  });
});
