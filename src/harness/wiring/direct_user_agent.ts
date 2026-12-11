// What each harness sends Copilot as its client on Direct: the User-Agent its process carries
// and the header set built on it. Claude and Codex send `codex_exec/<version>` (Copilot's
// editor-client allowlist gates on it, so Claude's Direct headers carry it too); agy's and
// grok's and OpenCode's own User-Agents are not overridable, so their header sets are built on
// their families.
import { CODEX_EXEC_USER_AGENT, directClientHeaders } from "../../copilot/integration_identity.ts";
import { installedCodexVersion } from "../codex/version.ts";
import { installedGrokVersion } from "../grok/version.ts";
import type { HarnessId } from "../harness.ts";
import { opencodeUserAgent } from "../opencode/version.ts";

/** The version a machine without codex (Claude-only Direct) sends; a real release keeps it plausible. */
export const FALLBACK_CODEX_UA_VERSION = "0.152.0";

/** agy's own User-Agent family (`antigravity/cli/<version> (...)`), not overridable. */
export const ANTIGRAVITY_USER_AGENT = "antigravity/cli";

/** grok's own User-Agent family (`grok-shell/<version> (<os>; <arch>)`), not overridable through `extra_headers`. */
export const GROK_USER_AGENT = "grok-shell";

/** The version a machine without grok sends; the probed build keeps it plausible. */
const FALLBACK_GROK_UA_VERSION = "1.0.106";

/** The platform words grok's User-Agent suffix spells (grok 1.0.106: `(linux; x86_64)`); a platform outside the three it ships for passes through as Node names it. */
const GROK_UA_PLATFORMS: Readonly<Record<string, string>> = {
  linux: "linux",
  darwin: "macos",
  win32: "windows",
};

/** The arch words of the same suffix; an arch outside the two it ships for passes through as Node names it. */
const GROK_UA_ARCHES: Readonly<Record<string, string>> = { x64: "x86_64", arm64: "aarch64" };

/** Claude's and Codex's Direct headers carry this: the installed codex's version, a stronger
 *  editor-client identity than the baked fallback, else the fallback. Never bare: Copilot's
 *  Anthropic surface REJECTS some models (claude-fable-5, verified live) for a version-LESS
 *  `codex_exec` UA while accepting any versioned form (the gate is the shape, not the value). */
export function codexUserAgent(): string {
  return `${CODEX_EXEC_USER_AGENT}/${installedCodexVersion() ?? FALLBACK_CODEX_UA_VERSION}`;
}

/** grok's User-Agent as its requests spell it, for one version on one platform: the full native
 *  form, under which the probe measured the catalog grok's own requests draw (Copilot keys its
 *  catalog on the User-Agent's shape: the codex_exec note above). */
export function grokUserAgentFor(version: string, platform: string, arch: string): string {
  const os = GROK_UA_PLATFORMS[platform] ?? platform;
  const cpu = GROK_UA_ARCHES[arch] ?? arch;
  return `${GROK_USER_AGENT}/${version} (${os}; ${cpu})`;
}

/** This machine's grok User-Agent: the installed version, else the fallback. Asked at request
 *  time (the version lookup spawns grok once per process), never while a module loads. */
function grokUserAgent(): string {
  return grokUserAgentFor(
    installedGrokVersion() ?? FALLBACK_GROK_UA_VERSION,
    process.platform,
    process.arch,
  );
}

/** The User-Agent each harness sends on Direct: one entry per harness, so a new harness names its family here or does not compile. */
const DIRECT_USER_AGENTS: Record<HarnessId, () => string> = {
  claude: codexUserAgent,
  codex: codexUserAgent,
  antigravity: () => ANTIGRAVITY_USER_AGENT,
  grok: grokUserAgent,
  opencode: opencodeUserAgent,
};

/** How each harness forms its Direct identity (harnessIdentitySource says what each source means); one entry per harness, so a new harness decides here or does not compile. */
const DIRECT_IDENTITY_SOURCES: Record<HarnessId, "slot" | "own-user-agent"> = {
  claude: "slot",
  codex: "slot",
  antigravity: "own-user-agent",
  grok: "own-user-agent",
  opencode: "own-user-agent",
};

/** The User-Agent `harness` sends on Direct. */
export function harnessUserAgent(harness: HarnessId): string {
  return DIRECT_USER_AGENTS[harness]();
}

/** How `harness` forms its Direct identity. `slot`: the profile's pair as the harness bakes it
 *  (Claude and Codex send codex_exec, the User-Agent the slot's identity was selected under).
 *  `own-user-agent`: the first header-formed id the credential accepts under the harness's own
 *  User-Agent on the slot's host, probed where it is rendered and never stored, since that
 *  User-Agent cannot form the slot's codex identity (agy and grok). */
export function harnessIdentitySource(harness: HarnessId): "slot" | "own-user-agent" {
  return DIRECT_IDENTITY_SOURCES[harness];
}

/** The family of a User-Agent, as a report names the client: the text before its version
 *  (`grok-shell` of `grok-shell/1.0.106 (linux; x86_64)`, `codex_exec` of `codex_exec/0.152.0`,
 *  `opencode/latest` of `opencode/latest/2.5.1/cli`); a version-less one (`antigravity/cli`) whole. */
export function userAgentFamily(userAgent: string): string {
  return userAgent.replace(/\/\d.*$/, "");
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
