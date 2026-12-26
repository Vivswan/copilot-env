// agy on Direct speaks the OpenAI chat wire to Copilot itself, and Copilot drops its system
// message shape for the Claude models (chat_system_text.ts). Nothing sits between the two on
// Direct, so the launcher hosts this for the child's lifetime: a loopback listener that forwards
// every request to the Copilot host under the client's own headers (the credential, the identity,
// agy's User-Agent ride as sent), heals a chat body, and streams the answer back. It holds no
// credential, binds an ephemeral port, writes nothing, and ends with the launch
// (withLaunchRelay; src/commands/run/launch.ts and src/health/probe_deps.ts run their child in it).
//   POST /v1/chat/completions  -> POST {host}/chat/completions, system text parts joined
//   any other request          -> the same path with its leading /v1 stripped, the bytes as sent
// agy string-appends /v1/... to its gateway URL; the strip is what the rendering's `#` URL does
// for the chat path (docs/agents/antigravity.md), and here a GET /v1/models reaches /models too.
// A forward proxy and a CA the client would have used for the Copilot hop ride on the relay's
// own fetch instead (LaunchRelay.proxy, LaunchRelay.caFile): the client's hop is loopback now.
import { getCACertificates } from "node:tls";
import { errMessage } from "../lib/errors/error.ts";
import * as fs from "../lib/fs/facade.ts";
import { CHAT_COMPLETIONS_PATH, healedChatBody } from "./chat_system_text.ts";

/** What a launch plan asks of its spawner (LaunchPlan.relay, LiveLaunch.relay): the relay to
 *  `upstream`, the Copilot host's origin, for the child's lifetime, its loopback origin handed to
 *  the child under `variable`. */
export interface LaunchRelay {
  upstream: string;

  variable: string;

  /** The forward proxy for the Copilot hop, http or https; absent, the process's own HTTPS_PROXY applies. */
  proxy?: string;

  /** A PEM file whose certificates the Copilot hop trusts beside the process's default trust. */
  caFile?: string;
}

/** A running relay: `origin` is the child's gateway URL. */
export interface ChatRelay {
  origin: string;
  stop(): Promise<void>;
}

/** Never forwarded: the hop-by-hop set, the loopback host, a length the healed body outgrows, and
 *  the client's encoding choice (fetch negotiates and decodes its own). */
const DROPPED_REQUEST_HEADERS = [
  "accept-encoding",
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

/** Describe the bytes fetch already decoded or re-framed, so they go before the answer is relayed. */
const DROPPED_RESPONSE_HEADERS = [
  "content-encoding",
  "content-length",
  "transfer-encoding",
] as const;

/** The fetch options of the Copilot hop, resolved once per relay: the proxy and the CA the client
 *  would have used, and no idle timeout. */
function upstreamOptions(relay: LaunchRelay): BunFetchRequestInit {
  return {
    // Five minutes by default (BUN_CONFIG_HTTP_IDLE_TIMEOUT), reset per byte: a model may be
    // silent for longer while it thinks, and the bound, if any, is the client's own.
    timeout: false,
    // For every host, NO_PROXY or not, as agy uses its own proxy (the NO_PROXY family applies
    // only with none set).
    ...(relay.proxy === undefined ? {} : { proxy: { url: relay.proxy, respectNoProxy: false } }),
    // Beside the process's default trust, which `tls.ca` alone would replace: a corporate root for
    // an intercepting proxy must not unseat Copilot's own chain where nothing intercepts.
    ...(relay.caFile === undefined
      ? {}
      : { tls: { ca: [...getCACertificates("default"), fs.readText(relay.caFile)] } }),
  };
}

/** The upstream path for `request`: the client's with its leading `/v1` stripped. */
function upstreamPath(url: URL): string {
  return url.pathname.startsWith("/v1/") ? url.pathname.slice("/v1".length) : url.pathname;
}

function forwardedHeaders(headers: Headers): Headers {
  const forwarded = new Headers(headers);
  for (const name of DROPPED_REQUEST_HEADERS) forwarded.delete(name);
  return forwarded;
}

/** The body as sent, its system text parts joined when the request is a chat POST with parts to
 *  join; null for a bodiless method. The bytes stay bytes unless healed, so a body in no text
 *  encoding of ours is never re-encoded. */
async function forwardedBody(request: Request, path: string): Promise<BodyInit | null> {
  if (request.method === "GET" || request.method === "HEAD") return null;
  const bytes = await request.bytes();
  if (request.method !== "POST" || path !== CHAT_COMPLETIONS_PATH) return bytes;
  return healedChatBody(new TextDecoder().decode(bytes)) ?? bytes;
}

/** The upstream answer as the client receives it: status and headers as sent, the body streamed. */
function relayed(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const name of DROPPED_RESPONSE_HEADERS) headers.delete(name);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function relay(
  relayTo: LaunchRelay,
  options: BunFetchRequestInit,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const path = upstreamPath(url);
  const body = await forwardedBody(request, path);
  try {
    const response = await fetch(`${relayTo.upstream}${path}${url.search}`, {
      ...options,
      method: request.method,
      headers: forwardedHeaders(request.headers),
      body,
      signal: request.signal,
    });
    return relayed(response);
  } catch (e) {
    return Response.json(
      { error: { message: `copilot-env relay to ${relayTo.upstream}: ${errMessage(e)}` } },
      { status: 502 },
    );
  }
}

/** Starts the relay on an ephemeral loopback port. 127.0.0.1, never `localhost`, for the reason
 *  the daemon binds it (src/proxy/port.ts). */
export function startDirectChatRelay(relayTo: LaunchRelay): ChatRelay {
  const options = upstreamOptions(relayTo);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Ten seconds by default: a model may be silent for longer while it thinks.
    idleTimeout: 0,
    fetch: (request) => relay(relayTo, options, request),
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

/** Runs `run` under the child env `relay` asks for: `env` with the relay's origin under the relay's
 *  variable while the listener is up; `env` alone with no relay. The listener stops when `run`
 *  settles, however it settles. */
export async function withLaunchRelay<T>(
  relay: LaunchRelay | undefined,
  env: Record<string, string>,
  run: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  if (relay === undefined) return run(env);
  const listener = startDirectChatRelay(relay);
  try {
    return await run({ ...env, [relay.variable]: listener.origin });
  } finally {
    await listener.stop();
  }
}
