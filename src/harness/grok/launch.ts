// The `gk` / `gkx` start as a plan (../harness.ts): the profile's home pinned and its rendered
// credential laid over the shell's, every inherited spelling of the variables that could steer
// grok scrubbed first (GROK_SCRUB_ENV), so a shell export for the default never answers for a
// named profile. Each scrubbed variable can steer a run off the wiring or persist a secret:
//   XAI_API_KEY                    -> persisted into auth.json and sent to api.x.ai (seen on 1.0.106)
//   GROK_CODE_XAI_API_KEY          -> its documented alias (not exercised)
//   GROK_CONFIG, GROK_CONFIG_PATH  -> replace `[models] default`
//   the rest                       -> redirect the home, the model list, or the credential
// GROK_DEFAULT_MODEL stays: an explicit choice of the user's, judged by the start on the model grok
// WILL run, in grok 1.0.106's order: `-m` / `--model`, else that variable, else `[models] default`.
import { displayUrl } from "../../lib/net/display_url.ts";
import { ScannableError } from "../../lib/terminal/message.ts";
import { CopilotEnvState, type ProfileMode } from "../../store/env_state.ts";
import { agentProfileVerbCommand, type Profile } from "../../store/profile.ts";
import { type HarnessLaunch, jsonEvents, type LaunchPlan, type LiveLaunch } from "../harness.ts";
import { PROBE_PROMPT } from "../live_probe.ts";
import { GROK_API_KEY_ENV, type GrokEnv } from "./env.ts";
import {
  type GrokWiringStatus,
  grokOtherDetail,
  inspectGrokProfile,
  MODELS_KEY,
} from "./inspect.ts";
import { EMPTY_PICKER_EVIDENCE, grokPickerReadiness } from "./models.ts";
import { GROK_HOME_ENV, grokHomeFor } from "./paths.ts";

/** grok's own auto-approve flag (`grok --help`, grok 1.0.106), the `gkx` start's addition. */
const GROK_RELAXED_FLAG = "--always-approve";

/** grok's own default-model override (grok 1.0.106 docs): second in its selection order, after a model flag and before `[models] default`. */
const GROK_DEFAULT_MODEL_ENV = "GROK_DEFAULT_MODEL";

/** grok's model flag spellings (`grok --help`, 1.0.106, a clap parser): `-m <id>`, `-m<id>`, `-m=<id>`, `--model <id>`, `--model=<id>`; the last on the line wins. */
const MODEL_FLAGS: ReadonlySet<string> = new Set(["-m", "--model"]);

/** Dropped from every start of ours before the plan's own values land. */
export const GROK_SCRUB_ENV = [
  GROK_HOME_ENV,
  GROK_API_KEY_ENV,
  "XAI_API_KEY",
  "GROK_CODE_XAI_API_KEY",
  "GROK_CONFIG",
  "GROK_CONFIG_PATH",
  "GROK_MODELS_BASE_URL",
  "GROK_MODELS_LIST_URL",
  "GROK_AUTH_PROVIDER_COMMAND",
] as const;

/** grok 1.0.106's auto-updater off: its ACP start (`grok agent stdio`) otherwise re-links `agent`, copilot-env's own command, in its bin dir, and `[cli] auto_update = false` does not stop it (2026-12-10). */
export const GROK_UPDATER_OFF_ENV = { GROK_DISABLE_AUTOUPDATER: "1" } as const;

/** The environment a start composes its child from: the profile's home and the rendered credential. */
type GrokLaunchEnv = Record<typeof GROK_HOME_ENV, string> & GrokEnv;

/** A start the wiring supports: its environment, and the model that answers it. */
export interface GrokLaunchable {
  /** The child's environment: the profile's home and the rendered credential over the shell's. */
  env: GrokLaunchEnv;

  /** The effective selection: the table grok runs this start through, and what the live probe pins. */
  model: string;
}

/** What a start brings beside the file: the user's arguments (a model flag among them), the
 *  shell's override, and the mode the profile's slot records (null: none recorded). */
export interface LaunchChoice {
  args: readonly string[];
  shellOverride: string | null;
  recordedMode: ProfileMode | null;
}

/** The shell's GROK_DEFAULT_MODEL as a choice; an empty export is none. */
function shellModelOverride(): string | null {
  const value = process.env[GROK_DEFAULT_MODEL_ENV];
  return value === undefined || value === "" ? null : value;
}

/** The mode the profile's slot records: what the launch and the env export hold the wiring to. */
function recordedMode(profile: Profile): ProfileMode | null {
  return new CopilotEnvState().readProfileSlot(profile).mode;
}

/** The choice `agent profile env` judges: no arguments, the shell's override, the slot's mode. */
export function envChoice(profile: Profile): LaunchChoice {
  return { args: [], shellOverride: shellModelOverride(), recordedMode: recordedMode(profile) };
}

/** The choice the live probe judges: it drops the shell's override and pins the file's selection. */
function liveChoice(profile: Profile): LaunchChoice {
  return { args: [], shellOverride: null, recordedMode: recordedMode(profile) };
}

/** The model the user's arguments name (MODEL_FLAGS, attached forms included), or null; a `--`
 *  ends the flags, so what follows it is grok's positional text, never a model. */
function modelArgument(args: readonly string[]): string | null {
  let chosen: string | null = null;
  for (const [index, arg] of args.entries()) {
    if (arg === "--") break;
    if (MODEL_FLAGS.has(arg)) chosen = args[index + 1] ?? chosen;
    else if (arg.startsWith("--model=")) chosen = arg.slice("--model=".length);
    else if (arg.startsWith("-m") && !arg.startsWith("--")) chosen = arg.slice(2).replace(/^=/, "");
  }
  return chosen;
}

/** What the start names beyond the file: the flag's model, else the shell's, else null (the file's default). */
type Explicit = { model: string; source: "flag" | "shell" } | null;

function explicitChoice(choice: LaunchChoice): Explicit {
  const argument = modelArgument(choice.args);
  if (argument !== null) return { model: argument, source: "flag" };
  return choice.shellOverride === null ? null : { model: choice.shellOverride, source: "shell" };
}

function refusal(
  headline: string,
  evidence: string[],
  actions: [string, string][],
): ScannableError {
  return new ScannableError({ headline, evidence, lead: "Fix:", actions });
}

/** The wiring a start takes (launchable), or the refusal naming the wiring that stores one. */
type Verdict =
  | { kind: "launch"; launchable: GrokLaunchable }
  | { kind: "refused"; error: ScannableError };

/** An "other" verdict: a file the readers refuse, or a selection that is not ours. */
function refuseOther(
  who: string,
  status: GrokWiringStatus & { providerMode: "other" },
  configPath: string,
  envPath: string,
  sync: string,
): ScannableError {
  const { line, repair } = grokOtherDetail(status, configPath, envPath);
  const readable =
    status.otherReason === "custom" ||
    status.otherReason === "table" ||
    status.otherReason === "disabled";
  return refusal(
    readable
      ? `${who}'s Grok selection is not copilot-env's.`
      : `${who}'s Grok wiring cannot be read.`,
    [line],
    [[`${repair} ${sync}`, "and launch again"]],
  );
}

/** The two files a judgment names. */
interface WiringPaths {
  configPath: string;
  envPath: string;
}

/** An explicit choice outside the picker, refused by its source: grok would answer through its
 *  own sign-in and pass for Copilot. */
function refuseOutsidePicker(
  who: string,
  explicit: NonNullable<Explicit>,
  models: string[],
): ScannableError {
  const picker = `names no table of ours (the picker is ${models.join(", ")})`;
  return refusal(
    `${who}'s start would answer through ${explicit.model}, not Copilot.`,
    [
      explicit.source === "flag"
        ? `\`-m ${explicit.model}\` ${picker}`
        : `the shell's ${GROK_DEFAULT_MODEL_ENV}=${explicit.model} ${picker}`,
    ],
    [
      explicit.source === "flag"
        ? ["pick one of the picker's ids", "then launch again"]
        : [
            `unset ${GROK_DEFAULT_MODEL_ENV}`,
            "or point it at one of the picker's ids, then launch again",
          ],
    ],
  );
}

/** A status (read for the effective selection) as a wiring the start could take, or the refusal:
 *  a file the readers refuse, nothing rendered (the first wiring is due), an empty picker (grok
 *  would fall back to xAI and fail), an explicit choice outside the picker, a selection that is
 *  not ours (grok would answer through its own provider and pass for Copilot), tables with no
 *  selection. */
function wiredOrRefused(
  who: string,
  profile: Profile,
  status: GrokWiringStatus,
  paths: WiringPaths,
  explicit: Explicit,
): (GrokWiringStatus & { wired: true }) | ScannableError {
  const sync = agentProfileVerbCommand(profile, "sync");
  if (status.providerMode === "other" && status.otherReason !== "custom") {
    return refuseOther(who, status, paths.configPath, paths.envPath, sync);
  }
  if (!status.wired && status.credential === "none") {
    return refusal(
      `${who} has no Grok wiring yet.`,
      [`${paths.configPath} holds no selection of ours and ${paths.envPath} is absent`],
      [[sync, "render it, then launch again"]],
    );
  }
  const picker = grokPickerReadiness(status.models, profile);
  if (picker.kind === "empty") {
    return refusal(
      `${who}'s Grok picker is empty.`,
      [EMPTY_PICKER_EVIDENCE],
      [
        [picker.repair, "fetch the picker, then launch again"],
        [picker.alternative, "or name the models"],
      ],
    );
  }
  if (explicit !== null && !status.models.includes(explicit.model)) {
    return refuseOutsidePicker(who, explicit, status.models);
  }
  if (status.providerMode === "other") {
    return refuseOther(who, status, paths.configPath, paths.envPath, sync);
  }
  if (!status.wired) {
    return refusal(
      `${who}'s Grok wiring has no selection.`,
      [`${paths.configPath} has no [${MODELS_KEY}] default`],
      [[sync, "render it, then launch again"]],
    );
  }
  return status;
}

/** The chosen table against the profile: the mode its slot records, and this profile's route.
 *  Null when the start may run through it. */
function refuseTable(
  who: string,
  judged: GrokWiringStatus & { wired: true },
  choice: LaunchChoice,
  sync: string,
): ScannableError | null {
  if (choice.recordedMode !== null && judged.providerMode !== choice.recordedMode) {
    return refusal(
      `${who}'s Grok wiring is out of step with its recorded mode.`,
      [
        `the selected table posts ${judged.providerMode}, the profile records ${choice.recordedMode}`,
      ],
      [[sync, "re-render it from the recorded mode, then launch again"]],
    );
  }
  if (!judged.baseUrlMatches) {
    return refusal(
      `${who}'s Grok selection posts elsewhere.`,
      [
        `${judged.selected} sends to ${displayUrl(judged.baseUrl)}, not this profile's Copilot route`,
      ],
      [[sync, "re-render it, then launch again"]],
    );
  }
  return null;
}

/** The wiring a start composes its child from, or the refusal naming the repair. The model grok
 *  will run is resolved first (the flag, else the shell's override, else the file's default) and
 *  ITS table alone is judged: the file's shape around it (wiredOrRefused), the recorded mode and
 *  the route (refuseTable), then the rendering. The credential goes to the table that receives
 *  the request, whichever selection names it; a broken default beside a sound `-m` never refuses. */
function judgeGrokLaunch(profile: Profile, choice: LaunchChoice): Verdict {
  const who = profile === null ? "the default profile" : `profile '${profile}'`;
  const home = grokHomeFor(profile);
  const sync = agentProfileVerbCommand(profile, "sync");
  const explicit = explicitChoice(choice);
  const { configPath, envPath, status } = inspectGrokProfile(
    home,
    profile,
    undefined,
    explicit?.model ?? null,
  );
  const judged = wiredOrRefused(who, profile, status, { configPath, envPath }, explicit);
  if (judged instanceof ScannableError) return { kind: "refused", error: judged };
  const model = judged.selected;
  const refused = refuseTable(who, judged, choice, sync);
  if (refused !== null) return { kind: "refused", error: refused };
  if (judged.env === null) {
    return {
      kind: "refused",
      error: refusal(
        `${who}'s Grok rendering is missing.`,
        [`${envPath} is absent: grok would send no credential`],
        [[sync, "render it, then launch again"]],
      ),
    };
  }
  return {
    kind: "launch",
    launchable: { env: { [GROK_HOME_ENV]: home, ...judged.env }, model },
  };
}

/** The start's wiring, or the refusal thrown (the `gk` start's own words on stderr). */
export function launchGrokEnv(profile: Profile, choice: LaunchChoice): GrokLaunchable {
  const verdict = judgeGrokLaunch(profile, choice);
  if (verdict.kind === "refused") throw verdict.error;
  return verdict.launchable;
}

/** The same judgment as a value, for the readers that say the refusal in their own words (the
 *  health seam, which judges the live probe's choice, and `agent profile env`). */
export function grokLaunchable(
  profile: Profile,
  choice: LaunchChoice = liveChoice(profile),
): GrokLaunchable | { refused: string } {
  const verdict = judgeGrokLaunch(profile, choice);
  return verdict.kind === "launch" ? verdict.launchable : { refused: verdict.error.message };
}

/** Grok's `gk` / `gkx` start; a named rewire failure aborts, since a stale key is a refused request. */
export const grokLaunch: HarnessLaunch = {
  letters: { plain: "gk", relaxed: "gkx" },
  namedRewireFailure: "abort",
  plan({ profile, mode, relaxed, args }): LaunchPlan {
    const choice: LaunchChoice = {
      args,
      shellOverride: shellModelOverride(),
      recordedMode: mode === "none" ? null : mode,
    };
    return {
      command: "grok",
      args: [...(relaxed ? [GROK_RELAXED_FLAG] : []), ...args],
      env: { ...launchGrokEnv(profile, choice).env, ...GROK_UPDATER_OFF_ENV },
      scrub: [...GROK_SCRUB_ENV],
    };
  },
};

/** A headless turn answered: grok 1.0.106 prints one object with `type` result, `subtype`
 *  success, and `is_error` false (the probe, 2026-12-09); the vendor's headless guide documents
 *  one JSON object, read here as `text` with `stopReason` end_turn. Either shape counts, and a
 *  `type` of error (1.0.106's failure record, exit 1) never does. */
function grokAnswered(stdout: string): boolean {
  return jsonEvents(stdout).some((event) => {
    if (event.type === "error") return false;
    if (event.type === "result" && event.subtype === "success" && event.is_error === false) {
      return true;
    }
    return (
      event.stopReason === "end_turn" && typeof event.text === "string" && event.text.trim() !== ""
    );
  });
}

/** The user's real grok start (`gk`, `gk --profile`) as a one-shot `-p` with JSON output under
 *  the profile's home and rendering, every inherited spelling scrubbed as the launcher scrubs it,
 *  the judged selection pinned by `-m` and the shell's GROK_DEFAULT_MODEL dropped: the probe
 *  credits our wiring, so our model is the one that answers. */
export function grokLiveLaunch(launchable: GrokLaunchable): LiveLaunch {
  return {
    args: ["-p", PROBE_PROMPT, "-m", launchable.model, "--output-format", "json"],
    env: { ...launchable.env, ...GROK_UPDATER_OFF_ENV },
    omitEnv: [...GROK_SCRUB_ENV, GROK_DEFAULT_MODEL_ENV],
    answered: grokAnswered,
  };
}
