// The relay is what `ag` puts between agy and Copilot on Direct, so its contract is pinned against
// a loopback stand-in for the host: the /v1 strip, the client's own headers reaching the host, the
// system text parts joined on the chat path and nothing else rewritten, a streamed answer arriving
// frame by frame before the host finished, an unreachable host answered as a 502 the client can
// read, and the Copilot hop taking the forward proxy agy would have used. What would drift
// silently: a relay that buffers the stream (agy would show nothing until the turn ended), or one
// sending its own headers in place of agy's (Copilot's identity verdict rests on them).
import { afterAll } from "bun:test";
import { text } from "node:stream/consumers";
import { deadline, poll } from "@std/async";
import {
  type LaunchRelay,
  startDirectChatRelay,
  withLaunchRelay,
} from "../../src/copilot/direct_chat_relay.ts";
import { envSnapshot } from "../helpers/env.ts";
import { freePort, portState } from "../helpers/net.ts";
import { expect, step, test } from "../helpers/testing.ts";

// A runner's own proxy environment must not swallow the loopback requests, the relay's upstream included.
const restoreEnv = envSnapshot(["NO_PROXY", "no_proxy"]);

process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";
afterAll(() => restoreEnv());

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

const FIRST_FRAME = "data: first\n\n";
const LAST_FRAME = "data: [DONE]\n\n";

/** The host stand-in: every request recorded; /chat/completions answers a two-frame SSE stream
 *  whose second frame waits on `release`; /models answers JSON; anything else echoes its body at 418. */
function fakeHost(): {
  seen: Seen[];
  origin: string;
  release: () => void;
  stop: () => Promise<void>;
} {
  const seen: Seen[] = [];
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      const body = await request.bytes();
      seen.push({
        method: request.method,
        path: url.pathname + url.search,
        headers: Object.fromEntries(request.headers),
        body,
      });
      if (url.pathname === "/chat/completions") {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(FIRST_FRAME));
            void released.then(() => {
              controller.enqueue(encoder.encode(LAST_FRAME));
              controller.close();
            });
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "x-host": "answered" },
        });
      }
      if (url.pathname === "/models") return Response.json({ data: [{ id: "m" }] });
      return new Response(body, { status: 418 });
    },
  });
  return {
    seen,
    origin: `http://127.0.0.1:${server.port}`,
    release,
    stop: () => server.stop(true),
  };
}

/** A forward proxy stand-in: records the absolute URL of each request and forwards it. */
function fakeProxy(): { seen: string[]; url: string; stop: () => Promise<void> } {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      seen.push(request.url);
      return fetch(request.url, { method: request.method, headers: request.headers });
    },
  });
  return { seen, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

const CLIENT_HEADERS = {
  authorization: "Bearer gho_example",
  "copilot-integration-id": "copilot-developer-cli",
  "openai-intent": "conversation-edits",
  "user-agent": "antigravity/cli/1.0 (test)",
  "content-type": "application/json",
};

const SYSTEM_PARTS = { role: "system", content: [{ type: "text", text: "You are Antigravity" }] };

function relayTo(upstream: string, rest: Partial<LaunchRelay> = {}): LaunchRelay {
  return { upstream, variable: "GATEWAY", ...rest };
}

/** The port's state once a closing listener's resets, if any, have settled. */
function settledPortState(port: number): Promise<"listening" | "refused"> {
  return poll(
    () => portState(port),
    (state) => state !== "reset",
    { interval: 50 },
  ) as Promise<"listening" | "refused">;
}

test("a chat POST reaches the host with the system text joined under the client's own headers, and its stream comes back frame by frame", async () => {
  const host = fakeHost();
  const relay = startDirectChatRelay(relayTo(host.origin));
  try {
    step("the chat POST");
    const response = await fetch(`${relay.origin}/v1/chat/completions`, {
      method: "POST",
      headers: CLIENT_HEADERS,
      body: JSON.stringify({
        model: "claude-x",
        messages: [SYSTEM_PARTS, { role: "user", content: [{ type: "text", text: "hi" }] }],
        stream: true,
      }),
    });
    expect({
      status: response.status,
      type: response.headers.get("content-type"),
      host: response.headers.get("x-host"),
    }).toEqual({ status: 200, type: "text/event-stream", host: "answered" });

    step("the first frame, before the host sent the last");
    const frames = (response.body as ReadableStream<Uint8Array>).values();
    const first = await deadline(frames.next(), 3_000).catch(() => {
      throw new Error("no frame within 3000 ms: the relay buffers the stream");
    });
    expect(new TextDecoder().decode(first.value)).toBe(FIRST_FRAME);
    host.release();
    expect(await text(frames)).toBe(LAST_FRAME);

    const [seen] = host.seen;
    expect({
      method: seen?.method,
      path: seen?.path,
      body: JSON.parse(new TextDecoder().decode(seen?.body)),
      authorization: seen?.headers.authorization,
      integrationId: seen?.headers["copilot-integration-id"],
      intent: seen?.headers["openai-intent"],
      userAgent: seen?.headers["user-agent"],
      host: seen?.headers.host,
    }).toEqual({
      method: "POST",
      path: "/chat/completions",
      body: {
        model: "claude-x",
        messages: [
          { role: "system", content: "You are Antigravity" },
          { role: "user", content: [{ type: "text", text: "hi" }] },
        ],
        stream: true,
      },
      authorization: CLIENT_HEADERS.authorization,
      integrationId: CLIENT_HEADERS["copilot-integration-id"],
      intent: CLIENT_HEADERS["openai-intent"],
      userAgent: CLIENT_HEADERS["user-agent"],
      host: new URL(host.origin).host,
    });
  } finally {
    await relay.stop();
    await host.stop();
  }
});

test("every other request passes through with its /v1 stripped and its bytes as sent, a chat body with nothing to join included", async () => {
  const host = fakeHost();
  const relay = startDirectChatRelay(relayTo(host.origin));
  try {
    step("GET /v1/models");
    const models = await fetch(`${relay.origin}/v1/models?x=1`);
    expect({ status: models.status, body: await models.json() }).toEqual({
      status: 200,
      body: { data: [{ id: "m" }] },
    });

    step("bodies off the chat path: not JSON, not UTF-8, and a system array");
    // 0xff is no UTF-8 byte: a relay that decodes and re-encodes would hand the host U+FFFD.
    const raw = new Uint8Array([0xff, 0x41]);
    const plain = await fetch(`${relay.origin}/v1/echo`, { method: "POST", body: "not json" });
    const bytes = await fetch(`${relay.origin}/v1/echo`, { method: "POST", body: raw });
    const parts = JSON.stringify({ messages: [SYSTEM_PARTS] });
    const kept = await fetch(`${relay.origin}/v1/echo`, { method: "POST", body: parts });
    expect({
      plain: [plain.status, await plain.text()],
      bytes: [...new Uint8Array(await bytes.arrayBuffer())],
      kept: await kept.text(),
    }).toEqual({ plain: [418, "not json"], bytes: [0xff, 0x41], kept: parts });

    step("a chat POST with nothing to join");
    // Hand-written spacing and a trailing newline: a re-serialized body would lose them.
    const plainSystem = '{ "messages": [ { "role": "system", "content": "plain" } ] }\n';
    const chat = await fetch(`${relay.origin}/v1/chat/completions`, {
      method: "POST",
      body: plainSystem,
    });
    expect(chat.status).toBe(200);
    expect(host.seen.map((seen) => [seen.method, seen.path, [...seen.body]])).toEqual([
      ["GET", "/models?x=1", []],
      ["POST", "/echo", [...Buffer.from("not json")]],
      ["POST", "/echo", [0xff, 0x41]],
      ["POST", "/echo", [...Buffer.from(parts)]],
      ["POST", "/chat/completions", [...Buffer.from(plainSystem)]],
    ]);
  } finally {
    await relay.stop();
    await host.stop();
  }
});

test("a host that cannot be reached is a 502 the client can read", async () => {
  const closed = await freePort();
  const relay = startDirectChatRelay(relayTo(`http://127.0.0.1:${closed}`));
  try {
    step("the refused connect");
    const response = await fetch(`${relay.origin}/v1/chat/completions`, {
      method: "POST",
      body: "{}",
    });
    const body = (await response.json()) as { error: { message: string } };
    expect(response.status).toBe(502);
    expect(body.error.message).toContain(`copilot-env relay to http://127.0.0.1:${closed}`);
  } finally {
    await relay.stop();
  }
});

// agy would have sent its gateway request through this proxy; the relay sends the Copilot hop
// through it instead, NO_PROXY or not (as agy uses it), and nothing reaches the host by any other way.
test("the Copilot hop goes through the relay's forward proxy when one is given", async () => {
  const host = fakeHost();
  const proxy = fakeProxy();
  const relay = startDirectChatRelay(relayTo(host.origin, { proxy: proxy.url }));
  try {
    step("GET /v1/models through the proxy");
    const models = await fetch(`${relay.origin}/v1/models`);
    expect({ status: models.status, body: await models.json() }).toEqual({
      status: 200,
      body: { data: [{ id: "m" }] },
    });
    expect(proxy.seen).toEqual([`${host.origin}/models`]);
    expect(host.seen.map((seen) => seen.path)).toEqual(["/models"]);
  } finally {
    await relay.stop();
    await proxy.stop();
    await host.stop();
  }
});

test("withLaunchRelay hands the relay's origin to the run under the variable, keeps the rest, and the port refuses once the run settled; without a relay the env is the run's as given", async () => {
  const host = fakeHost();
  const env = { GATEWAY: "https://host.example/chat/completions#", OTHER: "kept" };
  try {
    step("the run under a relay");
    const inside = await withLaunchRelay(relayTo(host.origin), env, async (childEnv) => {
      const answered = await fetch(`${childEnv.GATEWAY}/v1/models`);
      return { env: childEnv, status: answered.status };
    });
    expect(inside.status).toBe(200);
    expect(inside.env.OTHER).toBe("kept");
    expect(inside.env.GATEWAY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.GATEWAY).toBe("https://host.example/chat/completions#");

    step("the port after the run");
    expect(await settledPortState(Number(new URL(inside.env.GATEWAY ?? "").port))).toBe("refused");

    expect(await withLaunchRelay(undefined, env, (childEnv) => Promise.resolve(childEnv))).toEqual(
      env,
    );
  } finally {
    await host.stop();
  }
});
