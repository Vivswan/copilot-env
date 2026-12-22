// The Claude arm of the Direct probe: the isolated `claude --bare` start and the endpoint smoke
// that judges the credential when no CLI is on the machine.
import { directSmoke, type EndpointSmoke } from "../../copilot/endpoint_smoke.ts";
import { cheapestClaudeModel, newestClaudeModel } from "../../copilot/models/model_ids.ts";
import { parseCatalogModels } from "../../copilot/models/models.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import type { Profile } from "../../store/profile.ts";
import { type DirectProbeDeps, type ProbeDescriptor, probeDirectWorks } from "../live_probe.ts";
import type { CredentialWiring } from "../wiring/credential.ts";
import type { DirectWiring } from "../wiring/direct.ts";
import { configureClaudeConfig } from "./config.ts";
import { settingsPathFor } from "./paths.ts";

/** The Claude start: `--bare` auth through the apiKeyHelper alone, read as stream-json. */
export const CLAUDE_PROBE: ProbeDescriptor = {
  cli: "claude",
  homeEnvVar: "CLAUDE_CONFIG_DIR",
  updateCommand: "claude update",
  // --bare forces auth through the apiKeyHelper alone (no OAuth, no keychain), so a Claude
  // subscription login cannot make Direct look available when the managed path is broken.
  //
  //   --bare               -> also stops settings.json discovery from CLAUDE_CONFIG_DIR
  //   --settings <path>    -> the only auth path left; without it apiKeySource is "none"
  //   --model <id>         -> beats the CLI's built-in default (claude-opus-5[1m] at 2.1.x), an id
  //                           Copilot may not serve; the init event then reports exactly this id
  args: (prompt, home, model) => [
    "--bare",
    "--settings",
    settingsPathFor(home),
    ...(model === null ? [] : ["--model", model]),
    "--print",
    "--permission-mode",
    "plan",
    "--verbose",
    "--output-format",
    "stream-json",
    prompt,
  ],
};

/** The CLI's own alias, resolved inside it to an id it recognises (detectClaudeDirect says why). */
export const CLAUDE_HAIKU_ALIAS = "haiku";

/** Wire pick: the cheapest advertised claude model. CLI hops: the haiku alias, then the newest. */
export const CLAUDE_ENDPOINT_SMOKE: EndpointSmoke = {
  wire: "messages",
  pickModel: (body) => cheapestClaudeModel(parseCatalogModels(body)),
  cliAlias: CLAUDE_HAIKU_ALIAS,
  cliFallback: (body) => newestClaudeModel(parseCatalogModels(body)),
};

/** With no claude CLI on the machine the endpoint smoke judges the credential instead. False means
 *  the caller writes proxy. `credential` is the probe subject's: the resolver command, or a named
 *  profile's token baked. The CLI hops start at CLAUDE_HAIKU_ALIAS because the CLI sends
 *  `output_config.effort` for any model id it does not recognise, and Copilot rejects that for a
 *  model without the capability, so a Copilot catalog id can fail the smoke while Direct itself
 *  works; the wire proves on the cheapest advertised model (cheapestClaudeModel says why), and
 *  probeDirectWorks walks the alias, then the newest catalog model. The pinned model is `profile`'s
 *  own `probe.claude-model`, so a named profile's override reaches its probe. */
export function detectClaudeDirect(
  direct: DirectWiring,
  ghToken: string | null,
  credential: CredentialWiring,
  profile: Profile,
  deps?: DirectProbeDeps,
): Promise<boolean> {
  return probeDirectWorks(
    CLAUDE_PROBE,
    (tmpHome) => {
      // The scratch config is the probe's own: under a scratch dir the seam writes and plans nothing.
      configureClaudeConfig(tmpHome, { mode: "direct", direct, credential });
    },
    ghToken === null
      ? null
      : directSmoke(CLAUDE_ENDPOINT_SMOKE, ghToken, direct.directHeaders, direct.directBaseUrl, {
          fetchImpl: deps?.fetchImpl,
          pinnedModel:
            new CopilotEnvConfig().resolve("probe.claude-model", { profile }).value ?? null,
        }),
    deps,
  );
}
