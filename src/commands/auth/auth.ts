// `agent auth` and `agent profile [<name>] auth`: the credential command over the sign-in
// (sign_in.ts) and the `Credential` class (src/copilot/auth/credential.ts). The agent Direct
// configs shell into `agent auth --get` at fetch time, so this command is also their resolver.
// The identity verb is the credential command's pin arm (identity.ts holds the view and the
// pin), so it registers here too, and its read is what the `models` alias runs.
import { type Command, Option } from "commander";
import { accountSourceLabel, Credential } from "../../copilot/auth/credential.ts";
import { ghTokenEnvVarsLabel } from "../../copilot/auth/gh_cli.ts";
import { type DirectCapableAdapter, directCapable } from "../../harness/adapter.ts";
import { HARNESS_IDS, type Harness, type HarnessId } from "../../harness/harness.ts";
import { allAgents, enabledHarnesses, profileLaunchers } from "../../harness/registry.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { createStderrLogger, withConsolaOnStderr } from "../../lib/terminal/logger.ts";
import { printWrapped, ScannableError, scannable } from "../../lib/terminal/message.ts";
import { stopTrackedProxy } from "../../proxy/daemon.ts";
import { DAEMON_SIGKILL_GRACE_MS } from "../../proxy/process_scan.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import {
  AUTH_PROVIDERS,
  type AuthProvider,
  assertKnownProfile,
  CopilotEnvState,
  knownProfile,
  missingProfileSlotError,
  type ProfileMode,
} from "../../store/env_state.ts";
import {
  agentAddCommand,
  agentAuthCommand,
  agentProfileVerbCommand,
  agentStopCommand,
  type Profile,
  type ProfileName,
  parseProfileFlag,
  parseProfileName,
  profileLabel,
} from "../../store/profile.ts";
import { runDryRun } from "../dry_run.ts";
import { HELP_GROUPS, type Opts, valueList } from "../registration.ts";
import { runConfig } from "../settings/config.ts";
import { agentFlag, type ProfileVerbContext, withExclusiveAgentOptions } from "../wire/profile.ts";
import {
  chooseIdentity,
  type IdentityRequest,
  parseIdentityChoice,
  pinTarget,
  printHarnessModels,
  printProxyModels,
  runIdentities,
  runIdentity,
} from "./identity.ts";
import { authenticate, type CredentialAcquisition, parseAcquisition } from "./sign_in.ts";

// Narration to stderr so `--get`'s stdout stays a clean machine-readable token.
const logger = createStderrLogger();

/** A dry run runs no login and no prompt; the read-only lookups do (gh-cli's `gh auth token`
 *  resolve and the saved-account look, gh-env's env read), so the slot is planned from what the
 *  flags and those reads carry (plannedAcquisition), and the flow the real command would run is
 *  named. */
export interface AuthArgs {
  /** One of AUTH_PROVIDERS (asProvider validates); unset with no --set/--gh-user means the picker. */
  provider?: string;

  /** The token to store; implies gh-token, so any other --provider is refused. */
  set?: string;

  /** The gh login to pin, or `auto` (GH_USER_AUTO); implies gh-cli, so --set or another provider is refused. */
  ghUser?: string;

  /** Print the resolved GitHub token on stdout, which carries nothing else. */
  get?: boolean;

  /** Clear the stored token; the one sub-action a dry run previews. */
  del?: boolean;

  /** Exit 0 if a credential resolves, else 1; read-only, like --get. */
  check?: boolean;

  /** The profile whose slot is acted on; unset is the default profile (parseProfileFlag). */
  profile?: string;

  /** Print what the credential landing would write (the slot, a Direct profile's rebake) and write nothing. */
  dryRun?: boolean;
}

// Keyed exhaustively on AuthProvider: a membership change in env_state.ts fails the compile here, not the help.
const AUTH_PROVIDER_HELP: Record<AuthProvider, string> = {
  copilot: "device flow in the browser",
  "gh-cli": "the machine's gh login",
  "gh-token": "paste a GitHub token (or --set <token>)",
  "gh-env": ghTokenEnvVarsLabel(),
};

/** The read-back sub-actions report instead of hard-failing, so their repair hint must branch the
 *  way the store's write gate does: an existing slot re-auths via `agent profile <name> auth`, a
 *  nonexistent name can only be created by `agent profile <name> add`, and the store's own
 *  refusal (missingProfileSlotError) words that hint. */
function profileSlotMissing(profile: ProfileName): boolean {
  return !new CopilotEnvState().profileSlotStatus(profile).exists;
}

function resolveOrReport(profile: Profile): string | null {
  const { token, reason } = new Credential(undefined, profile).resolveWithReason();
  if (token === null) {
    logger.error(
      profile !== null && profileSlotMissing(profile)
        ? missingProfileSlotError(profile).scannable
        : reason,
    );
    process.exitCode = 1;
  }
  return token;
}

/** Codex re-runs this every 300s through auth.command, so it returns the token and nothing more: a
 *  token-returning command writes no agent file. The catalog and its config.toml reference are the
 *  wiring and launch commands' to keep. */
async function runGet(profile: Profile): Promise<void> {
  const token = resolveOrReport(profile);
  if (token === null) return;
  // codeql[js/clear-text-logging] -- emitting the token on stdout IS this command's
  // contract (like `gh auth token`); the agent configs consume it.
  process.stdout.write(`${token}\n`);
}

/** The de-auth and the daemon stop, with what to say once they are real (a dry run prints the plan
 *  in their place). */
async function runDel(profile: Profile): Promise<() => void> {
  const cleared = new Credential(undefined, profile).clear();
  // A running daemon has already exchanged the token for a Copilot bearer and would keep serving
  // until it idled out; the SIGKILL grace VERIFIES it died so access is never falsely reported as
  // revoked.
  const stop = cleared ? await stopTrackedProxy(DAEMON_SIGKILL_GRACE_MS, profile) : null;
  // The default's wording is an output contract; a named profile's names its slot and its daemon.
  const forSlot = profile === null ? [] : [`for ${profileLabel(profile)}`];
  const its = profile === null ? "the" : "its";
  const again = agentAuthCommand(profile);
  return () => {
    if (stop !== null) {
      const { signalled, stopped } = stop;
      // `stopped` first: a stop REFUSED (unprovable pid, nothing signalled) must report the
      // still-running daemon, never the plain success.
      if (stopped) {
        const evidence = [...forSlot];
        if (signalled) evidence.push(`stopped ${its} proxy`);
        logger.success(
          scannable({
            headline: "De-authenticated.",
            evidence,
            lead: "Then:",
            actions: [[again, "log in again"]],
          }),
        );
      } else {
        logger.warn(
          scannable({
            headline: "De-authenticated.",
            evidence: [
              ...forSlot,
              `${its} proxy is still running`,
              "it may keep serving the old credential",
            ],
            lead: "Fix:",
            actions: [[agentStopCommand(profile), "stop it"]],
          }),
        );
      }
    } else if (profile !== null && profileSlotMissing(profile)) {
      logger.info(missingProfileSlotError(profile, ["nothing to clear"]).scannable);
    } else {
      logger.info(
        scannable({
          headline: "Nothing to clear.",
          evidence: [...forSlot, "not authenticated"],
          lead: "Then:",
          actions: [[again, "log in"]],
        }),
      );
    }
    // Whatever the store held, a baked copy may still sit in the agent configs.
    noteStaticKeyStale(profile);
  };
}

async function runCheck(profile: Profile): Promise<void> {
  // The exit code is the machine contract; the status line goes to stdout like its peers `agent
  // profile check --codex|--claude` and names the account (a label: a missed look never changes
  // the exit code). The default output has no profile flag or label.
  const credential = new Credential(undefined, profile);
  const { provider, resolves } = credential.status();
  const authCommand = agentAuthCommand(profile);
  const forSlot = profile === null ? [] : [`for ${profileLabel(profile)}`];
  if (provider === null) {
    if (profile !== null && profileSlotMissing(profile)) {
      printWrapped(missingProfileSlotError(profile).scannable);
    } else {
      printWrapped(
        scannable({
          headline: "not authenticated.",
          evidence: forSlot,
          lead: "Fix:",
          actions: [[authCommand, "log in"]],
        }),
      );
    }
    process.exitCode = 1;
    return;
  }
  const source = (await accountSourceLabel(credential.read())) ?? provider;
  if (resolves) {
    printWrapped(scannable({ headline: "authenticated.", evidence: [...forSlot, source] }));
    process.exitCode = 0;
  } else {
    // e.g. gh-cli selected but `gh` is no longer authenticated (as the pinned account).
    printWrapped(
      scannable({
        headline: "no credential resolves.",
        evidence: [...forSlot, `provider '${source}' is selected`],
        lead: "Fix:",
        actions: [[authCommand, "log in again"]],
      }),
    );
    process.exitCode = 1;
  }
}

/** What the identity verb's read lists: every identity's catalog on every host (the view), the
 *  rows under one harness's identity, or the running proxy's own catalog. */
type IdentityListing =
  | { kind: "view" }
  | { kind: "harness"; harness: HarnessId }
  | { kind: "proxy" };

/** The one thing a credential command run does, built at the Commander boundary (authAction), so
 *  no arm carries another's flags past it. */
export type AuthAction =
  | { kind: "get"; profile: Profile }
  | { kind: "del"; profile: Profile; dryRun: boolean }
  | { kind: "check"; profile: Profile }
  | { kind: "identities"; profile: Profile; listing: IdentityListing; json: boolean }
  | { kind: "identity"; profile: Profile; choice: IdentityRequest; harness: HarnessId | null }
  | {
      kind: "authenticate";
      profile: Profile;
      acquisition: CredentialAcquisition;
      dryRun: boolean;
    };

/** The identity verb's read, and the `models` alias: the view needs the credential here, while
 *  the two plain lists resolve what they read themselves. */
async function printIdentityListing(
  profile: Profile,
  listing: IdentityListing,
  json: boolean,
): Promise<void> {
  switch (listing.kind) {
    case "proxy":
      await printProxyModels(profile, json);
      return;
    case "harness":
      await printHarnessModels(profile, listing.harness, json);
      return;
    case "view": {
      const token = resolveOrReport(profile);
      if (token !== null) await runIdentities(profile, token, json);
      return;
    }
    default:
      assertNever(listing);
  }
}

/** Each flag is its own arm: the pairs that cannot ride together are the CLI's refusals
 *  (Commander's conflicts on --get, --del, and --check). The profile name is parsed first, so an
 *  invalid name reports itself whatever rides along. */
export function authAction(args: AuthArgs): AuthAction {
  const profile: Profile = parseProfileFlag(args.profile);
  if (args.get) return { kind: "get", profile };
  if (args.del) return { kind: "del", profile, dryRun: Boolean(args.dryRun) };
  if (args.check) return { kind: "check", profile };
  return {
    kind: "authenticate",
    profile,
    acquisition: parseAcquisition(args.provider, args.set, args.ghUser),
    dryRun: Boolean(args.dryRun),
  };
}

export async function runAuth(action: AuthAction): Promise<void> {
  switch (action.kind) {
    case "get":
      await runGet(action.profile);
      return;
    case "del":
      if (action.dryRun) {
        await runDryRun(() => runDel(action.profile));
      } else {
        (await runDel(action.profile))();
      }
      return;
    case "check":
      await runCheck(action.profile);
      return;
    case "identities": {
      const { profile, listing, json } = action;
      const print = (): Promise<void> => printIdentityListing(profile, listing, json);
      // Under --json stdout is the document alone: a probe's narration goes to stderr.
      await (json ? withConsolaOnStderr(print) : print());
      return;
    }
    case "identity": {
      const { profile, choice, harness } = action;
      const target = pinTarget(profile, harness, choice);
      if (choice.kind !== "choose") {
        await runIdentity(target, choice);
        return;
      }
      if (!process.stdin.isTTY) {
        const typed = configSetCommand("identity", "<id|auto>", profile);
        throw new ScannableError({
          headline: "no terminal to choose the identity in.",
          lead: "Pick one:",
          actions: [
            [harness === null ? typed : `${typed} --${harness}`, "pin an id, or auto"],
            [agentProfileVerbCommand(profile, "identity"), "show the current identity"],
          ],
        });
      }
      const token = resolveOrReport(profile);
      if (token !== null) await runIdentity(target, await chooseIdentity(target, token));
      return;
    }
    case "authenticate": {
      // The landing narrates only once it landed: a dry run prints the plan in its place.
      if (action.dryRun) {
        await runDryRun(() => runAuthenticate(action.profile, action.acquisition));
      } else {
        (await runAuthenticate(action.profile, action.acquisition))();
      }
      return;
    }
    default:
      assertNever(action);
  }
}

/** Bare `agent auth` is idempotent only while the recorded provider STILL RESOLVES; a broken one
 *  (gh-cli after gh logout) re-prompts. An explicit `--provider` always runs, so it can switch the
 *  source. Returns what to say once the landing is real. */
async function runAuthenticate(
  profile: Profile,
  acquisition: CredentialAcquisition,
): Promise<() => void> {
  if (acquisition.kind === "choose") {
    const credential = new Credential(undefined, profile);
    const { provider, resolves } = credential.status();
    if (provider !== null && resolves) {
      // Names the account like every landing does; the look is a label, never a gate.
      const source = (await accountSourceLabel(credential.read())) ?? provider;
      return () => {
        logger.success(
          scannable({
            headline: "Already authenticated.",
            evidence: profile === null ? [source] : [`for ${profileLabel(profile)}`, source],
          }),
        );
        noteStaticKeyStale(profile);
      };
    }
  }

  // A named profile with a recorded mode is wired by authenticate itself; one without (a daemon
  // home and no slot) still needs the `add` that records it.
  const mode = profile === null ? null : new CopilotEnvState().readProfileSlot(profile).mode;
  const provider = await authenticate(acquisition, profile);
  return () => {
    if (profile === null) {
      logger.success(
        scannable({
          headline: `Authenticated (${provider}).`,
          lead: "Then:",
          actions: [["agent init", "configure the agents"]],
        }),
      );
    } else if (mode === null) {
      logger.success(
        scannable({
          headline: `Authenticated (${provider}).`,
          evidence: [`for ${profileLabel(profile)}`],
          lead: "Then:",
          actions: [
            [`${agentAddCommand(profile)} --direct|--proxy`, "wire it into every managed agent"],
          ],
        }),
      );
    } else {
      logger.success(
        scannable({
          headline: `Authenticated (${provider}).`,
          evidence: [
            `for ${profileLabel(profile)}`,
            `every managed agent is wired for its ${mode} mode`,
          ],
          lead: "Then:",
          actions: profileLaunchers(profile).map(({ command, label }) => [
            command,
            `launch ${label}`,
          ]),
        }),
      );
    }
    // A recorded mode's landing rewired the managed agents' baked values; nothing else did.
    noteStaticKeyStale(profile, mode !== null);
  };
}

/** An agent whose files carry the credential VALUE, with the reason its policy gives. */
interface BakedHolder {
  adapter: DirectCapableAdapter;
  reason: string;
}

/** EVERY agent whose files carry the credential VALUE, on or off (a value baked while the agent
 *  was on stays in its file after the switch): an always-static agent's always, a preference
 *  agent's when the `static-key` scope names it. */
function bakedCredentialHolders(profile: Profile): BakedHolder[] {
  const config = new CopilotEnvConfig();
  const holders: BakedHolder[] = [];
  for (const adapter of directCapable(allAgents())) {
    const policy = adapter.credentialPolicy;
    if (policy.kind === "always-static") {
      holders.push({ adapter, reason: "it carries the value itself" });
    } else if (config.staticKeyFor(policy.agent, profile)) {
      holders.push({ adapter, reason: `static-key is ${config.staticKeyScope(profile)}` });
    }
  }
  return holders;
}

/** The landing that rewrites a profile's baked values: `agent init` for the default; a named
 *  profile's `sync` when its mode is recorded, else its `add`. */
function rewireCommand(profile: Profile, mode: ProfileMode | null): string {
  if (profile === null) return agentAddCommand(null);
  if (mode === null) return `${agentAddCommand(profile)} --direct|--proxy`;
  return agentProfileVerbCommand(profile, "sync");
}

/** A baked value never follows the store, so only the rewire brings it up to date: `agent init` for
 *  the default, a named profile's `sync` when its mode is recorded (every agent from the slot, the
 *  pickers fetched), else its `add`. An always-static agent holds one only once a mode is
 *  recorded, since its files are written by that wiring. The rewire skips an agent that is off,
 *  so its line says so and its switch comes first; when this command's landing just `rewired`
 *  the managed agents (a named sign-in on a recorded mode), the off holders are the stale ones. */
function noteStaticKeyStale(profile: Profile, rewired = false): void {
  const mode = new CopilotEnvState().readProfileSlot(profile).mode;
  const on = new Set<HarnessId>(enabledHarnesses().map((harness) => harness.id));
  const holders = bakedCredentialHolders(profile).filter(
    ({ adapter }) =>
      (mode !== null || adapter.credentialPolicy.kind !== "always-static") &&
      !(rewired && on.has(adapter.id)),
  );
  if (holders.length === 0) return;
  const off = holders.filter(({ adapter }) => !on.has(adapter.id));
  logger.info(
    scannable({
      headline: "A baked credential value stays as it is until the rewire.",
      evidence: holders.map(
        ({ adapter, reason }) =>
          `${adapter.label}'s: ${reason}${on.has(adapter.id) ? "" : " (off: the rewire skips it)"}`,
      ),
      lead: "Fix:",
      actions: [
        ...off.map(({ adapter }): [string, string] => [
          configSetCommand(`${adapter.id}.enabled`, "true"),
          `manage ${adapter.label} again`,
        ]),
        [rewireCommand(profile, mode), "rewrites them"],
      ],
    }),
  );
}

// --- the flags `agent auth` and the verb share, in one wording ---------------------------------

/** The credential flags `agent auth` and `agent profile [<name>] auth` share, in one wording. */
function addAuthOptions(cmd: Command): Command {
  return cmd
    .option(
      "--provider <name>",
      valueList(
        "How to sign in (no flag: you choose interactively):",
        AUTH_PROVIDERS.map((p) => [p, AUTH_PROVIDER_HELP[p]] as const),
      ),
    )
    .option("--set <token>", "Store this token (implies --provider gh-token).")
    .option(
      "--gh-user <login|auto>",
      "Use this gh account, or auto to follow gh's active account (implies --provider gh-cli).",
    )
    .addOption(
      new Option("--get", "Print the resolved GitHub token.").conflicts([
        "del",
        "check",
        "provider",
        "set",
        "ghUser",
        "dryRun",
      ]),
    )
    .addOption(
      new Option("--del", "Clear the stored token.").conflicts([
        "check",
        "provider",
        "set",
        "ghUser",
      ]),
    )
    .addOption(
      new Option("--check", "Exit 0 if a credential resolves, else 1.").conflicts([
        "provider",
        "set",
        "ghUser",
        "dryRun",
      ]),
    )
    .option("--dry-run", "Show what would change; no login runs.");
}

/** runAuth's arguments less `profile`, which the profile verb adds. */
function authArgs(opts: Opts): {
  provider?: string;
  set?: string;
  ghUser?: string;
  get: boolean;
  del: boolean;
  check: boolean;
  dryRun: boolean;
} {
  return {
    provider: opts.provider as string | undefined,
    set: opts.set as string | undefined,
    ghUser: opts.ghUser as string | undefined,
    get: Boolean(opts.get),
    del: Boolean(opts.del),
    check: Boolean(opts.check),
    dryRun: Boolean(opts.dryRun),
  };
}

export function registerAuthVerb({ rawProfile, verb, refuseStrayWords }: ProfileVerbContext): void {
  addAuthOptions(
    verb(
      HELP_GROUPS.auth,
      "auth",
      "Sign in, or manage its Copilot credential",
      "Sign this profile in to GitHub Copilot, or manage its credential; every agent uses it. " +
        "Default profile: `agent auth`.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "auth");
    return runAuth(authAction({ ...authArgs(opts), profile: rawProfile ?? undefined }));
  });
}

/** `agent auth`: the default's `agent profile auth`, as its own command. */
export function registerAuthCommand(program: Command): void {
  addAuthOptions(
    program
      .command("auth")
      .helpGroup(HELP_GROUPS.auth)
      .summary("Manage the default profile's Copilot credential")
      .description(
        "Sign the default profile in to GitHub Copilot, or manage its credential; every agent " +
          "use it. Named profile: `agent profile <name> auth`.",
      ),
  ).action((opts: Opts) => runAuth(authAction(authArgs(opts))));
}

// --- the identity verb: the credential command's pin arm ------------------------------------------

/** `set identity <id|auto> [--<harness>]`, `unset identity`, and the `identity --set <id|auto>` and
 *  `--del` aliases: the credential command's pin arm (`auto` stores without a probe), for every
 *  harness or the one named. A named profile must exist, as for every other key; a dry run plans the
 *  store write and the re-render (the probe is a read and may run) and prints the plan. */
export function setIdentity(
  rawProfile: string | null,
  value: string,
  dryRun: boolean,
  harness: HarnessId | null,
): Promise<void> {
  const profile = parseProfileFlag(rawProfile ?? undefined);
  if (profile !== null) assertKnownProfile(profile);
  const pin = () =>
    runAuth({ kind: "identity", profile, choice: parseIdentityChoice(value), harness });
  return dryRun ? runDryRun(pin) : pin();
}

/** The read's own flags, on the identity verb and on its `models` alias in one wording: the
 *  proxy's list, one harness's rows (Commander refuses that pair), and JSON. */
export function addListingOptions(
  cmd: Command,
  harnessHelp: (harness: Harness) => string,
): Command {
  return withExclusiveAgentOptions(
    cmd
      .option("--proxy", "List the running proxy's own catalog instead.")
      .option("--json", "Print JSON instead of the tables."),
    harnessHelp,
    ["proxy"],
  );
}

/** The listing the read's flags name; a named profile must exist, so an unknown name is refused
 *  with the known ones before any probe or fetch. */
export function listingAction(opts: Opts, rawProfile: string | null): Promise<void> {
  const harness = agentFlag(opts);
  let listing: IdentityListing = { kind: "view" };
  if (opts.proxy) listing = { kind: "proxy" };
  if (harness !== null) listing = { kind: "harness", harness };
  return runAuth({
    kind: "identities",
    profile: knownProfile(rawProfile ?? undefined),
    listing,
    json: Boolean(opts.json),
  });
}

function addIdentityOptions(cmd: Command): Command {
  // The pin's flags never ride with the read's, and a harness flag scopes the read and --set only.
  const readFlags = ["proxy", "json"];
  const profileOnly = [...readFlags, ...HARNESS_IDS];
  return addListingOptions(
    cmd
      .addOption(
        new Option(
          "--set [id|auto]",
          "Pin the identity for every harness (probed first, given a credential); `auto` restores " +
            "probing. No value: pick from a menu, given a terminal and a credential. With " +
            "--<harness>: that harness alone, where `auto` returns it to the profile's.",
        ).conflicts(["get", "del", ...readFlags]),
      )
      .addOption(
        new Option("--get", "Print the pin (`auto` when probing).").conflicts([
          "del",
          ...profileOnly,
        ]),
      )
      .addOption(
        new Option("--del", "Drop the pin (back to auto), every harness.").conflicts(profileOnly),
      ),
    (harness) =>
      `The models ${harness.label} can call under its identity; with --set, ${harness.label}'s own identity (Direct only).`,
  );
}

/** What the identity verb's flags name, on both registrations: the pin (`--set` with no value is
 *  the menu's pick), the pin read back, the pin dropped, else the read. */
export function identityAction(opts: Opts, rawProfile: string | null): void | Promise<void> {
  if (opts.set !== undefined) {
    const harness = agentFlag(opts);
    // Commander hands an optional value left out as `true`.
    if (opts.set !== true) return setIdentity(rawProfile, String(opts.set), false, harness);
    const profile = knownProfile(rawProfile ?? undefined);
    return runAuth({ kind: "identity", profile, choice: { kind: "choose" }, harness });
  }
  if (opts.get) {
    const profile = rawProfile === null ? null : parseProfileName(rawProfile);
    return runConfig({ kind: "get", key: "identity", view: { kind: "profile", profile } });
  }
  if (opts.del) {
    return setIdentity(rawProfile, "auto", false, null);
  }
  return listingAction(opts, rawProfile);
}

export function registerIdentityVerb({
  rawProfile,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  addIdentityOptions(
    verb(
      HELP_GROUPS.auth,
      "identity",
      "Show or pin the Copilot client identity",
      "Show the Copilot client identities this profile's credential is accepted under, the " +
        "agents sending each, and the models each lists on every host. A read, unless a flag " +
        "pins, prints, or drops the pin.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "identity");
    return identityAction(opts, rawProfile);
  });
}

/** `agent identity`: the default's `agent profile identity`, as its own command. */
export function registerIdentityCommand(program: Command): void {
  addIdentityOptions(
    program
      .command("identity")
      .helpGroup(HELP_GROUPS.auth)
      .summary("Show or pin the default profile's identity")
      .description(
        "Show the Copilot client identities the default profile's credential is accepted " +
          "under, the agents sending each, and the models each lists; --set [id|auto] pins " +
          "one (no value: a menu), --get prints the pin, --del drops it. Named profile: " +
          "`agent profile <name> identity`.",
      ),
  ).action((opts: Opts) => identityAction(opts, null));
}
