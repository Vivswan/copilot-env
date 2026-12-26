// The `ag` / `agx` start as a plan (../harness.ts): the rendering the wiring step just stored laid
// over the shell's, every inherited spelling scrubbed first so a shell export for the default can
// never answer for a named profile. A Direct rendering adds the relay the launcher hosts for the
// child (src/copilot/direct_chat_relay.ts): agy's system message reaches Copilot in a shape it
// drops for the Claude models, and nothing else sits between the two on Direct.

import type { LaunchRelay } from "../../copilot/direct_chat_relay.ts";
import { ScannableError } from "../../lib/terminal/message.ts";
import { agentProfileVerbCommand, type Profile } from "../../store/profile.ts";
import { type HarnessLaunch, jsonEvents, type LaunchPlan, type LiveLaunch } from "../harness.ts";
import { PROBE_PROMPT } from "../live_probe.ts";
import {
  directGatewayOrigin,
  EMPTY_PICKER_EVIDENCE,
  GATEWAY_CA_CERT_ENV,
  GATEWAY_ENV_NAMES,
  GATEWAY_PROXY_URL_ENV,
  GATEWAY_URL_ENV,
  type GatewayEnv,
  pickerReadiness,
  readGatewayEnv,
} from "./env.ts";

/** agy's own `--dangerously-skip-permissions` (agy 1.5.25), the `agx` start's addition. */
const ANTIGRAVITY_RELAXED_FLAG = "--dangerously-skip-permissions";

/** Taken off every start: the rendering's variables, and agy's forward proxy and CA for its
 *  gateway hop, which is loopback under copilot-env in both modes (the relay or the daemon). */
const SCRUBBED_ENV_NAMES = [...GATEWAY_ENV_NAMES, GATEWAY_PROXY_URL_ENV, GATEWAY_CA_CERT_ENV];

/** The rendering a start composes its child from, or the refusal naming the wiring that stores one:
 *  none rendered, or a rendering whose picker is empty (pickerReadiness: agy would discover a model
 *  itself and fail the first prompt, with nothing of ours to explain it). */
export function launchGatewayEnv(profile: Profile): GatewayEnv {
  const who = profile === null ? "the default profile" : `profile '${profile}'`;
  const read = readGatewayEnv(profile);
  if (read.kind !== "env") {
    throw new ScannableError({
      headline: `${who} has no Antigravity rendering yet.`,
      evidence: [`the env file is ${read.kind}`],
      lead: "Fix:",
      actions: [[agentProfileVerbCommand(profile, "sync"), "render it, then launch again"]],
    });
  }
  const picker = pickerReadiness(read.env, profile);
  if (picker.kind === "empty") {
    throw new ScannableError({
      headline: `${who}'s Antigravity picker is empty.`,
      evidence: [EMPTY_PICKER_EVIDENCE],
      lead: "Fix:",
      actions: [
        [picker.repair, "fetch the picker, then launch again"],
        [picker.alternative, "or name the models"],
      ],
    });
  }
  return read.env;
}

/** The shell's value of an agy variable the relay takes over, or undefined when unset or blank. */
function shellValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** The relay a Direct rendering's start runs under: agy's gateway is a loopback relay to the
 *  Copilot host the rendering names, and the proxy and CA the shell set for agy's gateway hop
 *  move to the relay's Copilot hop. A proxy rendering has none: the daemon heals the same shape
 *  (src/proxy/preload/chat_system_text_preload.ts) and carries its own proxy environment. */
function gatewayRelay(env: GatewayEnv): LaunchRelay | undefined {
  const host = directGatewayOrigin(env[GATEWAY_URL_ENV]);
  if (host === null) return undefined;
  const proxy = shellValue(GATEWAY_PROXY_URL_ENV);
  const caFile = shellValue(GATEWAY_CA_CERT_ENV);
  return {
    upstream: host,
    variable: GATEWAY_URL_ENV,
    ...(proxy === undefined ? {} : { proxy }),
    ...(caFile === undefined ? {} : { caFile }),
  };
}

/** Antigravity's `ag` / `agx` start; a named rewire failure aborts, since a stale key is a refused request. */
export const antigravityLaunch: HarnessLaunch = {
  letters: { plain: "ag", relaxed: "agx" },
  namedRewireFailure: "abort",
  plan({ profile, relaxed, args }): LaunchPlan {
    const env = launchGatewayEnv(profile);
    return {
      command: "agy",
      args: [...(relaxed ? [ANTIGRAVITY_RELAXED_FLAG] : []), ...args],
      env,
      scrub: [...SCRUBBED_ENV_NAMES],
      relay: gatewayRelay(env),
    };
  },
};

/** The user's real agy start (`ag`, `ag --profile`) as a one-shot `-p` in plan mode with JSON
 *  output: the profile's rendering laid over the shell's, every inherited spelling scrubbed as the
 *  launcher scrubs it, under the relay the launcher would host. */
export function antigravityLiveLaunch(env: GatewayEnv): LiveLaunch {
  return {
    args: ["--mode", "plan", "--output-format", "json", "-p", PROBE_PROMPT],
    env,
    omitEnv: SCRUBBED_ENV_NAMES,
    relay: gatewayRelay(env),
    // `--output-format json` prints one object whose `status` is SUCCESS once a turn answered.
    answered: (stdout) => jsonEvents(stdout).some((event) => event.status === "SUCCESS"),
  };
}
