// `agent profile [<name>] credits` and `agent credits`: this month's Copilot AI credits, spent and
// projected, against the plan's entitlement and the optional `cost.credits-target`. One live read
// of GitHub's meter per account; no local log is touched.
import type { Command } from "commander";
import { Credential } from "../../copilot/auth/credential.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { allProfileNames, knownProfile } from "../../store/env_state.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import {
  creditsJson,
  foldAccountMeters,
  loadCreditsPace,
  renderCredits,
  resolveCreditsTarget,
} from "../../usage/credits.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

// Narration to stderr, so the block and the `--json` payload own stdout.
const logger = createStderrLogger();

interface CreditsArgs {
  /** The pace as JSON on stdout instead of the rendered block (creditsJson). */
  json?: boolean;

  /** The per-run `--target`; unset defers to COPILOT_CREDITS_TARGET, then the config key. */
  creditsTarget?: string;

  /** The profile whose account is metered; unset is the default profile. */
  profile?: string;
}

/** Test seams; production takes every default. */
interface CreditsDeps {
  /** The Copilot fetch; production uses the global fetch. */
  fetchImpl?: Fetch;

  /** The credential look for one profile (the default is null). */
  credential?: (profile: Profile) => ReturnType<Credential["resolveWithReason"]>;

  /** The clock the pace is measured against; production uses Date.now. */
  nowMs?: () => number;
}

const resolveCredential: NonNullable<CreditsDeps["credential"]> = (profile) =>
  new Credential(undefined, profile).resolveWithReason();

/** One profile's account: no credential is the command's error. */
export async function runCredits(args: CreditsArgs, deps: CreditsDeps = {}): Promise<void> {
  const profile = knownProfile(args.profile);
  const target = resolveCreditsTarget(args.creditsTarget);
  const look = deps.credential ?? resolveCredential;
  const pace = await loadCreditsPace(target, { ...deps, credential: () => look(profile) });
  if (args.json) {
    console.log(JSON.stringify(creditsJson(pace), null, 2));
    return;
  }
  for (const line of renderCredits(pace)) console.log(line);
}

/** Every distinct account across the profiles: one meter per account (foldAccountMeters), naming
 *  the profiles on it. A profile whose credential does not resolve is said on stderr and left
 *  out; none resolving is the error. */
export async function runCreditsEverywhere(
  args: Omit<CreditsArgs, "profile">,
  deps: CreditsDeps = {},
): Promise<void> {
  const target = resolveCreditsTarget(args.creditsTarget);
  const look = deps.credential ?? resolveCredential;
  const credentials: { profile: Profile; token: string }[] = [];
  for (const profile of [null, ...allProfileNames()]) {
    const { token, reason } = look(profile);
    if (token === null) {
      logger.warn(`${profileLabel(profile)}: ${reason}`);
      continue;
    }
    credentials.push({ profile, token });
  }
  if (credentials.length === 0) {
    throw new Error(
      "no profile has a credential that resolves; run `agent auth` or `agent profile <name> auth`",
    );
  }
  const meters = await foldAccountMeters(credentials, target, deps);
  if (args.json) {
    console.log(
      JSON.stringify(
        meters.map((meter) => ({ profiles: meter.profiles, ...creditsJson(meter.pace) })),
        null,
        2,
      ),
    );
    return;
  }
  meters.forEach((meter, index) => {
    if (index > 0) console.log("");
    console.log(`profiles: ${meter.profiles.join(", ")}`);
    for (const line of renderCredits(meter.pace)) console.log(line);
  });
}

// --- the flags the every-account command and the verb share, in one wording -----------------------

function addCreditsOptions(cmd: Command): Command {
  return cmd
    .option("--json", "Print JSON instead of the block.")
    .option("--target <credits>", "Credits to stay under this month.");
}

function creditsFlags(opts: Opts): { json: boolean; creditsTarget: string | undefined } {
  return {
    json: Boolean(opts.json),
    creditsTarget: opts.target === undefined ? undefined : String(opts.target),
  };
}

export function registerCreditsVerb({
  rawProfile,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  addCreditsOptions(
    verb(
      HELP_GROUPS.look,
      "credits",
      "Show its Copilot credits for this month",
      "Show this month's Copilot credits of this profile's account: spent, projected, and " +
        "paced against the plan. Every account at once: `agent credits`.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "credits");
    return runCredits({ ...creditsFlags(opts), profile });
  });
}

/** `agent credits`: every account at once. */
export function registerCreditsCommand(program: Command): void {
  addCreditsOptions(
    program
      .command("credits")
      .helpGroup(HELP_GROUPS.look)
      .summary("Show this month's Copilot credits per account")
      .description(
        "Show this month's Copilot credits for every account across your profiles: spent, " +
          "projected, and paced against the plan. One profile: `agent profile [<name>] credits`.",
      ),
  ).action((opts: Opts) => runCreditsEverywhere(creditsFlags(opts)));
}
