// The Antigravity (`agy`) config writer, the twin of ../claude/config.ts: one managed key in agy's
// shared settings file, and the environment the profile's start carries, rendered here once
// (env.ts) and read everywhere else.
//
//   ~/.gemini/antigravity-cli/settings.json      modelProvider = "gateway": the one managed key, in
//                                                the settings FILE alone (`agy --settings` refuses it)
//   <copilot-env home>/antigravity/<name>.env.json  the gateway variables (env.ts), the credential
//                                                   value among them: agy has no command slot
import * as path from "node:path";
import { Credential } from "../../copilot/auth/credential.ts";
import {
  DEFAULT_COPILOT_API_BASE,
  type IdentityAndHost,
} from "../../copilot/integration_identity.ts";
import * as fs from "../../lib/fs/facade.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { liveLookupsDisabled } from "../../lib/os/live_lookups.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { caught } from "../../lib/terminal/message.ts";
import { copilotApiResolvePort } from "../../proxy/port.ts";
import { modelListIds } from "../../store/config_registry.ts";
import { loadJsonForUpdate } from "../../store/json_store.ts";
import { type OwnedArtifact, OwnershipLedger } from "../../store/ownership.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import type { AlwaysStaticPolicy, ManagedWriteFor } from "../adapter.ts";
import { reservePlannedPort } from "../wiring/credential.ts";
import { directWiringFor, renderDirectWiring } from "../wiring/direct.ts";
import {
  GATEWAY_MODELS_ENV,
  type GatewayEnv,
  type GatewayRoute,
  pickerReadiness,
  readGatewayEnv,
  renderGatewayEnv,
  writeGatewayEnv,
} from "./env.ts";
import { GATEWAY_PROVIDER, MODEL_PROVIDER_KEY } from "./inspect.ts";
import { configuredAntigravityModels, fetchAntigravityModels } from "./models.ts";
import { antigravityEnvPath, antigravitySettingsPath, antigravitySyncCommand } from "./paths.ts";

// Narration goes to stderr; stdout is the `--check` report's.
const logger = createStderrLogger();

/** In place, as agy itself rewrites the file: a user's symlinked settings.json stays a link. */
function saveSettings(settingsPath: string, doc: Record<string, unknown>, detail?: string): void {
  fs.mkdir(path.dirname(settingsPath));
  fs.writeText(settingsPath, `${JSON.stringify(doc, null, 2)}\n`, { atomic: false, detail });
}

/** An emptied doc removes the file: never a lone `{}` left behind. */
function saveOrRemoveSettings(settingsPath: string, doc: Record<string, unknown>): void {
  if (Object.keys(doc).length > 0) {
    saveSettings(settingsPath, doc);
    return;
  }
  fs.assertNotDirectory(settingsPath);
  fs.rm(settingsPath, { force: true });
}

/** The credential and identity a catalog fetch runs under, resolved only when a fetch happens. */
type CatalogAccess = () => Promise<{ token: string; pair: IdentityAndHost }>;

/**
 * The picker, by one rule: the `antigravity.models` key outright; else, when the write is no
 * refresh (the launcher's hot path), the list the previous rendering carried, empty included (no
 * request there); else (a sync, an add, an import) Copilot's catalog under agy's identity, the
 * previous list standing in when the fetch fails (said on stderr). The live-lookup seam (the test
 * suite, CI) keeps the stored list: no test depends on the network. Whether the list is a picker
 * agy can serve is not decided here: the write owner runs the rendering through pickerReadiness.
 */
async function antigravityModelList(
  profile: Profile,
  previous: GatewayEnv | null,
  refresh: boolean,
  access: CatalogAccess,
  fetchImpl?: Fetch,
): Promise<string[]> {
  const configured = configuredAntigravityModels(profile);
  if (configured !== null) return configured;
  const stored = previous === null ? [] : modelListIds(previous[GATEWAY_MODELS_ENV]);
  // A reuse never fetches, an empty stored picker included: a start is not a refresh.
  if (!refresh) return stored;
  if (liveLookupsDisabled()) return stored;
  try {
    const { token, pair } = await access();
    return await fetchAntigravityModels(token, pair, fetchImpl);
  } catch (e) {
    logger.warn(
      caught(
        e,
        (message) =>
          `Could not refresh agy's picker from Copilot's catalog (${message}); the stored list ` +
          `stands until \`${antigravitySyncCommand(profile)}\`.`,
      ),
    );
    return stored;
  }
}

/** An always-static write (the adapter's policy), so the credential is the value by type. */
type AntigravityWriteRequest = ManagedWriteFor<AlwaysStaticPolicy> & {
  /** Render a NAMED profile's env file instead of the default's. */
  profile?: Profile;
};

/** The knobs of one write beside the ManagedWrite. */
export interface AntigravityWriteOptions {
  /** The launcher hot path: the previous rendering's picker stands, no request. */
  quiet: boolean;

  /** An explicit sync's refetch; absent, `!quiet` decides (AgentProfileWriteOptions.refresh). */
  refresh?: boolean;

  /** The default writers' already-resolved GitHub credential, so gh-cli is never spawned twice. */
  directToken?: string | null;

  /** Injection seam for tests: the catalog GET. */
  fetchImpl?: Fetch;
}

/** agy settings files WE set `modelProvider = "gateway"` in (the ledger's JSON key: never rename). */
export const ANTIGRAVITY_GATEWAY_CLAIM: OwnedArtifact = { key: "antigravityGatewayPaths" };

/** The GitHub credential a proxy rendering's catalog fetch runs under (its own token is the daemon
 *  key), and the slot's identity: the pair the daemon selects at its start, probed here when the
 *  slot holds none (never stored: a listing is not a landing). */
function proxyCatalogAccess(
  profile: Profile,
  directToken: string | null | undefined,
): CatalogAccess {
  return async () => {
    const token = directToken ?? new Credential(undefined, profile).resolve();
    if (token === null) {
      throw new Error(`no GitHub credential resolves for ${profileLabel(profile)}`);
    }
    const direct = renderDirectWiring(profile) ?? (await directWiringFor(profile, token, "probe"));
    return {
      token,
      pair: { integrationId: direct.directIntegrationId, apiBase: direct.directBaseUrl },
    };
  };
}

/**
 * The write: the picker resolved first (a failed fetch renders it empty, said), then the settings key, claimed
 * after the write that set it (OwnershipLedger's doctrine: `gateway` is agy's own value too, so a
 * file already carrying it is the user's and nothing is written or claimed), then the rendering.
 * The credential is the value (agy carries it in its env): the adapter's always-static policy types
 * the request so, and resolves it before any write.
 */
export async function configureAntigravityConfig(
  settingsPath: string,
  request: AntigravityWriteRequest,
  options: AntigravityWriteOptions,
): Promise<void> {
  const profile = request.profile ?? null;
  const token = request.credential.token;
  const doc = loadJsonForUpdate(settingsPath);
  const previous = readGatewayEnv(profile);
  const previousEnv = previous.kind === "env" ? previous.env : null;

  let route: GatewayRoute;
  let access: CatalogAccess;
  let plannedPort: string | null = null;
  if (request.mode === "direct") {
    const pair: IdentityAndHost =
      request.direct === null
        ? { integrationId: null, apiBase: DEFAULT_COPILOT_API_BASE }
        : {
            integrationId: request.direct.directIntegrationId,
            apiBase: request.direct.directBaseUrl,
          };
    route = { mode: "direct", baseUrl: pair.apiBase, integrationId: pair.integrationId };
    access = () => Promise.resolve({ token, pair });
  } else {
    // PEEKED here, RESERVED right before the rendering lands (reservePlannedPort).
    plannedPort = copilotApiResolvePort(profile);
    route = { mode: "proxy", port: plannedPort };
    access = proxyCatalogAccess(profile, options.directToken);
  }
  const refresh = options.refresh ?? !options.quiet;
  const models = await antigravityModelList(
    profile,
    previousEnv,
    refresh,
    access,
    options.fetchImpl,
  );
  const env = renderGatewayEnv({ route, token, models });
  // The one classifier, said at every write that could have filled the picker (the fetch, the
  // live-lookup seam, a failed fetch with nothing stored alike); a reuse re-renders a picker said
  // at its own write, and the start that asked for it refuses with the same repair.
  const picker = pickerReadiness(env, profile);
  if (picker.kind === "empty" && refresh) logger.warn(`${picker.line}.`);

  if (doc[MODEL_PROVIDER_KEY] !== GATEWAY_PROVIDER) {
    doc[MODEL_PROVIDER_KEY] = GATEWAY_PROVIDER;
    saveSettings(settingsPath, doc, "Antigravity config, gateway mode (the env carries the rest)");
    new OwnershipLedger().record(ANTIGRAVITY_GATEWAY_CLAIM, settingsPath);
  }
  if (plannedPort !== null) reservePlannedPort(profile, plannedPort);
  writeGatewayEnv(profile, env);
}

/** Read-only; the uninstall plan resolves this once and renders it both ways (dry run and live). */
export function antigravityProfileArtifacts(profile: Profile): string[] {
  const envPath = antigravityEnvPath(profile);
  return fs.exists(envPath) ? [envPath] : [];
}

/** The rendering is the profile's own; the settings key is shared and stays. A directory at the
 *  path is the seam's own refusal. */
export function removeAntigravityProfile(
  profile: Profile,
  artifacts: readonly string[] = antigravityProfileArtifacts(profile),
): void {
  for (const artifact of artifacts) {
    fs.assertNotDirectory(artifact);
    fs.rm(artifact, { force: true });
  }
}

/** The strip `agent uninstall` runs: the default's rendering, then the key out of a file WE set it
 *  in, the file gone when nothing else is in it, the claim released after. A file we never claimed
 *  (the user's own gateway mode, another provider) is left alone. A claimed file that is malformed
 *  or unreadable throws before the claim is released, so the uninstall stops with the state a
 *  retry needs. */
export function removeAntigravityDefaultWiring(
  settingsPath: string = antigravitySettingsPath(),
): void {
  removeAntigravityProfile(null);
  const ledger = new OwnershipLedger();
  if (!ledger.owns(ANTIGRAVITY_GATEWAY_CLAIM, settingsPath)) return;
  const doc = loadJsonForUpdate(settingsPath);
  if (doc[MODEL_PROVIDER_KEY] === GATEWAY_PROVIDER) {
    delete doc[MODEL_PROVIDER_KEY];
    saveOrRemoveSettings(settingsPath, doc);
  }
  ledger.release(ANTIGRAVITY_GATEWAY_CLAIM, settingsPath);
}
