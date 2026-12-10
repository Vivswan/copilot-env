// The Antigravity arm of the Direct probe: the isolated `agy -p` start under a throwaway home with
// the Direct environment, and the endpoint smoke that judges the credential when no CLI is on the
// machine.
import { directSmoke } from "../../copilot/endpoint_smoke.ts";
import * as fs from "../../lib/fs/facade.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { type DirectProbeDeps, type ProbeDescriptor, probeDirectWorks } from "../live_probe.ts";
import type { CredentialWiring } from "../wiring/credential.ts";
import { type DirectWiring, resolveHarnessDirectWiring } from "../wiring/direct.ts";
import { CHAT_COMPLETIONS_SMOKE } from "../wiring/picker.ts";
import { MANAGED_SETTINGS } from "./config.ts";
import { renderedAntigravityIntegrationId, renderGatewayEnv } from "./env.ts";
import { antigravityHome, antigravitySettingsPath } from "./paths.ts";

// The identity step's lines sit beside the probe engine's own (live_probe.ts), on stderr.
const logger = createStderrLogger();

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

/** agy's identity first (resolveHarnessDirectWiring), so the smoke and the start send what the
 *  write would bake; with no identity for this credential under agy's User-Agent there is nothing
 *  to probe with and the verdict is the proxy, the reason said. With no agy CLI on the machine the
 *  endpoint smoke judges the credential instead. False means the caller writes proxy. The probe's
 *  env carries the credential VALUE: a named profile's token baked (`credential`), else the
 *  default's resolved credential (`ghToken`), since agy has no command slot to run the resolver
 *  through. The command shape is the default's subject (defaultProbeSubject), whose rendering the
 *  resolution keeps; a named subject bakes its token and names no profile, so nothing is kept. */
export async function detectAntigravityDirect(
  direct: DirectWiring,
  ghToken: string | null,
  credential: CredentialWiring,
  deps?: DirectProbeDeps,
): Promise<boolean> {
  const token = credential.kind === "static" ? credential.token : ghToken;
  if (token === null) return false;
  const resolved = await resolveHarnessDirectWiring(direct, "antigravity", token, {
    keeps: credential.kind === "command" ? renderedAntigravityIntegrationId(null) : null,
    fetchImpl: deps?.fetchImpl,
  });
  if (resolved.kind === "refused") {
    logger.log("  Probing GitHub Copilot Direct for agy ...");
    logger.log(`    • ${resolved.refusal.reason} → using the local proxy`);
    return false;
  }
  const { wiring } = resolved;
  return await probeDirectWorks(
    antigravityProbe(wiring, token),
    writeAntigravityProbeConfig,
    directSmoke(CHAT_COMPLETIONS_SMOKE, token, wiring.directHeaders, wiring.directBaseUrl, {
      fetchImpl: deps?.fetchImpl,
    }),
    deps,
  );
}
