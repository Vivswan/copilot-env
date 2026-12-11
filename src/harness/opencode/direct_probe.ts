// The OpenCode arm of the Direct probe: the isolated `opencode run` under a throwaway config dir
// whose opencode.json holds one managed entry, the model under test, and a throwaway key file;
// and the endpoint smoke that judges the credential when no CLI is on the machine.
import { join } from "node:path";
import { directSmoke, type EndpointSmoke } from "../../copilot/endpoint_smoke.ts";
import * as fs from "../../lib/fs/facade.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { type DirectProbeDeps, type ProbeDescriptor, probeDirectWorks } from "../live_probe.ts";
import type { CredentialWiring } from "../wiring/credential.ts";
import { type DirectWiring, resolveHarnessDirectWiring } from "../wiring/direct.ts";
import {
  barePickerModel,
  CHAT_COMPLETIONS_SMOKE,
  type PickerModel,
  pickerModels,
} from "../wiring/picker.ts";
import { managedOpencodeEntry } from "./config.ts";
import {
  MODEL_KEY,
  PROVIDER_ID,
  PROVIDERS_KEY,
  renderedOpencodeIntegrationId,
  selectionText,
} from "./inspect.ts";
import { opencodeAnswered } from "./launch.ts";
import { OPENCODE_PICKER_WIRES } from "./models.ts";
import { OPENCODE_CONFIG_DIR_ENV, opencodeConfigPath, opencodeScratchRoots } from "./paths.ts";

// The identity step's lines sit beside the probe engine's own (live_probe.ts), on stderr.
const logger = createStderrLogger();

/** The throwaway key file inside the probe's home, named by the hop's entry. */
const PROBE_KEY_FILE = "probe.key";

/** The shared chat smoke (the CLI-absent ping posts to the chat route, so the pick is the cheapest
 *  model listing it, which OpenCode's picker always holds), with OpenCode's picker read off the
 *  same catalog body into `seen`, so the hop renders the pick on the wire OpenCode's precedence
 *  gives it (a messages model stays a messages model). */
function opencodeSmoke(seen: Map<string, PickerModel>): EndpointSmoke {
  return {
    ...CHAT_COMPLETIONS_SMOKE,
    pickModel: (body) => {
      for (const model of pickerModels(body, OPENCODE_PICKER_WIRES)) seen.set(model.id, model);
      return CHAT_COMPLETIONS_SMOKE.pickModel(body);
    },
  };
}

/** The throwaway home's files for one hop: the key file with the credential, and a config whose
 *  one entry carries the model under test on the wire it lists, the fields a real Direct entry
 *  carries (managedOpencodeEntry), selected by `model`; `-m` must name a model the entry lists,
 *  so the config is written per hop, right before its spawn. */
function writeOpencodeProbeHome(
  tmpHome: string,
  direct: DirectWiring,
  token: string,
  model: PickerModel,
): void {
  const keyPath = join(tmpHome, PROBE_KEY_FILE);
  fs.mkdir(tmpHome);
  fs.writeText(keyPath, `${token}\n`, { mode: 0o600, secret: true });
  const entry = managedOpencodeEntry(
    [model],
    { mode: "direct", baseUrl: direct.directBaseUrl, integrationId: direct.directIntegrationId },
    keyPath,
  );
  const doc = { [PROVIDERS_KEY]: { [PROVIDER_ID]: entry }, [MODEL_KEY]: selectionText(model.id) };
  fs.writeText(opencodeConfigPath(tmpHome), `${JSON.stringify(doc, null, 2)}\n`, {
    detail: "OpenCode probe config",
  });
}

/** The OpenCode start: a private server (`--standalone`: the shared background service would
 *  answer from its own environment), a one-shot `run` with JSON output, the catalog pick pinned by
 *  `-m`, every root OpenCode writes under moved into the throwaway home (opencodeScratchRoots: the
 *  config dir, the database, the XDG roots, the temp root), the project config left out, no update
 *  check, and the reply judged as the health live probe judges it (a text event, no error event:
 *  `run` can exit 0 on no text). `seen` is the smoke's catalog read, so the hop renders its model
 *  on the wire the catalog lists; a model the smoke never saw (none today) lands on the chat wire. */
function opencodeProbe(
  direct: DirectWiring,
  token: string,
  seen: ReadonlyMap<string, PickerModel>,
): ProbeDescriptor {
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
    env: (home) => opencodeScratchRoots(home),
    prepareHop: (home, model) =>
      writeOpencodeProbeHome(home, direct, token, seen.get(model) ?? barePickerModel(model)),
    answered: opencodeAnswered,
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
  const seen = new Map<string, PickerModel>();
  // The hop writes the throwaway home (opencodeProbe.prepareHop): the home needs nothing before it.
  return await probeDirectWorks(
    opencodeProbe(wiring, token, seen),
    () => undefined,
    directSmoke(opencodeSmoke(seen), token, wiring.directHeaders, wiring.directBaseUrl, {
      fetchImpl: deps?.fetchImpl,
    }),
    deps,
  );
}
