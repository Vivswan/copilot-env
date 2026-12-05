// The credential a daemon launch runs with: the refusal gate that reads the slot alone, the
// resolution that pairs the token with the client identity Copilot accepted for it, and the
// passthrough decision the preload set derives from.
import { consola } from "consola";
import { Credential } from "../copilot/auth/credential.ts";
import { directOverlay, landDirectPair, renderDirectPair } from "../copilot/direct_pair.ts";
import {
  directClientHeaders,
  INTEGRATION_ID_HEADER,
  type selectDirectIdentityAndHost,
} from "../copilot/integration_identity.ts";
import type { CopilotEnvConfig } from "../store/env_config.ts";
import { type AuthProvider, assertProfileSlot } from "../store/env_state.ts";
import type { Profile } from "../store/profile.ts";
import type { DaemonCredential } from "./spawn.ts";

/** What the daemon's preload applies to an upstream request: every header of the identity's set is
 *  SET, and a null names a header to DELETE, so the proxy's own `vscode-chat` cannot stand in for
 *  the codex identity. Derived from directClientHeaders, never spelled apart from it. */
export type DaemonClientHeaders = Record<string, string | null>;

/** The JSON header set src/proxy/preload/client_headers_preload.ts reads from DAEMON_CLIENT_HEADERS_ENV
 *  and applies to the daemon's fetch and WebSocket requests to the Copilot API hosts. */
export function daemonClientHeaders(
  userAgent: string,
  integrationId: string | null,
): DaemonClientHeaders {
  return { [INTEGRATION_ID_HEADER]: null, ...directClientHeaders(userAgent, integrationId) };
}

/**
 * THE single PAT-shape predicate, behind the passthrough decision (usePatPassthrough): a PAT cannot
 * perform copilot-api's editor token exchange. It decides nothing about the identity: every
 * credential is probed.
 * Unprefixed 40-hex classic PATs are NOT detectable by shape: use the `passthrough` (on) config key.
 */
export function isPatShapedToken(token: string): boolean {
  const t = token.trim();
  return t.startsWith("ghp_") || t.startsWith("github_pat_");
}

/**
 * The shim (src/proxy/preload/pat_passthrough_preload.ts) intercepts copilot-api's editor token exchange and
 * hands the token back as the Copilot bearer: a PAT 403s the exchange and a `gh-cli` OAuth token 404s
 * it, yet both are accepted DIRECTLY as the bearer. A no-op for tokens the exchange accepts, which is
 * why the `passthrough` config key may force it either way.
 */
export function usePatPassthrough(opts: {
  force: boolean | undefined;
  token: string;
  provider?: AuthProvider | null;
}): boolean {
  if (opts.force !== undefined) return opts.force;
  // The device-flow `copilot` token CAN perform the exchange (and rotate the short-lived Copilot token),
  // so it is never shimmed whatever its shape; any `gho_` token (e.g. one pasted via gh-token) cannot.
  if (opts.provider === "copilot") return false;
  if (opts.provider === "gh-cli") return true;
  return isPatShapedToken(opts.token) || opts.token.startsWith("gho_");
}

/** What the refusal gate read from the slot: the token the daemon runs with and the provider that
 *  stored it, handed on to the resolution so a launch reads its slot once. */
export interface LaunchToken {
  token: string;
  provider: AuthProvider | null;
}

/**
 * The launch's refusal, and NOTHING else: reads of state.json alone (a recorded gh-cli's `gh auth
 * token` IS the credential), so `agent start` refuses before it takes the start lock, makes a
 * directory, stops the running daemon (`--force`), probes a port, or spawns anything, the codex
 * User-Agent's version lookup included. A named profile must exist (`agent profile <name> add` is its one
 * creator): its slot's own reason would otherwise send the user to an `agent profile <name> auth` that
 * cannot create it. It resolves ONLY its own slot, never the default credential, and NO credential
 * refuses the launch: the daemon never logs in on its own (a token it minted would live in the
 * proxy's files, outside the store), so the refusal names the `agent auth` the slot needs.
 */
export function readLaunchToken(profile: Profile): LaunchToken {
  if (profile !== null) assertProfileSlot(profile);
  const credential = new Credential(undefined, profile);
  // Passed as `--github-token`, copilot-api holds the token in memory and writes no github_token file
  // of its own, so the proxy stays on our single source of truth.
  const resolved = credential.resolveWithReason();
  if (resolved.token === null) {
    throw new Error(`cannot start the proxy without a credential: ${resolved.reason}`);
  }
  return { token: resolved.token, provider: credential.provider() };
}

/** `userAgent` is REQUIRED: the daemon sends the codex User-Agent the agent configs bake
 *  (codexUserAgent(), the codex layer), and the probe must run under the bytes the daemon then
 *  sends. */
export interface LaunchCredentialDeps {
  userAgent: string;
  selectIdentity?: typeof selectDirectIdentityAndHost;
}

/** What a daemon launch resolved: the credential it runs with and the Copilot host it is pinned
 *  to, one pair, so the daemon never sends an identity to a host that was not judged under it. */
export interface DaemonLaunchAuth {
  credential: DaemonCredential;
  copilotHost: string;
}

/**
 * The daemon's DaemonCredential itself for the token the gate read (readLaunchToken), so the launch
 * never carries a passthrough decision apart from the token it applies to. The client identity is
 * THE one per credential, read and landed through direct_pair.ts like every Direct re-render; the
 * daemon then applies it upstream through the client-headers preload, so the proxy serves the
 * catalog the Direct configs see. This half may probe Copilot and land the pair: it runs after the
 * gate, under the start lock, never before a refusal could.
 */
export async function resolveLaunchCredential(
  profile: Profile,
  launch: LaunchToken,
  config: CopilotEnvConfig,
  deps: LaunchCredentialDeps,
): Promise<DaemonLaunchAuth> {
  const overlay = directOverlay(profile, config);
  const githubToken = launch.token;
  // A gh-cli OAuth token or a PAT cannot perform copilot-api's editor token exchange, so the
  // passthrough shim fakes it and hands the token straight through as the Copilot bearer.
  const forcePassthrough = config.passthroughOverride(profile);
  const patPassthrough = usePatPassthrough({
    force: forcePassthrough,
    token: githubToken,
    provider: launch.provider,
  });
  if (patPassthrough) {
    consola.info(
      "Token passthrough on: faking the editor token exchange so the proxy uses the token directly.",
    );
  } else if (forcePassthrough === false) {
    consola.info("Token passthrough off: using the standard editor token exchange.");
  }
  // A half the slot never probed is landed here, BEFORE launching, so an unusable credential fails
  // with the real reason instead of an opaque daemon-side "Failed to get models".
  const { integrationId, apiBase } =
    renderDirectPair(profile, overlay) ??
    (await landDirectPair(profile, githubToken, deps.userAgent, {
      ...overlay,
      selectIdentity: deps.selectIdentity,
    }));
  const clientHeaders = daemonClientHeaders(deps.userAgent, integrationId);
  return {
    credential: patPassthrough
      ? { kind: "pat", token: githubToken, clientHeaders }
      : { kind: "token", token: githubToken, clientHeaders },
    copilotHost: apiBase,
  };
}
