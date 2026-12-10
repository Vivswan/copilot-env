// The Grok arm of the Direct probe: the isolated `grok -p` start under a throwaway home whose
// config.toml holds one table, the model under test, and the endpoint smoke that judges the
// credential when no CLI is on the machine.
import { directSmoke } from "../../copilot/endpoint_smoke.ts";
import * as fs from "../../lib/fs/facade.ts";
import { stringifyToml } from "../../lib/text/toml.ts";
import { type DirectProbeDeps, type ProbeDescriptor, probeDirectWorks } from "../live_probe.ts";
import { saveTomlConfig } from "../toml_config.ts";
import type { CredentialWiring } from "../wiring/credential.ts";
import type { DirectWiring } from "../wiring/direct.ts";
import { CHAT_COMPLETIONS_SMOKE } from "../wiring/picker.ts";
import { grokSecretLeaves, grokShownLeaves, managedGrokTable } from "./config.ts";
import { GROK_API_KEY_ENV } from "./env.ts";
import { MODEL_TABLES_KEY, MODELS_KEY, MODELS_ROLES } from "./inspect.ts";
import { GROK_HEADLESS_ENV } from "./launch.ts";
import { GROK_HOME_ENV, grokConfigPath } from "./paths.ts";

/** The throwaway home's config for one hop: the model under test as its one table, selected for
 *  every role, the fields a real Direct table carries (managedGrokTable); `-m` must name a table
 *  grok knows, so the table is written per hop, right before its spawn. */
function writeGrokProbeConfig(tmpHome: string, direct: DirectWiring, model: string): void {
  const table = managedGrokTable(
    { id: model, name: null, contextWindow: null },
    { mode: "direct", baseUrl: direct.directBaseUrl, integrationId: direct.directIntegrationId },
  );
  const roles = Object.fromEntries(MODELS_ROLES.map((role) => [role, model]));
  const doc = { [MODEL_TABLES_KEY]: { [model]: table }, [MODELS_KEY]: roles };
  fs.mkdir(tmpHome);
  saveTomlConfig(
    grokConfigPath(tmpHome),
    doc,
    stringifyToml(doc),
    grokSecretLeaves,
    "Grok probe config",
    grokShownLeaves,
  );
}

/** The grok start: a one-shot `-p` with JSON output, the catalog pick pinned by `-m`, the
 *  credential value in the child's environment under the name the table reads. */
function grokProbe(direct: DirectWiring, token: string): ProbeDescriptor {
  return {
    cli: "grok",
    homeEnvVar: GROK_HOME_ENV,
    updateCommand: "agent shell clis",
    args: (prompt, _home, model) => [
      "-p",
      prompt,
      ...(model === null ? [] : ["-m", model]),
      "--output-format",
      "json",
    ],
    env: () => ({ [GROK_API_KEY_ENV]: token, ...GROK_HEADLESS_ENV }),
    prepareHop: (home, model) => writeGrokProbeConfig(home, direct, model),
  };
}

/** With no grok CLI on the machine the endpoint smoke judges the credential instead. False means
 *  the caller writes proxy. The probe's env carries the credential VALUE: a named profile's token
 *  baked (`credential`), else the default's resolved credential (`ghToken`), since grok runs no
 *  command of ours. */
export function detectGrokDirect(
  direct: DirectWiring,
  ghToken: string | null,
  credential: CredentialWiring,
  deps?: DirectProbeDeps,
): Promise<boolean> {
  const token = credential.kind === "static" ? credential.token : ghToken;
  if (token === null) return Promise.resolve(false);
  // The hop writes the throwaway config (grokProbe.prepareHop): the home needs nothing before it.
  return probeDirectWorks(
    grokProbe(direct, token),
    () => undefined,
    directSmoke(CHAT_COMPLETIONS_SMOKE, token, direct.directHeaders, direct.directBaseUrl, {
      fetchImpl: deps?.fetchImpl,
    }),
    deps,
  );
}
