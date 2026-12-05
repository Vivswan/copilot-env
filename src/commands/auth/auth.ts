// `agent auth` and `agent profile [<name>] auth`: the credential command over the sign-in
// (sign_in.ts) and the `Credential` class (src/copilot/auth/credential.ts). The agent Direct
// configs shell into `agent auth --get` at fetch time, so this command is also their resolver.
// The identity verb is the credential command's pin arm (identity.ts holds the survey and the
// pin), so it registers here too.
import type { Command } from "commander";
import { accountSourceLabel, Credential } from "../../copilot/auth/credential.ts";
import { ghTokenEnvVarsLabel } from "../../copilot/auth/gh_cli.ts";
import { profileLaunchers } from "../../harness/registry.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { printWrapped, ScannableError, scannable } from "../../lib/terminal/message.ts";
import { stopTrackedProxy } from "../../proxy/daemon.ts";
import { DAEMON_SIGKILL_GRACE_MS } from "../../proxy/process_scan.ts";
import type { StaticKeyScope } from "../../store/config_registry.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import {
  AUTH_PROVIDERS,
  type AuthProvider,
  assertKnownProfile,
  CopilotEnvState,
  missingProfileSlotError,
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
import { type Opts, valueList } from "../registration.ts";
import { runConfig } from "../settings/config.ts";
import type { ConfigView } from "../settings/config_table.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";
import {
  chooseIdentity,
  type IdentityChoice,
  parseIdentityChoice,
  runIdentities,
  runIdentity,
} from "./identity.ts";
import {
  authenticate,
  type CredentialAcquisition,
  PROVIDER_CHOICES,
  parseAcquisition,
} from "./sign_in.ts";

// Narration to stderr so `--get`'s stdout stays a clean machine-readable token.
const logger = createStderrLogger();

/** Whose baked value a static-key scope names (noteStaticKeyStale). */
const STATIC_KEY_SCOPE_OWNER: Record<Exclude<StaticKeyScope, "none">, string> = {
  all: "Claude's and Codex's",
  claude: "Claude's",
  codex: "Codex's",
};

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

  /** Print the identity survey for the credential as a table; a read, never a write. */
  identities?: boolean;

  /** `true` is the bare flag (interactive choice); a string is the id to pin, or `auto`. */
  identity?: string | boolean;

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

/** `choose` is the bare flag: the interactive pick, in a terminal (identity.ts). */
type IdentityRequest = IdentityChoice | { kind: "choose" };

type AuthAction =
  | { kind: "get"; profile: Profile }
  | { kind: "del"; profile: Profile; dryRun: boolean }
  | { kind: "check"; profile: Profile }
  | { kind: "identities"; profile: Profile }
  | { kind: "identity"; profile: Profile; choice: IdentityRequest }
  | {
      kind: "authenticate";
      profile: Profile;
      acquisition: CredentialAcquisition;
      dryRun: boolean;
    };

const SUB_ACTION_FLAGS = "--get/--del/--check";

function providerConflictError(): Error {
  return new Error(
    `--provider selects how to authenticate and cannot combine with ${SUB_ACTION_FLAGS}`,
  );
}

function ghUserConflictError(): Error {
  return new Error(
    `--gh-user pins the gh account for authentication and cannot combine with ${SUB_ACTION_FLAGS}`,
  );
}

/** The flag pairs that cannot ride together: two sub-actions, a sub-action with `--set`, or a
 *  read-only sub-action with `--dry-run`. */
function refuseSubActionConflicts(args: AuthArgs, subActions: number): void {
  if (subActions > 1) {
    throw new Error("--get, --del, and --check are mutually exclusive");
  }
  if (args.set !== undefined && subActions > 0) {
    throw new Error(`--set provisions a token and cannot combine with ${SUB_ACTION_FLAGS}`);
  }
  // The two writers preview; the reads have nothing to preview.
  if (args.dryRun && subActions > 0 && !args.del) {
    throw new Error(
      "--dry-run previews the credential landing or --del and cannot combine with the read-only " +
        "--get/--check",
    );
  }
}

function parseAuthAction(args: AuthArgs): AuthAction {
  const subActions = [
    args.get,
    args.del,
    args.check,
    args.identities,
    args.identity !== undefined,
  ].filter(Boolean).length;
  refuseSubActionConflicts(args, subActions);
  // Ahead of the provider conflict, so an invalid name keeps reporting itself when a stray
  // --provider rides along.
  const profile: Profile = parseProfileFlag(args.profile);
  if (args.provider !== undefined && subActions > 0) throw providerConflictError();
  if (args.ghUser !== undefined && subActions > 0) throw ghUserConflictError();
  if (args.get) return { kind: "get", profile };
  if (args.del) return { kind: "del", profile, dryRun: Boolean(args.dryRun) };
  if (args.check) return { kind: "check", profile };
  if (args.identities) return { kind: "identities", profile };
  if (args.identity !== undefined) {
    // Validated here, like --provider, so a bad id fails before any probe or prompt.
    const choice: IdentityRequest =
      args.identity === true ? { kind: "choose" } : parseIdentityChoice(String(args.identity));
    return { kind: "identity", profile, choice };
  }
  return {
    kind: "authenticate",
    profile,
    acquisition: parseAcquisition(args.provider, args.set, args.ghUser),
    dryRun: Boolean(args.dryRun),
  };
}

export async function runAuth(args: AuthArgs): Promise<void> {
  const action = parseAuthAction(args);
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
      const token = resolveOrReport(action.profile);
      if (token !== null) await runIdentities(action.profile, token);
      return;
    }
    case "identity": {
      if (action.choice.kind !== "choose") {
        await runIdentity(action.profile, action.choice);
        return;
      }
      if (!process.stdin.isTTY) {
        const { profile } = action;
        throw new ScannableError({
          headline: "no terminal to choose the identity in.",
          lead: "Pick one:",
          actions: [
            [configSetCommand("identity", "<id|auto>", profile), "pin an id, or auto"],
            [agentProfileVerbCommand(profile, "identity"), "show the current identity"],
          ],
        });
      }
      const token = resolveOrReport(action.profile);
      if (token !== null) {
        await runIdentity(action.profile, await chooseIdentity(action.profile, token));
      }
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
        const auth = agentAuthCommand(profile);
        logger.success(
          scannable({
            headline: "Already authenticated.",
            evidence: profile === null ? [source] : [`for ${profileLabel(profile)}`, source],
            lead: "Pick one:",
            actions: [
              [`${auth} --provider <${PROVIDER_CHOICES}>`, "switch the provider"],
              [`${auth} --del`, "clear it"],
            ],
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
          actions: [[`${agentAddCommand(profile)} --direct|--proxy`, "wire it into every agent"]],
        }),
      );
    } else {
      logger.success(
        scannable({
          headline: `Authenticated (${provider}).`,
          evidence: [`for ${profileLabel(profile)}`, `every agent is wired for its ${mode} mode`],
          lead: "Then:",
          actions: profileLaunchers(profile).map(({ command, label }) => [
            command,
            `launch ${label}`,
          ]),
        }),
      );
    }
    if (mode === null) noteStaticKeyStale(profile);
  };
}

/** A baked value (static-key) never follows the store, so only the rewire brings it up to date. */
function noteStaticKeyStale(profile: Profile): void {
  const scope = new CopilotEnvConfig().staticKeyScope(profile);
  if (scope === "none") return;
  const whose = STATIC_KEY_SCOPE_OWNER[scope];
  const rewire = `${agentAddCommand(profile)}${profile === null ? "" : " --direct|--proxy"}`;
  logger.info(
    scannable({
      headline: `static-key is ${scope}.`,
      evidence: [`${whose} baked value stays as it is`],
      lead: "Fix:",
      actions: [[rewire, "rewrites it"]],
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
    .option("--get", "Print the resolved GitHub token.")
    .option("--del", "Clear the stored token.")
    .option("--check", "Exit 0 if a credential resolves, else 1.")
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
      "auth",
      "Sign in, or manage its Copilot credential",
      "Sign this profile in to GitHub Copilot, or manage its credential; both agents use it. " +
        "Default profile: `agent auth`.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "auth");
    return runAuth({ ...authArgs(opts), profile: rawProfile ?? undefined });
  });
}

/** `agent auth`: the default's `agent profile auth`, as its own command. */
export function registerAuthCommand(program: Command): void {
  addAuthOptions(
    program
      .command("auth")
      .helpGroup("Settings:")
      .summary("Manage the default profile's Copilot credential")
      .description(
        "Sign the default profile in to GitHub Copilot, or manage its credential; both agents " +
          "use it. Named profile: `agent profile <name> auth`.",
      ),
  ).action((opts: Opts) => runAuth(authArgs(opts)));
}

// --- the identity verb: the credential command's pin arm ------------------------------------------

/** `set identity <id|auto>` and its `identity --set` alias: the credential command's pin arm
 *  (`auto` stores without a probe). A named profile must exist, as for every other key; a dry run
 *  plans the store write (the probe is a read and may run) and prints the plan. */
export function setIdentity(
  rawProfile: string | null,
  value: string,
  dryRun: boolean,
): Promise<void> {
  if (rawProfile !== null) assertKnownProfile(parseProfileName(rawProfile));
  const pin = () => runAuth({ identity: value, profile: rawProfile ?? undefined });
  return dryRun ? runDryRun(pin) : pin();
}

function addIdentityOptions(cmd: Command): Command {
  return cmd
    .option("--set <id|auto>", "Pin the identity (probed first); `auto` restores probing.")
    .option("--get", "Print the pin (`auto` when probing).")
    .option("--del", "Drop the pin (back to auto).");
}

function identityAction(opts: Opts, rawProfile: string | null): void | Promise<void> {
  const flags = [opts.set !== undefined, Boolean(opts.get), Boolean(opts.del)].filter(Boolean);
  if (flags.length > 1) throw new Error("--set, --get, and --del are mutually exclusive");
  if (opts.set !== undefined) return setIdentity(rawProfile, String(opts.set), false);
  const view: ConfigView = {
    kind: "profile",
    profile: rawProfile === null ? null : parseProfileName(rawProfile),
  };
  if (opts.get) return runConfig({ kind: "get", key: "identity", view });
  if (opts.del) return runConfig({ kind: "unset", key: "identity", view, dryRun: false });
  return runAuth({ identities: true, profile: rawProfile ?? undefined });
}

export function registerIdentityVerb({
  rawProfile,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  addIdentityOptions(
    verb(
      "identity",
      "Show or pin the Copilot client identity",
      "Show the Copilot client identities this profile's credential is accepted under (* marks " +
        "the one in effect). A read, unless a flag pins, prints, or drops the pin.",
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
      .helpGroup("Settings:")
      .summary("Show or pin the default profile's identity")
      .description(
        "Show the Copilot client identities the default profile's credential is accepted " +
          "under; --set <id|auto> pins one, --get prints the pin, --del drops it. " +
          "Named profile: `agent profile <name> identity`.",
      ),
  ).action((opts: Opts) => identityAction(opts, null));
}
