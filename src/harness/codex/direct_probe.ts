// The Codex arm of the Direct probe: the isolated `codex exec` start, its throwaway config, and the
// endpoint smoke that judges the credential when no CLI is on the machine.
import { directSmoke, type EndpointSmoke } from "../../copilot/endpoint_smoke.ts";
import { isReducedGpt } from "../../copilot/models/model_ids.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import type { Profile } from "../../store/profile.ts";
import { type DirectProbeDeps, type ProbeDescriptor, probeDirectWorks } from "../live_probe.ts";
import type { CredentialWiring } from "../wiring/credential.ts";
import type { DirectWiring } from "../wiring/direct.ts";
import { parseCopilotModels } from "./catalog/file.ts";
import { CODEX_TELEMETRY_OFF, managedDirectProvider } from "./config.ts";
import { CODEX_PROVIDER_ID, codexConfigPath } from "./paths.ts";
import { saveCodexToml } from "./toml_io.ts";

/** The Codex start: a read-only sandboxed `exec`, trusted outside any git repo. */
export const CODEX_PROBE: ProbeDescriptor = {
  cli: "codex",
  homeEnvVar: "CODEX_HOME",
  updateCommand: "agent shell clis",
  // --skip-git-repo-check: the throwaway home has no `[projects]` trust list, so without it
  // codex refuses unless the cwd happens to be a git repo, and Direct detection would depend on
  // where `agent init` was invoked:
  //   "Not inside a trusted directory and --skip-git-repo-check was not specified."
  // `--model` beats the config's model line, so the pinned catalog pick is what runs.
  args: (prompt, _home, model) => [
    "exec",
    ...(model === null ? [] : ["--model", model]),
    "--json",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    prompt,
  ],
};

/** Pings a model the catalog would offer (codexServable); a reduced tier first, as cheapestClaudeModel does. */
export const CODEX_ENDPOINT_SMOKE: EndpointSmoke = {
  wire: "responses",
  pickModel: (body) => {
    const servable = [...parseCopilotModels(body)]
      .filter(([, model]) => model.codexServable)
      .map(([id]) => id);
    return servable.find(isReducedGpt) ?? servable[0] ?? null;
  },
};

/** The probe config's selector, NOT the managed id, so the reference sync passes it by (writeCodexProbeConfig). */
const CODEX_PROBE_PROVIDER_ID = `${CODEX_PROVIDER_ID}-probe`;

/** The detect probe's throwaway config: the Direct provider table, its selector, and the telemetry
 *  switches, nothing else.
 *  The real write's top-level extras (`web_search`, the generated `model_catalog_json`) belong to
 *  the user's wiring, not to Direct, and a catalog file produced under another credential would
 *  colour the verdict. Shares managedDirectProvider, so the table is byte-identical to the real one;
 *  `credential` is the probe subject's (the resolver command, or a named profile's token baked).
 *  The table's `auth.command` runs `agent auth --get` in the child, which prints the token and
 *  writes nothing. The distinct selector keeps the reference sync (a wiring write or a launch run
 *  with $CODEX_HOME pointing here) from adding `model_catalog_json` to, and ledgering, a config
 *  removeScratchDir deletes: the sync touches only configs that select the managed provider, by its
 *  own contract. */
function writeCodexProbeConfig(
  tmpHome: string,
  direct: DirectWiring,
  credential: CredentialWiring,
): void {
  saveCodexToml(
    codexConfigPath(tmpHome),
    {
      ...structuredClone(CODEX_TELEMETRY_OFF),
      model_provider: CODEX_PROBE_PROVIDER_ID,
      model_providers: {
        [CODEX_PROBE_PROVIDER_ID]: managedDirectProvider(
          credential,
          null,
          direct.directIntegrationId,
          direct.directUserAgent,
          direct.directBaseUrl,
        ),
      },
    },
    "Codex probe config",
  );
}

/** With no codex CLI on the machine the endpoint smoke judges the credential instead. False means
 *  the caller writes proxy. The pinned model is `profile`'s own `probe.codex-model`, so a named
 *  profile's override reaches its probe. */
export function detectCodexDirect(
  direct: DirectWiring,
  ghToken: string | null,
  credential: CredentialWiring,
  profile: Profile,
  deps?: DirectProbeDeps,
): Promise<boolean> {
  return probeDirectWorks(
    CODEX_PROBE,
    (tmpHome) => writeCodexProbeConfig(tmpHome, direct, credential),
    ghToken === null
      ? null
      : directSmoke(CODEX_ENDPOINT_SMOKE, ghToken, direct.directHeaders, direct.directBaseUrl, {
          fetchImpl: deps?.fetchImpl,
          pinnedModel:
            new CopilotEnvConfig().resolve("probe.codex-model", { profile }).value ?? null,
        }),
    deps,
  );
}
