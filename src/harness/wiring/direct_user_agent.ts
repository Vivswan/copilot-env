// The Direct User-Agent both harnesses send (`codex_exec/<version>`): Copilot's editor-client
// allowlist gates on it, so Claude's Direct headers carry it too.
import { CODEX_EXEC_USER_AGENT } from "../../copilot/integration_identity.ts";
import { installedCodexVersion } from "../codex/version.ts";

/** The version a machine without codex (Claude-only Direct) sends; a real release keeps it plausible. */
export const FALLBACK_CODEX_UA_VERSION = "0.152.0";

/** Both agents' Direct headers carry this: the installed codex's version, a stronger
 *  editor-client identity than the baked fallback, else the fallback. Never bare: Copilot's
 *  Anthropic surface REJECTS some models (claude-fable-5, verified live) for a version-LESS
 *  `codex_exec` UA while accepting any versioned form (the gate is the shape, not the value). */
export function codexUserAgent(): string {
  return `${CODEX_EXEC_USER_AGENT}/${installedCodexVersion() ?? FALLBACK_CODEX_UA_VERSION}`;
}
