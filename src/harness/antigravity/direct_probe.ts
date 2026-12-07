// The Antigravity arm of the Direct probe: the isolated `agy -p` start under a throwaway home with
// the Direct environment, and the endpoint smoke that judges the credential when no CLI is on the
// machine.
import { directSmoke, type EndpointSmoke } from "../../copilot/endpoint_smoke.ts";
import { cheapestAvailableModel, parseAvailableModels } from "../../copilot/models/models.ts";
import * as fs from "../../lib/fs/facade.ts";
import { type DirectProbeDeps, type ProbeDescriptor, probeDirectWorks } from "../live_probe.ts";
import type { CredentialWiring } from "../wiring/credential.ts";
import type { DirectWiring } from "../wiring/direct.ts";
import { MANAGED_SETTINGS } from "./config.ts";
import { renderGatewayEnv } from "./env.ts";
import { ANTIGRAVITY_USER_AGENT, CHAT_COMPLETIONS_ENDPOINT } from "./models.ts";
import { antigravityHome, antigravitySettingsPath } from "./paths.ts";

/** The knob agy reads its home from: Go's os.UserHomeDir, HOME on POSIX and USERPROFILE on Windows. */
const HOME_ENV_VAR = process.platform === "win32" ? "USERPROFILE" : "HOME";

/** The agy start: a one-shot `-p` under the throwaway home, the Direct env laid over the child.
 *  The picker is the one model under test: set, agy makes no model request of its own. */
function antigravityProbe(direct: DirectWiring, token: string): ProbeDescriptor {
  return {
    cli: "agy",
    homeEnvVar: HOME_ENV_VAR,
    updateCommand: "agy update",
    args: (prompt, _home, model) => [
      ...(model === null ? [] : ["--model", model]),
      "--output-format",
      "json",
      "-p",
      prompt,
    ],
    env: (_home, model) =>
      renderGatewayEnv({
        route: {
          mode: "direct",
          baseUrl: direct.directBaseUrl,
          integrationId: direct.directIntegrationId,
        },
        token,
        models: model === null ? [] : [model],
      }),
  };
}

/** Pings the cheapest model the catalog lists for the chat-completions route. */
export const ANTIGRAVITY_ENDPOINT_SMOKE: EndpointSmoke = {
  wire: "chat",
  pickModel: (body) =>
    cheapestAvailableModel(
      parseAvailableModels(body).filter((model) =>
        model.endpoints.includes(CHAT_COMPLETIONS_ENDPOINT),
      ),
      "any",
    ),
};

/** The throwaway home's settings file: the managed keys as the wiring would set them, so the
 *  probe starts the agy a real wiring would; an empty table plants nothing, and the home stays
 *  empty (agy takes the whole wiring from the environment laid over the child). */
function writeAntigravityProbeConfig(tmpHome: string): void {
  if (Object.keys(MANAGED_SETTINGS).length === 0) return;
  const settingsPath = antigravitySettingsPath(antigravityHome(tmpHome));
  fs.mkdir(antigravityHome(tmpHome));
  fs.writeText(settingsPath, `${JSON.stringify(MANAGED_SETTINGS)}\n`, {
    detail: "Antigravity probe config",
  });
}

/** With no agy CLI on the machine the endpoint smoke judges the credential instead. False means
 *  the caller writes proxy. The probe's env carries the credential VALUE: a named profile's token
 *  baked (`credential`), else the default's resolved credential (`ghToken`), since agy has no
 *  command slot to run the resolver through. */
export function detectAntigravityDirect(
  direct: DirectWiring,
  ghToken: string | null,
  credential: CredentialWiring,
  deps?: DirectProbeDeps,
): Promise<boolean> {
  const token = credential.kind === "static" ? credential.token : ghToken;
  if (token === null) return Promise.resolve(false);
  return probeDirectWorks(
    antigravityProbe(direct, token),
    writeAntigravityProbeConfig,
    directSmoke(
      ANTIGRAVITY_ENDPOINT_SMOKE,
      token,
      ANTIGRAVITY_USER_AGENT,
      direct.directIntegrationId,
      direct.directBaseUrl,
      { fetchImpl: deps?.fetchImpl },
    ),
    deps,
  );
}
