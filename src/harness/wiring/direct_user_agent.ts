// What each harness sends Copilot as its client on Direct: the User-Agent its process carries
// and the header set built on it. Claude and Codex send `codex_exec/<version>` (Copilot's
// editor-client allowlist gates on it, so Claude's Direct headers carry it too); agy's own
// User-Agent is not overridable, so its header set is built on its family.
import { CODEX_EXEC_USER_AGENT, directClientHeaders } from "../../copilot/integration_identity.ts";
import { installedCodexVersion } from "../codex/version.ts";
import type { HarnessId } from "../harness.ts";

/** The version a machine without codex (Claude-only Direct) sends; a real release keeps it plausible. */
export const FALLBACK_CODEX_UA_VERSION = "0.152.0";

/** agy's own User-Agent family (`antigravity/cli/<version> (...)`), not overridable. */
export const ANTIGRAVITY_USER_AGENT = "antigravity/cli";

/** Claude's and Codex's Direct headers carry this: the installed codex's version, a stronger
 *  editor-client identity than the baked fallback, else the fallback. Never bare: Copilot's
 *  Anthropic surface REJECTS some models (claude-fable-5, verified live) for a version-LESS
 *  `codex_exec` UA while accepting any versioned form (the gate is the shape, not the value). */
export function codexUserAgent(): string {
  return `${CODEX_EXEC_USER_AGENT}/${installedCodexVersion() ?? FALLBACK_CODEX_UA_VERSION}`;
}

/** The User-Agent each harness sends on Direct: one entry per harness, so a new harness names its
 *  family here or does not compile. */
const DIRECT_USER_AGENTS: Record<HarnessId, () => string> = {
  claude: codexUserAgent,
  codex: codexUserAgent,
  antigravity: () => ANTIGRAVITY_USER_AGENT,
};

/** The User-Agent `harness` sends on Direct. */
export function harnessUserAgent(harness: HarnessId): string {
  return DIRECT_USER_AGENTS[harness]();
}

/** THE client header set `harness` sends under `integrationId`: its User-Agent through the one
 *  header builder, so a catalog read, a probe, and a health compare see the bytes its requests
 *  carry. */
export function harnessClientHeaders(
  harness: HarnessId,
  integrationId: string | null,
): Record<string, string> {
  return directClientHeaders(harnessUserAgent(harness), integrationId);
}
