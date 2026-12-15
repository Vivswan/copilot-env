// The sign-in behind `agent auth` and the credential step of `add`: the provider picker, the gh
// account chooser, each provider's login, and the one acquisition that never persists (the caller
// owns the single store write). The credential domain is the `Credential` class
// (src/copilot/auth/credential.ts); this is the interactive layer over it.
import { Credential, isPlannedCredential } from "../../copilot/auth/credential.ts";
import {
  activeGhLogin,
  GH_COPILOT_HOST,
  type GhEnvToken,
  ghEnvOnlySource,
  ghTokenEnvVarsLabel,
  ghTokenEnvVarsList,
  ghTokensInEnv,
} from "../../copilot/auth/gh_cli.ts";
import {
  type GhAccountsLook,
  type GhTokenLook,
  ghAccountsLook,
  ghAuthTokenLook,
  ghCliAccountVerdict,
} from "../../copilot/auth/gh_look.ts";
import {
  type GithubLoginLook,
  githubDeviceFlowLogin,
  githubLoginLook,
} from "../../copilot/auth/github_login.ts";
import { enabledHarnesses, noAgentOnError } from "../../harness/registry.ts";
import { wireManagedAgents } from "../../harness/wiring/named.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { PLANNED_SECRET } from "../../lib/fs/dry_run.ts";
import { dryRunActive } from "../../lib/fs/facade.ts";
import { colorEnabled, cyan, paintFor } from "../../lib/terminal/ansi.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { ScannableError, type ScannableMessage, scannable } from "../../lib/terminal/message.ts";
import { prompt, promptSecret } from "../../lib/terminal/prompt.ts";
import {
  AUTH_PROVIDERS,
  type AuthProvider,
  assertProfileSlot,
  CopilotEnvState,
  GH_LOGIN_RE,
  type ProvisionedCredential,
} from "../../store/env_state.ts";
import {
  agentAuthCommand,
  type Profile,
  type ProfileName,
  profileLabel,
} from "../../store/profile.ts";

// Narration to stderr so a caller whose stdout is a contract (`--get`'s token) keeps it clean.
const logger = createStderrLogger();

// Derived from AUTH_PROVIDERS (env_state.ts owns the list) so the flag hints can never drift.
const PROVIDER_CHOICES = AUTH_PROVIDERS.join("|");

function asProvider(provider: string): AuthProvider {
  const p = provider.trim().toLowerCase();
  if ((AUTH_PROVIDERS as readonly string[]).includes(p)) return p as AuthProvider;
  throw new Error(`--provider must be one of: ${AUTH_PROVIDERS.join(", ")} (got '${provider}')`);
}

/** The one `--gh-user` value that is not a login: follow gh's active account, the picker's last entry. */
const GH_USER_AUTO = "auto";

type GhCliAccountChoice = { kind: "pinned"; login: string } | { kind: "auto" } | { kind: "choose" };

/** PINNING IS THE ONLY DEFAULT: the credential never follows an account the user did not choose,
 *  or their Copilot credit would burn on it after a `gh auth login`. Auto comes from two explicit
 *  choices alone, the picker's last option and `--gh-user auto` (so a GitHub user named `auto`
 *  cannot be pinned by the flag); `activeLogin` is the account it
 *  follows right now when the listing named one. The gh looks at write time settle the selection
 *  into the slot (settleGhCliAccount). */
type GhAccountSelection =
  | { kind: "auto"; activeLogin: string | null }
  | { kind: "pinned"; login: string };

type GhCliSlot =
  | { kind: "pinned"; ghUser: string }
  | { kind: "auto"; ghUser: null; activeLogin: string | null };

/** gh-token's null token means "prompt for a paste"; the env read is gh-env's whole job. */
type ResolvedAcquisition =
  | { kind: "copilot" }
  | { kind: "gh-cli"; account: GhCliAccountChoice }
  | { kind: "gh-token"; token: string | null }
  | { kind: "gh-env" };

/** A `--set` token can only travel inside the gh-token variant, and a `--gh-user` pin inside the
 *  gh-cli one, so `authenticate` cannot receive either under the wrong provider and silently drop
 *  it. */
type CredentialAcquisition = { kind: "choose" } | ResolvedAcquisition;

export type { CredentialAcquisition };

function acquisitionForProvider(provider: AuthProvider): ResolvedAcquisition {
  switch (provider) {
    case "gh-token":
      return { kind: "gh-token", token: null };
    case "gh-env":
      return { kind: "gh-env" };
    case "gh-cli":
      return { kind: "gh-cli", account: { kind: "choose" } };
    case "copilot":
      return { kind: "copilot" };
    default:
      return assertNever(provider);
  }
}

/** The one place "--set implies gh-token" and "--gh-user implies gh-cli" live, shared by `agent
 *  auth`, `agent profile <name> auth`, and `agent profile [<name>] add` (which carries --gh-user
 *  alone). */
export function parseAcquisition(
  provider: string | undefined,
  set: string | undefined,
  ghUser: string | undefined,
): CredentialAcquisition {
  if (ghUser !== undefined) {
    if (set !== undefined) {
      throw new Error("--gh-user only applies to `--provider gh-cli` (--set implies gh-token)");
    }
    if (provider !== undefined && asProvider(provider) !== "gh-cli") {
      throw new Error("--gh-user only applies to `--provider gh-cli`");
    }
    const login = ghUser.trim();
    if (login.toLowerCase() === GH_USER_AUTO) return { kind: "gh-cli", account: { kind: "auto" } };
    if (!GH_LOGIN_RE.test(login)) {
      throw new Error(
        "--gh-user must be a GitHub login (1-39 letters, digits, dashes, or underscores) or `auto`",
      );
    }
    return { kind: "gh-cli", account: { kind: "pinned", login } };
  }
  if (set !== undefined) {
    if (provider !== undefined && asProvider(provider) !== "gh-token") {
      throw new Error("--set only applies to `--provider gh-token`");
    }
    return { kind: "gh-token", token: set };
  }
  if (provider === undefined) return { kind: "choose" };
  return acquisitionForProvider(asProvider(provider));
}

/** Keyed exhaustively on AuthProvider so a vocabulary change fails the compile here. */
const PROVIDER_PICKER_DETAIL: Record<AuthProvider, string> = {
  copilot: "device-flow browser login (read:user scope)",
  "gh-cli": "use the machine's `gh auth login`",
  "gh-token": "paste a GitHub token",
  "gh-env": `copy a token from ${ghTokenEnvVarsLabel(" / ")} (headless)`,
};

/** `authCommand` is the slot's own `auth` (agentAuthCommand), the one command whose flags the
 *  ways out name: a fresh profile's `add --auto` carries neither --provider nor --set. */
async function chooseProvider(authCommand: string): Promise<AuthProvider> {
  if (!process.stdin.isTTY) {
    throw new ScannableError({
      headline: "not a terminal - store a credential first.",
      lead: "Pick one:",
      actions: [
        [`${authCommand} --provider gh-env`, PROVIDER_PICKER_DETAIL["gh-env"]],
        [`${authCommand} --provider ${PROVIDER_CHOICES}`, "store a credential by provider"],
        [`${authCommand} --set <token>`, "store a GitHub token"],
      ],
    });
  }
  const value = await prompt("How should GitHub Copilot authenticate?", {
    type: "select",
    options: AUTH_PROVIDERS.map((provider) => ({
      label: `${provider} - ${PROVIDER_PICKER_DETAIL[provider]}`,
      value: provider,
    })),
    cancel: "reject",
  });
  return asProvider(String(value));
}

/** How the chooser may settle: `interactive` asks; `headless` (no TTY) and `dry-run` (a preview
 *  never asks) pin the active account or refuse with the flag that answers. */
type GhAccountChooserMode = "interactive" | "headless" | "dry-run";

/** Without a terminal the active account is pinned, the escape hatches named; anything but the
 *  active account would guess whose credit to spend, so it is an error, never a fallback. */
function settleGhAccountHeadless(
  retry: string,
  mode: "headless" | "dry-run",
  logins: readonly string[],
  allLogins: readonly string[],
  active: string | null,
): GhAccountSelection {
  if (active !== null && logins.includes(active)) {
    logger.info(
      scannable({
        headline: `gh has ${allLogins.length} logged-in accounts; pinning the active one.`,
        evidence: [`active account: ${active}`],
        lead: "Pick one:",
        actions: [
          [`${retry} --gh-user <login>`, "pin another account"],
          [retry, "choose in a terminal (auto included)"],
        ],
      }),
    );
    return { kind: "pinned", login: active };
  }
  const dryRun = mode === "dry-run";
  throw new ScannableError({
    headline: `gh has ${allLogins.length} logged-in accounts and no pinnable active one.`,
    evidence: [`pinnable: ${logins.join(", ")}`],
    lead: dryRun ? "Fix:" : "Pick one:",
    actions: dryRun
      ? [["--gh-user <login>", "add it to plan that landing (a dry run never prompts)"]]
      : [
          [`${retry} --gh-user <login>`, "pin one of them"],
          [retry, "choose in a terminal"],
        ],
  });
}

/**
 * Pinning is the only default: a later `gh auth login` must never switch whose Copilot credit gets
 * spent. When nothing can be pinned honestly this throws naming the escape hatches; auto is only
 * ever the picker's explicit last option. `retry` is the command that runs this acquisition again
 * as it was asked (the owner composes it: a bare `auth` on a stored credential is idempotent and
 * asks nothing); every way out is it or extends it, so a named profile's refusal never sends the
 * reader to the default slot. `look` is a test seam.
 */
export async function chooseGhAccount(
  retry: string,
  look: () => GhAccountsLook = ghAccountsLook,
  mode: GhAccountChooserMode = process.stdin.isTTY ? "interactive" : "headless",
): Promise<GhAccountSelection> {
  const listing = look();
  if (listing.kind !== "listed") {
    throw new ScannableError({
      headline: "could not list gh accounts.",
      evidence: [
        listing.kind === "unproven" ? "`gh auth status` did not run to completion" : listing.detail,
      ],
      lead: "Pick one:",
      actions: [
        [retry, "run it again"],
        [`${retry} --gh-user <login>`, "pin an account by name, no listing needed"],
      ],
    });
  }
  const { accounts } = listing;
  // The SOURCE never filters the menu: gh's status shows only the winning source per login, so an
  // exported GH_TOKEN shadows a saved keyring credential the pick may still land on.
  //
  //   another host               -> excluded, it cannot be served
  //   broken                     -> excluded, pinning it could never verify
  //   every listing an env token -> kept; the menu notes it, loginWithGhCli verifies the pick
  const github = accounts.filter((a) => a.host === GH_COPILOT_HOST && a.broken !== true);
  const logins = [...new Set(github.map((a) => a.login))];
  // Broken entries still count when deciding whether there is a choice: a broken active login is
  // never abandoned for a healthy bystander without asking.
  const allLogins = [
    ...new Set(accounts.filter((a) => a.host === GH_COPILOT_HOST).map((a) => a.login)),
  ];
  const active = activeGhLogin(accounts);
  const envOnly = (login: string): string | null => ghEnvOnlySource(github, login);
  if (logins.length === 0) {
    throw new ScannableError({
      headline: "gh has no logged-in github.com account.",
      lead: "Fix:",
      actions: [
        ["gh auth login", "log in"],
        [retry, "then run it again"],
      ],
    });
  }
  if (logins.length === 1 && allLogins.length === 1) {
    const only = logins[0] ?? "";
    // A sole env-only login's pin can fail verification with no other account to escape to;
    // interactively the user decides, without a TTY the pin proceeds and a failure names the
    // recovery.
    if (envOnly(only) === null || mode !== "interactive") return { kind: "pinned", login: only };
  }
  if (mode !== "interactive") {
    return settleGhAccountHeadless(retry, mode, logins, allLogins, active);
  }
  // The active account leads (the default selection); auto is LAST and explicit.
  const ordered = [...logins].sort((a, b) => Number(b === active) - Number(a === active));
  const value = await prompt("Which gh account should Direct auth use?", {
    type: "select",
    options: ghAccountChoices(ordered, active, envOnly),
    cancel: "reject",
  });
  const login = String(value);
  return login === "" ? { kind: "auto", activeLogin: active } : { kind: "pinned", login };
}

/** The picker's rows: each login, then auto, with what picking it means as the row's hint (a
 *  login runs to 39 characters, so the label carries nothing else). `envOnly` names the env var
 *  a login is listed through when it has no saved credential. Exported for the wording test. */
export function ghAccountChoices(
  ordered: readonly string[],
  active: string | null,
  envOnly: (login: string) => string | null,
): { label: string; value: string; hint: string }[] {
  const activeLabel = active === null ? "" : ` (currently ${active})`;
  return [
    ...ordered.map((login) => {
      const env = envOnly(login);
      const notes = [
        "always use this account",
        login === active ? "currently active" : null,
        env === null ? null : `via $${env}; pinning needs a saved login`,
      ]
        .filter((n) => n !== null)
        .join("; ");
      return { label: login, value: login, hint: notes };
    }),
    // A GitHub login is never empty, so "" cannot collide with a real choice.
    {
      label: GH_USER_AUTO,
      value: "",
      hint: `follow gh's active account${activeLabel}; switches when you switch gh`,
    },
  ];
}

// --- provider acquisition ---------------------------------------------------

/** copilot-env runs GitHub's device flow itself (github_login.ts) and RETURNS the token: the caller's
 *  single store write is the only place it lands, so no proxy-side token file exists to drift from
 *  the store. The prompt goes to stderr like every other narration. */
async function loginWithCopilot(): Promise<string> {
  const token = await githubDeviceFlowLogin({
    announce: (code) => {
      logger.info(
        scannable({
          headline: "Waiting for GitHub.",
          evidence: [`the code is valid ${Math.round(code.expiresInS / 60)} minutes`],
          lead: "Then:",
          actions: [
            [code.verificationUri, "open it in a browser"],
            [code.userCode, "enter this code"],
          ],
        }),
      );
    },
  });
  // The same account line as the token providers, so every landing names who it is.
  const look = await githubLoginLook(token);
  logger.success(`  Using ${tokenLabel("the device-flow token", token, look)}.`);
  return token;
}

/** `$VAR as login`, or when GitHub could not name the account, a glimpse of the token (its ends) so the
 *  user can still tell which one it is, plus why. `subject` is the var or the pasted-token label. */
function tokenLabel(subject: string, token: string, look: GithubLoginLook): string {
  if (look.login !== null) return `${subject} as ${cyan(look.login)}`;
  const glimpse = token.length > 12 ? `${token.slice(0, 6)}...${token.slice(-4)}` : token;
  return `${subject} = ${glimpse}, unverified (${look.detail})`;
}

async function promptForGhToken(): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new ScannableError({
      headline: "no GitHub token given.",
      lead: "Pick one:",
      actions: [
        ["--set <token>", "pass the token"],
        ["--provider gh-env", `copy one of ${ghTokenEnvVarsList()}`],
      ],
    });
  }
  const token = await promptSecret("Paste your Copilot-enabled GitHub token");
  if (token === undefined) throw new Error("cancelled");
  return token;
}

// The account is a LABEL, never a gate: a look that missed says why and the token is used anyway.
// "Using", never "Stored": persistence is the caller's single store write, which `agent profile
// <name> add` commits later, atomically with the profile's mode, and which could still fail after
// this prints.
async function loginWithGhToken(inline: string | null): Promise<string> {
  const token = providedToken(inline ?? (await promptForGhToken()));
  const look = await githubLoginLook(token);
  logger.success(`  Using ${tokenLabel("the provided GitHub token", token, look)}.`);
  return token;
}

/** The one reading of a `--set` (or typed) token, shared by the login and the dry run's plan so a
 *  blank refuses in both before anything else runs. */
function providedToken(raw: string): string {
  const token = raw.trim();
  if (token === "") throw new Error("the provided GitHub token is empty");
  return token;
}

function noEnvTokenError(): Error {
  return new ScannableError({
    headline: "no GitHub token in the environment.",
    lead: "Fix:",
    actions: [[ghTokenEnvVarsList(), "set one of these"]],
  });
}

/** A terminal sees the var and its account before the token is used; headless cannot ask, so it takes
 *  the most specific var and says so. `rerun` is the command that ran this acquisition. */
async function chooseEnvToken(rerun: string): Promise<GhEnvToken & { look: GithubLoginLook }> {
  const found = ghTokensInEnv();
  const first = found[0];
  if (first === undefined) throw noEnvTokenError();
  if (!process.stdin.isTTY) {
    if (found.length > 1) {
      logger.info(
        scannable({
          headline: `Taking $${first.name} (the most specific).`,
          evidence: [`${found.length} of ${ghTokenEnvVarsLabel(", ")} are set`],
          lead: "Then:",
          actions: [[`${rerun} --provider gh-env`, "pick another in a terminal"]],
        }),
      );
    }
    return { ...first, look: await githubLoginLook(first.token) };
  }
  const looked = await Promise.all(
    found.map(async (candidate) => ({
      ...candidate,
      look: await githubLoginLook(candidate.token),
    })),
  );
  const row = (candidate: (typeof looked)[number]): string =>
    tokenLabel(`$${candidate.name}`, candidate.token, candidate.look);
  const only = looked.length === 1 ? looked[0] : undefined;
  if (only !== undefined) {
    const use = await prompt(`Use ${row(only)}?`, {
      type: "confirm",
      initial: true,
      cancel: "undefined",
    });
    if (use !== true) throw new Error("cancelled");
    return only;
  }
  const value = await prompt("Which token should GitHub Copilot use?", {
    type: "select",
    options: looked.map((candidate) => ({ label: row(candidate), value: candidate.name })),
    cancel: "reject",
  });
  const chosen = looked.find((candidate) => candidate.name === String(value));
  if (chosen === undefined) throw new Error(`no such environment token: ${String(value)}`);
  return chosen;
}

async function loginWithGhEnv(rerun: string): Promise<string> {
  const chosen = await chooseEnvToken(rerun);
  logger.success(`  Using ${tokenLabel(`$${chosen.name}`, chosen.token, chosen.look)}.`);
  return chosen.token;
}

/** The settled slot, verified, then the success line: an auto slot names the account it follows
 *  right now whenever that is known (nothing hidden). `look` is a test seam; exported for the
 *  wording tests. `rerun` is the command that ran this acquisition, which the refusal's auto way
 *  out extends with `--gh-user auto`. */
export function loginWithGhCli(
  account: GhAccountSelection,
  look: (ghUser: string | null) => GhTokenLook = ghAuthTokenLook,
  rerun: string = agentAuthCommand(null),
): GhCliSlot {
  const slot = settleGhCliAccount(account, look, rerun);
  if (slot.kind === "pinned") {
    logger.success(
      scannable({
        headline: "Using the gh CLI login as the Direct credential.",
        evidence: [`pinned to account ${slot.ghUser}`],
      }),
    );
  } else {
    const evidence = slot.activeLogin === null ? [] : [`currently account ${slot.activeLogin}`];
    evidence.push("follows gh account switches");
    logger.success(
      scannable({ headline: "Using the gh CLI login on AUTO as the Direct credential.", evidence }),
    );
  }
  return slot;
}

/** Verified BEFORE recording, or a failed check would point `--get` at a `gh` that cannot produce
 *  a token; read-only, so a dry run runs it too. The verdict is the look's (ghCliAccountVerdict),
 *  its refusals worded here around `rerun`. */
function settleGhCliAccount(
  account: GhAccountSelection,
  look: (ghUser: string | null) => GhTokenLook,
  rerun: string,
): GhCliSlot {
  const verdict = ghCliAccountVerdict(account, look);
  switch (verdict.kind) {
    case "serves":
      return account.kind === "pinned"
        ? { kind: "pinned", ghUser: account.login }
        : { kind: "auto", ghUser: null, activeLogin: account.activeLogin };
    case "miss":
      throw ghCliMiss(verdict.look, rerun);
    case "cannot-serve-by-name":
      throw ghCannotServeByName(verdict.login, verdict.detail, rerun);
    default:
      return assertNever(verdict);
  }
}

/** Color carries meaning: the login and each command the reader can run are cyan, nothing else.
 *  `rerun` is the command that ran this acquisition (a fresh profile's `add` has no slot for
 *  `auth` to address yet). `color` is the command edge's; exported with it for the wording test. */
export function ghCannotServeByName(
  login: string,
  detail: string,
  rerun: string,
  color = colorEnabled(),
): ScannableError {
  return new ScannableError({
    headline: "gh cannot serve the pinned account by name.",
    evidence: [`account: ${paintFor(color).cyan(login)}`, detail],
    lead: "Pick one:",
    actions: [
      ["gh auth login", "re-login on gh 2.40 or newer, then retry"],
      [`${rerun} --gh-user ${GH_USER_AUTO}`, "follow gh's active account (switches with gh)"],
    ],
    color,
  });
}

/** An UNPROVEN look wears its own words: "not authenticated" and the `gh auth login` advice are
 *  wrong when gh was never asked. `rerun` is the command that ran this acquisition. */
function ghCliMiss(gh: Exclude<GhTokenLook, { kind: "found" }>, rerun: string): ScannableError {
  switch (gh.kind) {
    case "unproven":
      return new ScannableError({
        headline: "could not check gh authentication.",
        evidence: [gh.detail],
        lead: "Fix:",
        actions: [[rerun, "retry"]],
      });
    case "absent":
      return new ScannableError({
        headline: "gh is not authenticated.",
        evidence: [gh.detail],
        lead: "Fix:",
        actions: [
          ["gh auth login", "log in"],
          [rerun, "then retry"],
        ],
      });
    default:
      return assertNever(gh);
  }
}

/** The flag's or the picker's choice as the selection the slot write settles. `--gh-user auto`
 *  reads gh's account listing once so the success line can name the account it follows now; a
 *  listing that cannot be read leaves it unnamed, since auto resolves without one. */
async function selectGhAccount(
  choice: GhCliAccountChoice,
  chooseAccount: () => Promise<GhAccountSelection>,
): Promise<GhAccountSelection> {
  switch (choice.kind) {
    case "choose":
      return chooseAccount();
    case "pinned":
      return choice;
    case "auto": {
      const listing = ghAccountsLook();
      return {
        kind: "auto",
        activeLogin: listing.kind === "listed" ? activeGhLogin(listing.accounts) : null,
      };
    }
    default:
      return assertNever(choice);
  }
}

/** A dry run acquires nothing: no device flow, no GitHub lookup, no prompt. It plans the slot
 *  write from what the flags carry (a `--set` token, a gh-cli pin), from the same read-only account
 *  resolution the real command runs (gh-cli's saved accounts, never a prompt), or from
 *  PLANNED_SECRET, and says what the real command would do for `profile`'s slot. A bare
 *  acquisition names no provider to plan from. */
async function plannedAcquisition(
  acquisition: CredentialAcquisition,
  profile: Profile,
  rerun: string,
  look: (ghUser: string | null) => GhTokenLook,
  chooseAccount: () => Promise<GhAccountSelection>,
): Promise<ProvisionedCredential> {
  const slot =
    profile === null
      ? "the default profile's credential slot"
      : `${profileLabel(profile)}'s credential slot`;
  switch (acquisition.kind) {
    case "choose":
      throw new ScannableError({
        headline: "a dry run never prompts.",
        evidence: [`no provider to plan ${slot} from`],
        lead: "Pick one:",
        actions: [
          [`--provider <${PROVIDER_CHOICES}>`, "plan that provider's landing"],
          ["--set <token>", "plan a gh-token landing"],
        ],
      });
    case "gh-token": {
      if (acquisition.token === null) {
        throw new ScannableError({
          headline: "a dry run never prompts.",
          evidence: [`no token to plan ${slot} with`],
          lead: "Fix:",
          actions: [["--set <token>", "the token to land"]],
        });
      }
      // The login's own reading, refusal included, before any plan row is landed.
      const token = providedToken(acquisition.token);
      logger.log(
        scannable({
          headline: "Would store the given token.",
          evidence: [`in ${slot}`, "its GitHub account is looked up when the landing is real"],
        }),
      );
      return { kind: "stored", provider: "gh-token", token };
    }
    case "gh-env": {
      // The same environment read as the real command, refused the same way when nothing is set;
      // with several set, the headless rule (the most specific) rather than a prompt.
      const found = ghTokensInEnv();
      const first = found[0];
      if (first === undefined) throw noEnvTokenError();
      const evidence = found.length > 1 ? [`the most specific of ${found.length} set`] : [];
      evidence.push(`in ${slot}`, "its GitHub account is looked up when the landing is real");
      logger.log(scannable({ headline: `Would land the token from $${first.name}.`, evidence }));
      return { kind: "stored", provider: "gh-env", token: first.token };
    }
    case "copilot":
      logger.log(
        scannable({
          headline: "Would run GitHub's device flow and land the token.",
          evidence: [`in ${slot}`],
        }),
      );
      return { kind: "stored", provider: "copilot", token: PLANNED_SECRET };
    case "gh-cli": {
      // The real command's pin resolution, off gh's saved accounts (a read); the arm that would
      // prompt says to pass --gh-user instead.
      const account = await selectGhAccount(acquisition.account, chooseAccount);
      // The same read-only `gh auth token` looks, refused the same way (an env-only account has
      // no saved credential to pin).
      const settled = settleGhCliAccount(account, look, rerun);
      logger.log(
        scannable({
          headline: "Would record the gh CLI login.",
          evidence: [
            settled.kind === "auto"
              ? "on AUTO: gh's active account"
              : `pinned to account ${settled.ghUser}`,
            `in ${slot}`,
          ],
        }),
      );
      return { kind: "gh-cli", ghUser: settled.ghUser };
    }
    default:
      return assertNever(acquisition);
  }
}

/** Never persists: the caller owns the single store write (`authenticate` into an existing slot,
 *  whose mode `agent profile <name> add` recorded first). `profile` names the slot a dry run's
 *  narration speaks of. `options.rerun` is the command that ran this acquisition when it is not
 *  the profile's `auth` (a fresh profile's `add --auto`); `look` and `chooseAccount` are test
 *  substitutes for the gh lookups. */
export async function acquireCredential(
  acquisition: CredentialAcquisition,
  profile: Profile = null,
  options: {
    rerun?: string;
    look?: (ghUser: string | null) => GhTokenLook;
    chooseAccount?: () => Promise<GhAccountSelection>;
  } = {},
): Promise<ProvisionedCredential> {
  const rerun = options.rerun ?? agentAuthCommand(profile);
  // What runs this acquisition again as asked: `auth` must name the provider once more, since a
  // bare `auth` on a stored credential is idempotent; `add --auto` picks it and takes no --provider.
  const retry = options.rerun ?? `${rerun} --provider gh-cli`;
  if (dryRunActive()) {
    return plannedAcquisition(
      acquisition,
      profile,
      rerun,
      options.look ?? ghAuthTokenLook,
      options.chooseAccount ?? (() => chooseGhAccount(retry, undefined, "dry-run")),
    );
  }
  const resolved =
    acquisition.kind === "choose"
      ? acquisitionForProvider(await chooseProvider(agentAuthCommand(profile)))
      : acquisition;
  if (resolved.kind === "gh-token") {
    return { kind: "stored", provider: "gh-token", token: await loginWithGhToken(resolved.token) };
  }
  if (resolved.kind === "gh-env") {
    return { kind: "stored", provider: "gh-env", token: await loginWithGhEnv(rerun) };
  }
  if (resolved.kind === "copilot") {
    return { kind: "stored", provider: "copilot", token: await loginWithCopilot() };
  }
  const look = options.look ?? ghAuthTokenLook;
  const account = await selectGhAccount(
    resolved.account,
    options.chooseAccount ?? (() => chooseGhAccount(retry)),
  );
  return { kind: "gh-cli", ghUser: loginWithGhCli(account, look, rerun).ghUser };
}

/** A named profile's gate before the acquisition: its slot must exist (`agent profile <name> add`
 *  is the only creator), so a typo'd name never costs a device flow; and with a recorded mode the
 *  landing renders the credential into the managed agents, so no agent on is refused here, before
 *  the device flow and the record (the dry run's too). */
function assertNamedAuthLands(profile: ProfileName): void {
  const recorded = assertProfileSlot(profile).mode;
  if (recorded !== null && enabledHarnesses().length === 0) throw noAgentOnError();
}

/** A named profile's slot must already exist (`agent profile <name> add` is the only creator), and the
 *  gate fires BEFORE the acquisition so a typo'd name never costs a device flow. A complete Direct
 *  profile is rebaked here with a fresh selection: the credential write took the previous
 *  credential's stored pair with it, and every re-render bakes the slot's pair, so the landing is
 *  where the new one is probed and stored. */
export async function authenticate(
  acquisition: CredentialAcquisition,
  profile: Profile,
): Promise<AuthProvider> {
  if (profile !== null) assertNamedAuthLands(profile);
  const credential = await acquireCredential(acquisition, profile);
  new Credential(undefined, profile).record(credential);
  if (profile !== null) {
    // The landing completes the profile `add` recorded, or rebakes one already wired: both agents
    // from the slot. A Direct write selects the identity WITH the token, and a dry run's stand-in
    // selects nothing, so the wiring is named, not planned.
    const slot = new CopilotEnvState().readProfileSlot(profile);
    if (slot.kind === "complete") {
      if (isPlannedCredential(credential)) {
        logger.log(
          scannable({
            headline: "Would wire every managed agent for the landed token.",
            evidence: [
              `${profileLabel(profile)} in ${slot.mode} mode${
                slot.mode === "direct" ? ", the Direct identity selected with it" : ""
              }`,
            ],
          }),
        );
      } else {
        await wireManagedAgents(profile, slot.mode, false, "probe");
      }
    }
  }
  return credential.kind === "gh-cli" ? "gh-cli" : credential.provider;
}

/** Throws if acquisition fails, so `agent init` (and every wiring command) errors out rather than
 *  proceed unauthenticated; `agent start` never asks, it refuses (readLaunchToken). `acquisition`
 *  is what `add`'s flags carry; bare, the provider is chosen interactively. A dry run never logs
 *  in: a bare step is refused, and one the flags settle runs the same read-only checks and plans
 *  the landing on the caller's overlay. */
export async function ensureAuthenticated(
  profile: Profile = null,
  acquisition: CredentialAcquisition = { kind: "choose" },
): Promise<void> {
  if (new Credential(undefined, profile).isAuthenticated()) return;
  if (dryRunActive() && acquisition.kind === "choose") {
    const authCommand = agentAuthCommand(profile);
    throw new ScannableError({
      headline: "a dry run never logs in.",
      evidence: [`${profileLabel(profile)} is not authenticated`],
      lead: "Fix:",
      actions: [[authCommand, "log in first, then re-run with --dry-run"]],
    });
  }
  if (!dryRunActive()) logger.log(loggingInLine(profile));
  await authenticate(acquisition, profile);
}

/** The line before an interactive login runs: indented like the add's other step narrations it
 *  prints among. Shared with `agent profile <name> add --auto`, whose login runs the same way. */
export function loggingInLine(profile: Profile): ScannableMessage {
  return scannable({
    headline: "  Not authenticated yet - let's log in to GitHub Copilot.",
    evidence: profile === null ? [] : [`  for ${profileLabel(profile)}`],
  });
}
