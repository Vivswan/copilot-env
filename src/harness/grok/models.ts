// The Copilot tables grok's picker gains: the wiring renders them from Copilot's catalog through
// the shared picker (../wiring/picker.ts), since grok 1.0.106 fetches no model list from a table's
// base_url; the `grok.models` key names them outright (configuredPicker). grok's built-ins stay,
// a table under a built-in's id standing in for it.
import { configSetCommand } from "../../store/env_config.ts";
import type { Profile } from "../../store/profile.ts";
import type { PickerWire } from "../wiring/picker.ts";
import { type PickerReadiness, pickerReadiness } from "../wiring/rendering.ts";
import { grokSyncCommand } from "./paths.ts";

/** The wires grok posts to Copilot, each table's `api_backend` following the one its model lists: a model listing `/chat/completions` renders a chat-completions table, one listing `/responses` alone a responses table. */
export const GROK_PICKER_WIRES: readonly PickerWire[] = ["chat", "responses"];

/** grok 1.0.106's own default model: what an empty picker and an unset `[models]` role fall to. */
export const GROK_DEFAULT_MODEL = "grok-4.6";

/** grok 1.0.106's built-in xAI models (`grok models` in a bare home, 2026-12-10). A managed table
 *  under one of these ids takes the built-in's place while it stands: `grok models` lists the id
 *  once and a `-m` posts to the table (observed). */
const GROK_BUILTIN_MODELS: readonly string[] = [GROK_DEFAULT_MODEL, "grok-4.5"];

/** What an empty picker meant on grok 1.0.106 (the probe, 2026-12-09): with no table to select, grok picked its built-in grok-4.6, posted unauthenticated to cli-chat-proxy.grok.com, and exited 1 on the 401. */
export const EMPTY_PICKER_EVIDENCE = `grok falls back to its built-in ${GROK_DEFAULT_MODEL} at xAI and fails the first prompt (seen on 1.0.106: a 401, exit 1)`;

/** The picker ids that stand in for a grok built-in of the same id. */
export function shadowedBuiltins(models: readonly string[]): string[] {
  return models.filter((id) => GROK_BUILTIN_MODELS.includes(id));
}

/** The shared picker verdict in grok's words (../wiring/rendering.ts pickerReadiness). */
export function grokPickerReadiness(models: readonly string[], profile: Profile): PickerReadiness {
  return pickerReadiness(models, {
    label: "Grok",
    evidence: EMPTY_PICKER_EVIDENCE,
    repair: grokSyncCommand(profile),
    alternative: configSetCommand("grok.models", "<id,...>", profile),
  });
}
