// Stdout is evaled by the shell wrapper, so it carries only directives; shell env beats
// settings.json, which is why a stale ANTHROPIC_BASE_URL is cleared instead of being left to
// override a now-direct Claude and mask it in health.
//   CLEAR -> matched by shape, not by ownership: a managed farm CODEX_HOME, and any loopback base
//            URL, a user's own http://localhost:9999/custom included
//   SET   -> overrides whatever the shell already carries
//
// The launcher functions ride here rather than in an rc block, so enabling `shell.launchers` takes effect
// on the next `agent` command, whose wrapper evals this output; redefining a function is
// idempotent. Disabling emits nothing, so functions a shell already defined live until it exits.

import { type Command, Option } from "commander";
import type { Harness, ManagedEnvValue } from "../../harness/harness.ts";
import { enabledHarnesses, launchersFor } from "../../harness/registry.ts";
import { quotePosix, quotePowerShell } from "../../lib/text/shell_quote.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { assertKnownProfile } from "../../store/env_state.ts";
import { type Profile, parseProfileFlag } from "../../store/profile.ts";
import { HELP_GROUPS, type Opts, valueList } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

/** The two syntaxes `--format` names; the CLI refuses any other (Commander's choices). */
type EnvFormat = "posix" | "powershell";

const ENV_FORMATS: readonly EnvFormat[] = ["posix", "powershell"];

interface EnvArgs {
  format?: EnvFormat;
  profile?: string;
}

type EnvDirective = { key: string; value: string } | { key: string; unset: true };

/**
 * These call the `agent` wrapper function (shell/agents.bashrc, agents.ps1), so the env refresh
 * after each successful launch keeps working.
 */
export function launcherFunctionLines(powershell: boolean, managed: readonly Harness[]): string[] {
  return launchersFor(managed).map(({ name, cli, relaxed }) => {
    const flag = relaxed ? " --relaxed" : "";
    if (powershell) {
      // '--' quoted   -> unquoted it is PowerShell's own end-of-parameters token and would be swallowed
      // global: scope -> agents.ps1 evals these inside a function; unscoped, they die with the call
      return `function global:${name} { agent profile launch ${cli}${flag} '--' @args }`;
    }
    // unalias first -> an alias of the name (oh-my-zsh's git plugin aliases `gk`) would expand into
    //                  the definition when the evaled output is parsed, and in zsh outrank the
    //                  function at call time
    // quoted name   -> a zsh global alias (`alias -g`) expands in any position, the operand included
    // || true       -> no alias is the usual case, and the output carries no failing command
    // its own eval  -> the definition is parsed only after the unalias ran, so no alias reaches it
    const definition = `${name}() { agent profile launch ${cli}${flag} -- "$@"; }`;
    return `unalias ${quotePosix(name)} 2>/dev/null || true; eval ${quotePosix(definition)}`;
  });
}

/** The directive a managed value asks for: none while the value is not managed. */
function directivesFor(key: string, managed: ManagedEnvValue): EnvDirective[] {
  if (managed === null) return [];
  if ("unset" in managed) return [{ key, unset: true }];
  return [{ key, value: managed.value }];
}

function directiveLine(directive: EnvDirective, powershell: boolean): string {
  if ("unset" in directive) {
    // SilentlyContinue: clearing an already-absent var must be a no-op, like POSIX `unset`.
    return powershell
      ? `Remove-Item -LiteralPath Env:${directive.key} -ErrorAction SilentlyContinue`
      : `unset ${directive.key}`;
  }
  if (powershell) return `$env:${directive.key} = ${quotePowerShell(directive.value)}`;
  return `export ${directive.key}=${quotePosix(directive.value)}`;
}

export function runEnv(args: EnvArgs): void {
  const isPowershell = args.format === "powershell";
  // Before any directive is printed: an unknown profile must exit non-zero with an EMPTY stdout,
  // since the wrapper evals whatever came out.
  const profile: Profile = parseProfileFlag(args.profile);
  if (profile !== null) assertKnownProfile(profile);

  const managed = enabledHarnesses();
  const directives = managed.flatMap((harness) =>
    Object.entries(harness.env(profile)).flatMap(([key, value]) => directivesFor(key, value)),
  );
  for (const directive of directives) console.log(directiveLine(directive, isPowershell));

  // The functions only delegate to the launch verb, which never runs `agent profile env` itself,
  // so this cannot recurse. The managed harnesses' and the Copilot CLI's alone.
  if (new CopilotEnvConfig().launchersEnabled()) {
    for (const line of launcherFunctionLines(isPowershell, managed)) console.log(line);
  }
}

export function registerEnvVerb({ rawProfile, verb, refuseStrayWords }: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  verb(
    HELP_GROUPS.run,
    "env",
    "Print its shell exports, for eval",
    "Print this profile's shell exports for your shell to eval. " +
      "The shell wrapper evals the default profile's in every new shell.",
  )
    .addOption(
      new Option(
        "--format <format>",
        valueList("Output syntax (no flag: posix):", [
          ["posix", "export KEY=VALUE, for sh / bash / zsh"],
          ["powershell", "$env:KEY = '...', for PowerShell"],
        ]),
      ).choices(ENV_FORMATS),
    )
    .action((opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "env");
      runEnv({ format: opts.format as EnvFormat | undefined, profile });
    });
}
