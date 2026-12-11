// The Copilot models OpenCode's picker gains: the wiring renders them into the managed provider
// entry from Copilot's catalog through the shared picker (../wiring/picker.ts), since OpenCode
// 2.5.1 fetches no model list from a custom provider's baseURL ("Custom providers must list
// models explicitly"); the `opencode.models` key names them outright (configuredPicker).
import { configSetCommand } from "../../store/env_config.ts";
import type { Profile } from "../../store/profile.ts";
import type { PickerWire } from "../wiring/picker.ts";
import { type PickerReadiness, pickerReadiness } from "../wiring/rendering.ts";
import { opencodeSyncCommand } from "./paths.ts";

/** The wires OpenCode posts to Copilot, in the precedence OpenCode's own Copilot provider routes a model by (2.5.1): the anthropic messages wire for a model listing `/v1/messages`, else the responses wire, else chat completions. */
export const OPENCODE_PICKER_WIRES: readonly PickerWire[] = ["messages", "responses", "chat"];

/** What an empty picker means on OpenCode 2.5.1 (observed 2026-12-10): no entry is rendered, so `opencode models` lists no Copilot model and a `-m copilot-env/<id>` exits 1 with `Model unavailable`. */
export const EMPTY_PICKER_EVIDENCE =
  "OpenCode lists no Copilot model under copilot-env and a run through it fails with `Model unavailable` (seen on 2.5.1: exit 1)";

/** The shared picker verdict in OpenCode's words (../wiring/rendering.ts pickerReadiness). */
export function opencodePickerReadiness(
  models: readonly string[],
  profile: Profile,
): PickerReadiness {
  return pickerReadiness(models, {
    label: "OpenCode",
    evidence: EMPTY_PICKER_EVIDENCE,
    repair: opencodeSyncCommand(profile),
    alternative: configSetCommand("opencode.models", "<id,...>", profile),
  });
}
