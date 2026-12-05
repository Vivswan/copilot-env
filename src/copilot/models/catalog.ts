// The raw `/models` body a Direct consumer reads (the Codex catalog seed, Desktop, web_search.ts)
// from the resolved Copilot host under the identity the CONSUMER names (DirectCatalogIdentity);
// discovery.ts fetches its own under each identity it probes. The request itself is
// models_fetch.ts's. Failures THROW with actionable messages; best-effort callers catch. The
// running daemon's arm is proxy/catalog_source.ts.

import type { Fetch } from "../../lib/net/fetch.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import type { Profile } from "../../store/profile.ts";
import { Credential } from "../auth/credential.ts";
import { directRequestIdentity } from "../direct_pair.ts";
import {
  CODEX_EXEC_USER_AGENT,
  directClientHeaders,
  type IdentityAndHost,
} from "../integration_identity.ts";
import { fetchModelCatalog } from "./models_fetch.ts";

/**
 * Which User-Agent the one header set (directClientHeaders) carries on a direct fetch: `agents`
 * names a Direct agent's own (the Codex catalog seed, the web-search aliases); `passthrough` is
 * the version-free codex UA for consumers that feed no agent's requests (Desktop's fallback) and
 * must not resolve the versioned one, whose lookup can spawn `codex --version`.
 */
type DirectCatalogIdentity = { kind: "passthrough" } | { kind: "agents"; userAgent: string };

export interface DirectRawModelsOptions {
  /** Skips re-resolving, which for a gh-cli provider re-runs `gh auth token` (up to 5s). */
  directToken?: string;

  /** directRequestIdentity's answer, held so one selection serves every request; absent, resolved here. */
  pair?: IdentityAndHost;

  /** null/absent = the default profile. A named profile never falls back to the default credential (auth/credential.ts). */
  profile?: Profile;

  /** Injection seam for tests: the identity probe and the GET. */
  fetchImpl?: Fetch;

  /** A deadline over the whole fetch, identity probe included (each request keeps its own timeout too). */
  signal?: AbortSignal;

  /** Absent = passthrough (see DirectCatalogIdentity). */
  identity?: DirectCatalogIdentity;
}

export async function fetchDirectRawModels(opts: DirectRawModelsOptions = {}): Promise<unknown> {
  const profile = opts.profile ?? null;
  const resolved =
    typeof opts.directToken === "string"
      ? { token: opts.directToken, reason: null }
      : new Credential(undefined, profile).resolveWithReason();
  if (resolved.token === null) throw new Error(resolved.reason);
  const token = resolved.token;
  const identity = opts.identity ?? { kind: "passthrough" };
  const userAgent = identity.kind === "agents" ? identity.userAgent : CODEX_EXEC_USER_AGENT;
  // Narration goes to stderr: `agent auth --get` runs this fetch and its stdout is the token.
  const { integrationId, apiBase } =
    opts.pair ??
    (await directRequestIdentity(profile, token, userAgent, {
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
      narrator: createStderrLogger(),
    }));
  const got = await fetchModelCatalog({
    host: apiBase,
    token,
    headers: directClientHeaders(userAgent, integrationId),
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
  });
  switch (got.kind) {
    case "ok":
      return got.body;
    case "http":
      throw new Error(`GET ${apiBase}/models returned ${got.status} ${got.statusText}`);
    default:
      throw got.error;
  }
}
