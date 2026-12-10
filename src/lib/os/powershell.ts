// Windows PowerShell 5.1 and pwsh 7, as copilot-env spawns them: the argv for a `.ps1`, the child
// environment a 5.1 child needs, the scratch profile every scan runs under, and the scan runner.
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "../fs/facade.ts";
import { type CapturedRun, childEnv, runCaptured, type ScanExec } from "./command.ts";

/** Mostly startup: PowerShell 5.1 takes seconds cold or under load; the work takes milliseconds. */
export const POWERSHELL_COMMAND_TIMEOUT_MS = 10_000;

/** `powershell -File` passes argv literally: the one spelling for launching a `.ps1` with the
 *  caller's args verbatim (the agent launcher). */
export function powershellFileArgs(ps1: string, args: readonly string[]): string[] {
  return ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, ...args];
}

export type PowershellExe = "powershell" | "pwsh";

/** Windows PowerShell 5.1 spawned from pwsh 7 inherits pwsh's PSModulePath and its in-box cmdlets
 *  fail to autoload, so a `powershell` child gets the variable under no casing and `pwsh` keeps
 *  its own. `leadPath` heads the child's PATH and `extra` rides on top of the inherited
 *  environment (a vendor installer's bin dir and home). */
export function withPowershellChildEnv<T>(
  exe: PowershellExe,
  spawn: (env: Record<string, string>) => T,
  opts: { leadPath?: readonly string[]; extra?: Record<string, string> } = {},
): T {
  return spawn(
    childEnv({
      leadPath: opts.leadPath,
      extra: opts.extra,
      omit: (upper) => exe === "powershell" && upper === "PSMODULEPATH",
    }),
  );
}

/** A PowerShell process writes its profile scaffolding (AppData\\Roaming, the PSReadLine history)
 *  under the profile directories it inherits, so every `powershell` spawn of ours that launches
 *  nothing for the user runs under a scratch profile: the user's HOME (or a test's fingerprinted
 *  one) sees none of it. `env` is the override to spread over withPowershellChildEnv's; `dispose`
 *  removes the profile once the spawn has returned. */
export function scratchPowershellProfile(): {
  env: Record<string, string>;
  dispose(): void;
} {
  const profile = fs.scratchDir(join(tmpdir(), "copilot-env-ps-"));
  return {
    env: {
      USERPROFILE: profile,
      APPDATA: join(profile, "AppData", "Roaming"),
      LOCALAPPDATA: join(profile, "AppData", "Local"),
    },
    dispose: () => fs.removeScratchDir(profile),
  };
}

/** A PowerShell scan or signal (never a launch: what it starts would inherit the profile), run
 *  under the scratch profile of scratchPowershellProfile, in a dry run's process scan as in a
 *  daemon pid look. */
export async function runPowershell(
  script: string,
  exec: ScanExec = runCaptured,
): Promise<CapturedRun> {
  const profile = scratchPowershellProfile();
  try {
    return await withPowershellChildEnv("powershell", (env) =>
      exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
        timeoutMs: POWERSHELL_COMMAND_TIMEOUT_MS,
        env: { ...env, ...profile.env },
      }),
    );
  } finally {
    profile.dispose();
  }
}
