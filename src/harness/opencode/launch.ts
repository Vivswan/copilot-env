// The `oc` / `ocx` start as a plan (../harness.ts): `--standalone` on every start copilot-env
// makes (the shared background service keeps the environment and config of its first start, so
// a named profile's home or a fresh key could be served stale), the profile's home pinned for a
// named profile, and every inherited variable that could steer OpenCode off the wiring scrubbed
// first (OPENCODE_SCRUB_ENV), so a shell export for the default never answers for a named profile.
//   OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT, OPENCODE_CLI_CONFIG_CONTENT -> another config layered over the file
//   OPENCODE_CONFIG_DIR, OPENCODE_DB -> the home and the database (a named start sets its own after)
// The model OpenCode will run is `-m` / `--model`, else the file's `model` key; `--continue`
// resumes a session's own model and is the user's.

import { displayUrl } from "../../lib/net/display_url.ts";
import { ScannableError } from "../../lib/terminal/message.ts";
import { isRecord } from "../../lib/text/json.ts";
import { CopilotEnvState, type ProfileMode } from "../../store/env_state.ts";
import { agentProfileVerbCommand, type Profile } from "../../store/profile.ts";
import { type HarnessLaunch, jsonEvents, type LaunchPlan, type LiveLaunch } from "../harness.ts";
import { PROBE_PROMPT } from "../live_probe.ts";
import {
  inspectOpencodeProfile,
  MODEL_KEY,
  type OpencodeWiringStatus,
  opencodeOtherDetail,
  PROVIDER_ID,
  parseModelRef,
  selectionText,
} from "./inspect.ts";
import { EMPTY_PICKER_EVIDENCE, opencodePickerReadiness } from "./models.ts";
import {
  isManagedOpencodeDb,
  isManagedOpencodeHome,
  OPENCODE_CONFIG_DIR_ENV,
  OPENCODE_DB_ENV,
  OPENCODE_HEADLESS_ENV,
  OPENCODE_PROJECT_CONFIG_OFF_ENV,
  opencodeConfigDir,
  opencodeDbPath,
} from "./paths.ts";

/** OpenCode's own permission flag (`opencode --help`, 2.5.1), the `ocx` start's addition. */
const OPENCODE_RELAXED_FLAG = "--auto";

/** A private server for the run instead of the shared background service (`opencode --help`, 2.5.1). */
const STANDALONE_FLAG = "--standalone";

/** Dropped from every start of ours before the plan's own values land: the config overrides, the home pair, and `OPENCODE_CLIENT`, which would move the User-Agent off the `/cli` the identity was resolved under. */
const OPENCODE_SCRUB_ENV = [
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CLI_CONFIG_CONTENT",
  "OPENCODE_CLIENT",
  OPENCODE_CONFIG_DIR_ENV,
  OPENCODE_DB_ENV,
] as const;

/** A start the wiring supports: its environment, and the model that answers it. */
export interface OpencodeLaunchable {
  /** The child's environment over the scrubbed shell: a named profile's home and database; the default's own exports, kept. */
  env: Record<string, string>;

  /** The effective selection: the model OpenCode runs this start through, and what the live probe pins. */
  model: string;
}

/** What a start brings beside the file: the user's arguments (a model flag among them) and the
 *  mode the profile's slot records (null: none recorded). */
export interface LaunchChoice {
  args: readonly string[];
  recordedMode: ProfileMode | null;
}

/** The mode the profile's slot records: what the launch and the live start hold the wiring to. */
function recordedMode(profile: Profile): ProfileMode | null {
  return new CopilotEnvState().readProfileSlot(profile).mode;
}

/** The choice the live probe and `agent profile env` judge: no arguments, the slot's mode. */
function plainChoice(profile: Profile): LaunchChoice {
  return { args: [], recordedMode: recordedMode(profile) };
}

/** The model flag's long spellings (`opencode run --help`, 2.5.1): `--model`, and the long form of its alias; the short `-m` ends a group of short flags (`-cm`), as OpenCode's lexer reads it. */
const LONG_MODEL_FLAGS: ReadonlySet<string> = new Set(["--m", "--model"]);

/** The model-flag occurrences one token carries, as OpenCode's lexer counts them: a long spelling
 *  is one, taking the inline value or the next token; a group of short flags is one per `m` letter,
 *  the last letter of the group taking the value and every earlier `m` missing its value (null);
 *  any other token carries none. `consumed` says whether the next token was taken as the value. */
function modelFlagOccurrences(
  token: string,
  next: string | undefined,
): { values: (string | null)[]; consumed: number } {
  const equals = token.indexOf("=");
  const flag = equals === -1 ? token : token.slice(0, equals);
  const following = next === undefined || next === "--" ? null : next;
  const taken = equals === -1 ? following : token.slice(equals + 1);
  const consumed = equals === -1 && taken !== null ? 1 : 0;
  if (LONG_MODEL_FLAGS.has(flag)) return { values: [taken], consumed };
  if (!/^-[A-Za-z]+$/.test(flag)) return { values: [], consumed: 0 };
  const letters = flag.slice(1);
  const values = [...letters].flatMap((letter, index) =>
    letter === "m" ? [index === letters.length - 1 ? taken : null] : [],
  );
  return { values, consumed: letters.endsWith("m") ? consumed : 0 };
}

/** The model ref the user's arguments name, or null, read as OpenCode's lexer reads them: each
 *  token split at its first `=`, the model flag's occurrences counted across every form first
 *  (modelFlagOccurrences), `--` ending the flags (what follows is OpenCode's positional text),
 *  every other token opaque (`-f=notes.md` is an attachment, never a model). More than one
 *  occurrence (a repeated flag, a `-mm` group), or one with no value (the end of the arguments,
 *  `--` next, an earlier letter of a group), names nothing here: the arguments go to OpenCode
 *  untouched and its own parser reports the duplicate or the missing value. Exactly one with an
 *  empty value (`--model=`, `-m ""`) is no override, as OpenCode takes it: the configured default
 *  is judged. */
function modelArgument(args: readonly string[]): string | null {
  const occurrences: (string | null)[] = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index] ?? "";
    if (token === "--") break;
    const read = modelFlagOccurrences(token, args[index + 1]);
    occurrences.push(...read.values);
    index += read.consumed;
  }
  const [only] = occurrences;
  return occurrences.length === 1 && only !== undefined && only !== null && only !== ""
    ? only
    : null;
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
  | { kind: "launch"; launchable: OpencodeLaunchable }
  | { kind: "refused"; error: ScannableError };

/** An "other" verdict: a file the readers refuse, or a selection that is not ours. */
function refuseOther(
  who: string,
  status: OpencodeWiringStatus & { providerMode: "other" },
  configPath: string,
  keyPath: string,
  sync: string,
): ScannableError {
  const { line, repair } = opencodeOtherDetail(status, configPath, keyPath);
  const readable =
    status.otherReason === "custom" ||
    status.otherReason === "unlisted" ||
    status.otherReason === "entry";
  return refusal(
    readable
      ? `${who}'s OpenCode selection is not copilot-env's.`
      : `${who}'s OpenCode wiring cannot be read.`,
    [line],
    [[`${repair} ${sync}`, "and launch again"]],
  );
}

/** The two files a judgment names. */
interface WiringPaths {
  configPath: string;
  keyPath: string;
}

/** A `-m` outside the managed entry, refused by its ref: OpenCode would answer through another
 *  provider and pass for Copilot, or refuse the run (Model unavailable). */
function refuseOutsidePicker(who: string, ref: string, models: string[]): ScannableError {
  return refusal(
    `${who}'s start would answer through ${ref}, not Copilot.`,
    [`\`-m ${ref}\` names no model of the managed entry (the picker is ${models.join(", ")})`],
    [[`pick \`-m ${selectionText("<id>")}\` for one of the picker's ids`, "then launch again"]],
  );
}

/** A status (read for the effective selection) as a wiring the start could take, or the refusal:
 *  a file the readers refuse, nothing rendered (the first wiring is due), an empty picker, a `-m`
 *  outside the picker, a selection that is not ours (OpenCode would answer through another
 *  provider and pass for Copilot), an entry with no selection. */
function wiredOrRefused(
  who: string,
  profile: Profile,
  status: OpencodeWiringStatus,
  paths: WiringPaths,
  explicit: string | null,
): (OpencodeWiringStatus & { wired: true }) | ScannableError {
  const sync = agentProfileVerbCommand(profile, "sync");
  if (status.providerMode === "other" && status.otherReason !== "custom") {
    if (status.otherReason !== "unlisted" || explicit === null) {
      return refuseOther(who, status, paths.configPath, paths.keyPath, sync);
    }
  }
  if (!status.wired && status.credential === "none") {
    return refusal(
      `${who} has no OpenCode wiring yet.`,
      [`${paths.configPath} holds no entry of ours and ${paths.keyPath} is absent`],
      [[sync, "render it, then launch again"]],
    );
  }
  const picker = opencodePickerReadiness(status.models, profile);
  if (picker.kind === "empty") {
    return refusal(
      `${who}'s OpenCode picker is empty.`,
      [EMPTY_PICKER_EVIDENCE],
      [
        [picker.repair, "fetch the picker, then launch again"],
        [picker.alternative, "or name the models"],
      ],
    );
  }
  if (explicit !== null && !status.models.includes(explicit)) {
    return refuseOutsidePicker(who, selectionText(explicit), status.models);
  }
  if (status.providerMode === "other") {
    return refuseOther(who, status, paths.configPath, paths.keyPath, sync);
  }
  if (!status.wired) {
    return refusal(
      `${who}'s OpenCode wiring has no selection.`,
      [`${paths.configPath} has no ${MODEL_KEY} key`],
      [[sync, "render it, then launch again"]],
    );
  }
  return status;
}

/** The chosen model against the profile: the mode its slot records, and this profile's route.
 *  Null when the start may run through it. */
function refuseEntry(
  who: string,
  judged: OpencodeWiringStatus & { wired: true },
  choice: LaunchChoice,
  sync: string,
): ScannableError | null {
  if (choice.recordedMode !== null && judged.providerMode !== choice.recordedMode) {
    return refusal(
      `${who}'s OpenCode wiring is out of step with its recorded mode.`,
      [
        `the managed entry posts ${judged.providerMode}, the profile records ${choice.recordedMode}`,
      ],
      [[sync, "re-render it from the recorded mode, then launch again"]],
    );
  }
  if (!judged.baseUrlMatches) {
    return refusal(
      `${who}'s OpenCode selection posts elsewhere.`,
      [
        `${judged.selected} sends to ${displayUrl(judged.baseUrl)}, not this profile's Copilot route`,
      ],
      [[sync, "re-render it, then launch again"]],
    );
  }
  return null;
}

/** The environment a start composes: a named profile's home and database; the default's own
 *  exports of the two, kept when they are not one of ours (the scrub takes every spelling first). */
function launchEnv(profile: Profile): Record<string, string> {
  if (profile !== null) {
    return {
      [OPENCODE_CONFIG_DIR_ENV]: opencodeConfigDir(profile),
      [OPENCODE_DB_ENV]: opencodeDbPath(profile),
    };
  }
  const env: Record<string, string> = {};
  const configDir = process.env[OPENCODE_CONFIG_DIR_ENV];
  if (configDir && !isManagedOpencodeHome(configDir)) env[OPENCODE_CONFIG_DIR_ENV] = configDir;
  const db = process.env[OPENCODE_DB_ENV];
  if (db && !isManagedOpencodeDb(db)) env[OPENCODE_DB_ENV] = db;
  return env;
}

/** The wiring a start composes its child from, or the refusal naming the repair. The model
 *  OpenCode will run is resolved first (the flag, else the file's `model`) and ITS entry alone is
 *  judged: the file's shape around it (wiredOrRefused), the recorded mode and the route
 *  (refuseEntry), then the key file. A `-m` naming another provider is refused before the file
 *  is read: OpenCode would answer through that provider. */
function judgeOpencodeLaunch(profile: Profile, choice: LaunchChoice): Verdict {
  const who = profile === null ? "the default profile" : `profile '${profile}'`;
  const sync = agentProfileVerbCommand(profile, "sync");
  const ref = modelArgument(choice.args);
  const explicit = ref === null ? null : parseModelRef(ref);
  if (ref !== null && explicit?.provider !== PROVIDER_ID) {
    return { kind: "refused", error: refuseOutsidePicker(who, ref, []) };
  }
  const { configPath, keyPath, status } = inspectOpencodeProfile(
    opencodeConfigDir(profile),
    profile,
    undefined,
    explicit?.id ?? null,
    explicit?.variant ?? null,
  );
  const judged = wiredOrRefused(
    who,
    profile,
    status,
    { configPath, keyPath },
    explicit?.id ?? null,
  );
  if (judged instanceof ScannableError) return { kind: "refused", error: judged };
  const refused = refuseEntry(who, judged, choice, sync);
  if (refused !== null) return { kind: "refused", error: refused };
  if (judged.token === null) {
    return {
      kind: "refused",
      error: refusal(
        `${who}'s OpenCode key file is missing.`,
        [`${keyPath} is absent: OpenCode would send no credential`],
        [[sync, "render it, then launch again"]],
      ),
    };
  }
  return { kind: "launch", launchable: { env: launchEnv(profile), model: judged.selected } };
}

/** The start's wiring, or the refusal thrown (the `oc` start's own words on stderr). */
export function launchOpencodeEnv(profile: Profile, choice: LaunchChoice): OpencodeLaunchable {
  const verdict = judgeOpencodeLaunch(profile, choice);
  if (verdict.kind === "refused") throw verdict.error;
  return verdict.launchable;
}

/** The same judgment as a value, for the readers that say the refusal in their own words (the
 *  health seam, which judges the live probe's choice, and `agent profile env`). */
export function opencodeLaunchable(
  profile: Profile,
  choice: LaunchChoice = plainChoice(profile),
): OpencodeLaunchable | { refused: string } {
  const verdict = judgeOpencodeLaunch(profile, choice);
  return verdict.kind === "launch" ? verdict.launchable : { refused: verdict.error.message };
}

/** OpenCode's `oc` / `ocx` start; a named rewire failure aborts, since a stale key is a refused request. */
export const opencodeLaunch: HarnessLaunch = {
  letters: { plain: "oc", relaxed: "ocx" },
  namedRewireFailure: "abort",
  plan({ profile, mode, relaxed, args }): LaunchPlan {
    const choice: LaunchChoice = { args, recordedMode: mode === "none" ? null : mode };
    return {
      command: "opencode",
      args: [STANDALONE_FLAG, ...(relaxed ? [OPENCODE_RELAXED_FLAG] : []), ...args],
      env: launchOpencodeEnv(profile, choice).env,
      scrub: [...OPENCODE_SCRUB_ENV],
    };
  },
};

/** A headless turn answered: OpenCode 2.5.1's `run --format json` prints one event per line, a
 *  `text` event carrying the model's text under `part.text` (observed 2026-12-10); an `error`
 *  event (a 401, an unknown model) never counts, whatever else printed. */
export function opencodeAnswered(stdout: string): boolean {
  const events = jsonEvents(stdout);
  if (events.some((event) => event.type === "error")) return false;
  return events.some(
    (event) =>
      event.type === "text" &&
      isRecord(event.part) &&
      typeof event.part.text === "string" &&
      event.part.text.trim() !== "",
  );
}

/** The user's real OpenCode start (`oc`, `oc --profile`) as a one-shot `run` with JSON output
 *  through the profile's home, every inherited spelling scrubbed as the launcher scrubs it, the
 *  judged selection pinned by `-m` and the project config left out (the probe credits our
 *  wiring, so our model is the one that answers, wherever health runs). */
export function opencodeLiveLaunch(launchable: OpencodeLaunchable): LiveLaunch {
  return {
    args: [
      STANDALONE_FLAG,
      "run",
      "--format",
      "json",
      "-m",
      selectionText(launchable.model),
      PROBE_PROMPT,
    ],
    env: { ...launchable.env, ...OPENCODE_HEADLESS_ENV, ...OPENCODE_PROJECT_CONFIG_OFF_ENV },
    omitEnv: [...OPENCODE_SCRUB_ENV],
    answered: opencodeAnswered,
  };
}
