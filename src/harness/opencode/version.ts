// The installed OpenCode's version, memoized per process, and the Direct User-Agent built on it
// (the registry's entry in ../wiring/direct_user_agent.ts), so the catalog the picker reads is the
// one OpenCode's own requests see (Copilot keys its catalog on the client's User-Agent). Asked only
// where a request is about to carry the header, never on an import path: a CLI start must not
// spawn opencode.

import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "../../lib/fs/facade.ts";
import { currentPath } from "../../lib/os/command.ts";
import { liveLookupsDisabled } from "../../lib/os/live_lookups.ts";
import { versionIn } from "../../lib/text/semver.ts";
import { cliVersion, resolveAgentCli } from "../cli/clis.ts";
import { opencodeScratchRoots } from "./paths.ts";

/** OpenCode's User-Agent product token (`opencode` of `opencode/latest/2.5.1/cli`): what a request log names the client by. */
export const OPENCODE_USER_AGENT = "opencode";

/** The version a machine without opencode sends; the probed build keeps it plausible. */
const FALLBACK_OPENCODE_UA_VERSION = "2.5.1";

let cachedOpencodeVersion: string | null | undefined;

/** `opencode --version` with every root OpenCode writes under in a scratch dir, removed after:
 *  the first start creates its log, cache, and state dirs, which the lookup leaves out of the
 *  user's homes. Null when the proof fails, a scratch dir that could not be made included (the
 *  fallback version serves): the identity lookup never aborts on the version. */
function versionOf(path: string): string | null {
  let scratch: ReturnType<typeof fs.scratchDir> | null = null;
  try {
    scratch = fs.scratchDir(join(tmpdir(), "copilot-env-opencode-version-"));
    const proof = cliVersion(path, currentPath(), opencodeScratchRoots(scratch));
    return proof.kind === "version" ? versionIn(proof.line) : null;
  } catch {
    return null;
  } finally {
    if (scratch !== null) fs.removeScratchDir(scratch);
  }
}

/** The installed CLI's version (`opencode --version` prints `opencode v2.5.1` on 2.5.1), or null
 *  when opencode is absent, a command script this build cannot run, its proof fails, or the
 *  live-lookup seam is on. Memoized per process, so one run spawns once, a failure included. */
function installedOpencodeVersion(): string | null {
  if (liveLookupsDisabled()) return null;
  if (cachedOpencodeVersion === undefined) {
    const opencode = resolveAgentCli("opencode");
    cachedOpencodeVersion = opencode.kind === "found" ? versionOf(opencode.path) : null;
  }
  return cachedOpencodeVersion;
}

/** OpenCode's User-Agent as its requests spell it (`opencode/<channel>/<version>/<client>`, 2.5.1):
 *  the release build's channel and client around the version, not overridable through `headers`. */
function opencodeUserAgentFor(version: string): string {
  return `${OPENCODE_USER_AGENT}/latest/${version}/cli`;
}

/** This machine's OpenCode User-Agent: the installed version, else the fallback. */
export function opencodeUserAgent(): string {
  return opencodeUserAgentFor(installedOpencodeVersion() ?? FALLBACK_OPENCODE_UA_VERSION);
}
