// The `cx` / `cxx` start as a plan (../harness.ts): the home the wiring step resolved,
// pinned over every inherited casing, and the catalog refreshed before a direct start.
import { isRecord } from "../../lib/text/json.ts";
import type { Profile } from "../../store/profile.ts";
import { type HarnessLaunch, jsonEvents, type LaunchPlan, type LiveLaunch } from "../harness.ts";
import { PROBE_PROMPT } from "../live_probe.ts";
import { refreshCodexCatalogAndSync } from "./catalog/reference.ts";
import { narrateCodexHome, resolveCodexHome } from "./home.ts";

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

/** The user's real Codex start (`cx`, `cx --profile`) as `exec --json` in the read-only sandbox.
 *  `--skip-git-repo-check` answers the trust prompt an interactive session would, so the verdict
 *  cannot depend on the directory health was run from. */
export function codexLiveLaunch(home: string, profile: Profile): LiveLaunch {
  return {
    cli: "codex",
    args: [
      "exec",
      ...(profile === null ? [] : ["--profile", profile]),
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      PROBE_PROMPT,
    ],
    // The launcher's own pin: every inherited casing goes first (a Windows `Codex_Home` would
    // otherwise race the pinned value), then the home the writer resolved.
    env: { CODEX_HOME: home },
    omitEnv: ["CODEX_HOME"],
    // `exec --json` emits the answer as an `item.completed` event whose item is an `agent_message`.
    answered: (stdout) =>
      jsonEvents(stdout).some((e) => {
        const item = e.item;
        return e.type === "item.completed" && isRecord(item) && item.type === "agent_message";
      }),
  };
}
