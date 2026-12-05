// The `agent` resolver argv the harness configs bake (Codex `auth.command`, Claude apiKeyHelper)
// and the launcher it goes through on each platform, one spelling for the writers and the
// inspectors.
import { join } from "node:path";
import type { Profile } from "../copilot_api/profile.ts";
import { powershellFileArgs } from "../lib/os/powershell.ts";
import { PROJECT_ROOT } from "../lib/self/root.ts";

/** The bash `agent` shim a program spawns directly; on Windows it is not executable. */
const AGENT_LAUNCHER: string = join(PROJECT_ROOT, "bin", "agent");

/** The Windows twin, run through PowerShell with powershellFileArgs. */
const AGENT_LAUNCHER_PS1: string = join(PROJECT_ROOT, "bin", "agent.ps1");

/** One spelling for the write sites and health's verify, or health misreads a fresh config. */
const AGENT_AUTH_GET_ARGS: readonly string[] = ["auth", "--get"];

/** The resolver argv the write sites (Codex `auth.command`, Claude apiKeyHelper) and the health
 *  verify site share byte for byte; if they drift, health stops recognizing the config the writer
 *  just wrote. `agent auth` is the default profile's alias of `agent profile auth`; a named
 *  profile's puts its name after `profile`. */
export function agentAuthGetArgs(profile: Profile = null): string[] {
  return profile === null ? [...AGENT_AUTH_GET_ARGS] : ["profile", profile, "auth", "--get"];
}

/** `--yes` because Codex and Claude run the resolver on a timer and cannot answer a prompt. One
 *  spelling, like AGENT_AUTH_GET_ARGS, so the write sites and the wiring inspectors stay
 *  byte-identical: `agent profile [<name>] proxy-token --yes`. */
export function proxyTokenArgs(profile: Profile = null): string[] {
  return ["profile", ...(profile === null ? [] : [profile]), "proxy-token", "--yes"];
}

export function proxyTokenCommand(profile: Profile = null): AgentLauncher {
  return agentLauncherCommand(proxyTokenArgs(profile));
}

/** `kind` is what a spawner switches on to put a 5.1 child inside withPowershellChildEnv, so the
 *  decision never rests on the spelling of `command`. */
export type AgentLauncher =
  | { kind: "powershell"; command: "powershell"; args: string[] }
  | { kind: "direct"; command: string; args: string[] };

/** For a program (Codex's `auth.command`) spawning `agent` directly, not from a shell: on Windows
 *  the bash launcher is not executable, so it goes through PowerShell and the `.ps1`. */
export function agentLauncherCommand(subArgs: readonly string[]): AgentLauncher {
  if (process.platform === "win32") {
    return {
      kind: "powershell",
      command: "powershell",
      args: powershellFileArgs(AGENT_LAUNCHER_PS1, subArgs),
    };
  }
  return { kind: "direct", command: AGENT_LAUNCHER, args: [...subArgs] };
}
