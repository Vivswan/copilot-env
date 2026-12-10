// The Copilot tables grok's picker gains: the wiring renders them from Copilot's catalog through
// the shared picker (../wiring/picker.ts), since grok 1.0.106 fetches no model list from a table's
// base_url; the `grok.models` key names them outright (configuredPicker). grok's built-ins stay.
import { configSetCommand } from "../../store/env_config.ts";
import type { Profile } from "../../store/profile.ts";
import { type PickerReadiness, pickerReadiness } from "../wiring/rendering.ts";
import { grokSyncCommand } from "./paths.ts";

/** What an empty picker meant on grok 1.0.106 (the probe, 2026-12-09): with no table to select,
 *  grok picked its built-in grok-4.6, posted unauthenticated to cli-chat-proxy.grok.com, and
 *  exited 1 on the 401. */
export const EMPTY_PICKER_EVIDENCE =
  "grok falls back to its built-in grok-4.6 at xAI and fails the first prompt (seen on 1.0.106: a 401, exit 1)";

/** The shared picker verdict in grok's words (../wiring/rendering.ts pickerReadiness). */
export function grokPickerReadiness(models: readonly string[], profile: Profile): PickerReadiness {
  return pickerReadiness(models, {
    label: "Grok",
    evidence: EMPTY_PICKER_EVIDENCE,
    repair: grokSyncCommand(profile),
    alternative: configSetCommand("grok.models", "<id,...>", profile),
  });
}
