// The installed grok's version, memoized per process: the Direct User-Agent's version
// (../wiring/direct_user_agent.ts), so the catalog the picker reads is the one grok's own
// requests see (Copilot keys its catalog on the client's User-Agent). Asked only where a request
// is about to carry the header, never on an import path: a CLI start must not spawn grok.

import { currentPath } from "../../lib/os/command.ts";
import { liveLookupsDisabled } from "../../lib/os/live_lookups.ts";
import { versionIn } from "../../lib/text/semver.ts";
import { cliVersion, resolveAgentCli } from "../cli/clis.ts";

let cachedGrokVersion: string | null | undefined;

/** The installed CLI's version (`grok --version` prints `grok 1.0.106 (<commit>)` on 1.0.106),
 *  or null when grok is absent, a command script this build cannot run, its proof fails, or the
 *  live-lookup seam is on. Memoized per process, so one run spawns once, a failure included. */
export function installedGrokVersion(): string | null {
  if (liveLookupsDisabled()) return null;
  if (cachedGrokVersion === undefined) {
    const grok = resolveAgentCli("grok");
    if (grok.kind === "found") {
      const proof = cliVersion(grok.path, currentPath());
      cachedGrokVersion = proof.kind === "version" ? versionIn(proof.line) : null;
    } else {
      cachedGrokVersion = null;
    }
  }
  return cachedGrokVersion;
}

/** Test seam: the version the next lookups answer with (`undefined` forgets it, so the next
 *  lookup asks the CLI again). */
export function pinGrokVersion(version: string | null | undefined): void {
  cachedGrokVersion = version;
}
