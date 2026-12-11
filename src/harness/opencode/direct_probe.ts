// The OpenCode arm of the Direct probe: the isolated `opencode run` under a throwaway config dir
// whose opencode.json holds one managed entry, the model under test, and a throwaway key file;
// and the endpoint smoke that judges the credential when no CLI is on the machine.
import { join } from "node:path";
import { directSmoke } from "../../copilot/endpoint_smoke.ts";
import * as fs from "../../lib/fs/facade.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { type DirectProbeDeps, type ProbeDescriptor, probeDirectWorks } from "../live_probe.ts";
import type { CredentialWiring } from "../wiring/credential.ts";
import { type DirectWiring, resolveHarnessDirectWiring } from "../wiring/direct.ts";
import { barePickerModel, CHAT_COMPLETIONS_SMOKE } from "../wiring/picker.ts";
import { managedOpencodeEntry } from "./config.ts";
import {
  MODEL_KEY,
  PROVIDER_ID,
  PROVIDERS_KEY,
  renderedOpencodeIntegrationId,
  selectionText,
} from "./inspect.ts";
import { OPENCODE_HEADLESS_ENV } from "./launch.ts";
import { OPENCODE_CONFIG_DIR_ENV, OPENCODE_DB_ENV, opencodeConfigPath } from "./paths.ts";

// The identity step's lines sit beside the probe engine's own (live_probe.ts), on stderr.
const logger = createStderrLogger();

/** The throwaway key file inside the probe's home, named by the hop's entry. */
const PROBE_KEY_FILE = "probe.key";

/** The throwaway home's files for one hop: the key file with the credential, and a config whose
 *  one entry carries the model under test, the fields a real Direct entry carries
 *  (managedOpencodeEntry), selected by `model`; `-m` must name a model the entry lists, so the
 *  config is written per hop, right before its spawn. */
function writeOpencodeProbeHome(
  tmpHome: string,
  direct: DirectWiring,
  token: string,
  model: string,
): void {
  const keyPath = join(tmpHome, PROBE_KEY_FILE);
  fs.mkdir(tmpHome);
  fs.writeText(keyPath, `${token}\n`, { mode: 0o600, secret: true });
  // The smoke's pick is a chat-completions model (CHAT_COMPLETIONS_SMOKE), so the hop's model is one.
  const entry = managedOpencodeEntry(
    [barePickerModel(model)],
    { mode: "direct", baseUrl: direct.directBaseUrl, integrationId: direct.directIntegrationId },
    keyPath,
  );
  const doc = { [PROVIDERS_KEY]: { [PROVIDER_ID]: entry }, [MODEL_KEY]: selectionText(model) };
  fs.writeText(opencodeConfigPath(tmpHome), `${JSON.stringify(doc, null, 2)}\n`, {
    detail: "OpenCode probe config",
  });
}

/** The OpenCode start: a private server (`--standalone`: the shared background service would
 *  answer from its own environment), a one-shot `run` with JSON output, the catalog pick pinned by
 *  `-m`, the throwaway home as the config dir and the database's dir, the project config left
 *  out, and no update check. */
function opencodeProbe(direct: DirectWiring, token: string): ProbeDescriptor {
  return {
    cli: "opencode",
    homeEnvVar: OPENCODE_CONFIG_DIR_ENV,
    updateCommand: "agent shell clis",
    args: (prompt, _home, model) => [
      "--standalone",
      "run",
      "--format",
      "json",
      ...(model === null ? [] : ["-m", selectionText(model)]),
      prompt,
    ],
    env: (home) => ({
      [OPENCODE_DB_ENV]: join(home, "opencode.db"),
      ...OPENCODE_HEADLESS_ENV,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    }),
    prepareHop: (home, model) => writeOpencodeProbeHome(home, direct, token, model),
  };
}

/** OpenCode's identity first (resolveHarnessDirectWiring), so the smoke and the start send what
 *  the write would bake; with no identity for this credential under OpenCode's User-Agent there is
 *  nothing to probe with and the verdict is the proxy, the reason said. With no opencode CLI on
 *  the machine the endpoint smoke judges the credential instead. False means the caller writes
 *  proxy. The probe's key file carries the credential VALUE: a named profile's token baked
 *  (`credential`), else the default's resolved credential (`ghToken`), since OpenCode runs no
 *  command of ours. The command shape is the default's subject (defaultProbeSubject), whose
 *  entry the resolution keeps; a named subject bakes its token and names no profile, so nothing is
 *  kept. */
export async function detectOpencodeDirect(
  direct: DirectWiring,
  ghToken: string | null,
  credential: CredentialWiring,
  deps?: DirectProbeDeps,
): Promise<boolean> {
  const token = credential.kind === "static" ? credential.token : ghToken;
  if (token === null) return false;
  const resolved = await resolveHarnessDirectWiring(direct, "opencode", token, {
    keeps: credential.kind === "command" ? renderedOpencodeIntegrationId(null) : null,
    fetchImpl: deps?.fetchImpl,
  });
  if (resolved.kind === "refused") {
    logger.log("  Probing GitHub Copilot Direct for opencode ...");
    logger.log(`    • ${resolved.refusal.fact} → using the local proxy`);
    return false;
  }
  const { wiring } = resolved;
  // The hop writes the throwaway home (opencodeProbe.prepareHop): the home needs nothing before it.
  return await probeDirectWorks(
    opencodeProbe(wiring, token),
    () => undefined,
    directSmoke(CHAT_COMPLETIONS_SMOKE, token, wiring.directHeaders, wiring.directBaseUrl, {
      fetchImpl: deps?.fetchImpl,
    }),
    deps,
  );
}
