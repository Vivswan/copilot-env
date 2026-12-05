// The `cx` / `cxx` start as a plan (src/agents/harness.ts): the home the wiring step resolved,
// pinned over every inherited casing, and the catalog refreshed before a direct start.
import type { HarnessLaunch, LaunchPlan } from "../agents/harness.ts";
import { refreshCodexCatalogAndSync } from "./catalog_reference.ts";
import { narrateCodexHome, resolveCodexHome } from "./host.ts";

/** The relaxed start's flags: no approvals, no sandbox, and no hook-trust prompt. */
const CODEX_RELAXED_FLAGS = [
  "--dangerously-bypass-approvals-and-sandbox",
  "--dangerously-bypass-hook-trust",
] as const;

/** Codex's `cx` / `cxx` start. */
export const codexLaunch: HarnessLaunch = {
  letters: { plain: "cx", relaxed: "cxx" },
  // A failed refresh warns and launches with the existing config.
  namedRewireFailure: "launch-anyway",
  /** Codex parses `model_catalog_json` at startup, so a catalog an upgraded codex rejects must be
   *  regenerated BEFORE it starts: a direct default launch refreshes here first (a proxy launch
   *  refreshed inside the proxy's ensure step). Default profile only, like every catalog write. */
  async beforePlan({ profile, mode }) {
    if (profile === null && mode === "direct") await refreshCodexCatalogAndSync("direct");
  },
  plan({ profile, relaxed, args }): LaunchPlan {
    // Every inherited casing is scrubbed first: on Windows `Codex_Home` and `CODEX_HOME` would both
    // reach the child and which one it reads is undefined (childEnv). The home is read AFTER the
    // wiring step (resolveCodexHome): a proxy re-wire may have just built the farm, and a shell
    // CODEX_HOME can never send Codex to a config other than the one copilot-env wrote.
    const flags = relaxed ? [...CODEX_RELAXED_FLAGS] : [];
    return {
      command: "codex",
      args: [...(profile === null ? [] : ["--profile", profile]), ...flags, ...args],
      env: { CODEX_HOME: narrateCodexHome(resolveCodexHome()) },
      scrub: ["CODEX_HOME"],
    };
  },
};
