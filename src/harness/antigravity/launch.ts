// The `ag` / `agx` start as a plan (../harness.ts): the rendering the wiring step just stored laid
// over the shell's, every inherited spelling scrubbed first so a shell export for the default can
// never answer for a named profile.

import { ScannableError } from "../../lib/terminal/message.ts";
import type { Profile } from "../../store/profile.ts";
import { type HarnessLaunch, jsonEvents, type LaunchPlan, type LiveLaunch } from "../harness.ts";
import { PROBE_PROMPT } from "../live_probe.ts";
import {
  EMPTY_PICKER_EVIDENCE,
  GATEWAY_ENV_NAMES,
  type GatewayEnv,
  pickerReadiness,
  readGatewayEnv,
} from "./env.ts";
import { antigravitySyncCommand } from "./paths.ts";

/** agy's own `--dangerously-skip-permissions` (agy 1.5.25), the `agx` start's addition. */
const ANTIGRAVITY_RELAXED_FLAG = "--dangerously-skip-permissions";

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
      actions: [[antigravitySyncCommand(profile), "render it, then launch again"]],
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

/** Antigravity's `ag` / `agx` start; a named rewire failure aborts, since a stale key is a refused request. */
export const antigravityLaunch: HarnessLaunch = {
  letters: { plain: "ag", relaxed: "agx" },
  namedRewireFailure: "abort",
  plan({ profile, relaxed, args }): LaunchPlan {
    return {
      command: "agy",
      args: [...(relaxed ? [ANTIGRAVITY_RELAXED_FLAG] : []), ...args],
      env: launchGatewayEnv(profile),
      scrub: [...GATEWAY_ENV_NAMES],
    };
  },
};

/** The user's real agy start (`ag`, `ag --profile`) as a one-shot `-p` in plan mode with JSON
 *  output: the profile's rendering laid over the shell's, every inherited spelling scrubbed as the
 *  launcher scrubs it. */
export function antigravityLiveLaunch(env: GatewayEnv): LiveLaunch {
  return {
    cli: "agy",
    args: ["--mode", "plan", "--output-format", "json", "-p", PROBE_PROMPT],
    env,
    omitEnv: GATEWAY_ENV_NAMES,
    // `--output-format json` prints one object whose `status` is SUCCESS once a turn answered.
    answered: (stdout) => jsonEvents(stdout).some((event) => event.status === "SUCCESS"),
  };
}
