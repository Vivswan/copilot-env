// The gh-token env vars and the ONE recipe for probing gh's login, kept apart from gh_look.ts so the
// CLI help strings and the Direct probes name the same contract without importing the live-probe machinery.
import * as v from "valibot";
import { childEnv } from "../../lib/os/command.ts";

/** Most specific first; reading a token from the environment keeps the secret out of argv and shell history. */
const GH_TOKEN_ENV_VARS = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;

/** Help text and prompt labels derive from the list so they can never drift from what ghTokenFromEnv reads. */
export function ghTokenEnvVarsLabel(separator = "/"): string {
  return GH_TOKEN_ENV_VARS.map((name) => `$${name}`).join(separator);
}

export function ghTokenEnvVarsList(): string {
  return GH_TOKEN_ENV_VARS.join(" / ");
}

type GhTokenEnvVar = (typeof GH_TOKEN_ENV_VARS)[number];

export interface GhEnvToken {
  name: GhTokenEnvVar;
  token: string;
}

/** Every set var, most specific first, so a headless pick and a menu read the same list. */
export function ghTokensInEnv(env: NodeJS.ProcessEnv = process.env): GhEnvToken[] {
  const found: GhEnvToken[] = [];
  for (const name of GH_TOKEN_ENV_VARS) {
    const token = env[name]?.trim();
    if (token) found.push({ name, token });
  }
  return found;
}

export function ghTokenFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  return ghTokensInEnv(env)[0]?.token ?? null;
}

/** Shared by every "is gh authenticated?" probe. */
const GH_AUTH_TIMEOUT_MS = 5000;

/** Named on every gh token call: a bare `gh auth token` follows GH_HOST to another host's credential. */
export const GH_COPILOT_HOST = "github.com";

/**
 * One recipe for the token capture and the health probe, so the command and its timeout never
 * drift.
 *
 *   gh's RESOLVED path  -> the binary the look found, spawned directly
 *   stdio               -> the caller's: capture the token, or keep it out of process memory
 */
export function ghAuthTokenSpawnSpec(ghPath: string, ghUser: string | null = null): GhSpawnSpec {
  return {
    file: ghPath,
    args:
      ghUser === null
        ? ["auth", "token", "--hostname", GH_COPILOT_HOST]
        : ["auth", "token", "--user", ghUser, "--hostname", GH_COPILOT_HOST],
    timeout: GH_AUTH_TIMEOUT_MS,
    env: childEnv(),
  };
}

export interface GhSpawnSpec {
  file: string;
  args: string[];
  timeout: number;
  env: Record<string, string>;
}

/** What a completed or failed gh spawn left behind; `status` null with no error is the timeout kill. */
export interface GhSpawnResult {
  status: number | null;
  error?: unknown;
  stdout?: string | null;
  stderr?: string | null;
}

/**
 * Scoped to GH_COPILOT_HOST because only its accounts can be pinned, and the output is machine-parsed.
 *
 *   a bare status   -> probes EVERY known host; one unreachable enterprise host eats the timeout
 *   --json hosts    -> every account with its state on stdout, exit 0 whatever the states (gh 2.81+)
 *   forced ANSI     -> gh colors the JSON for a forced TTY, so color forcers are stripped and NO_COLOR set
 */
export function ghAuthStatusSpawnSpec(ghPath: string): GhSpawnSpec {
  const colorForcers = ["CLICOLOR", "CLICOLOR_FORCE", "FORCE_COLOR", "GH_FORCE_TTY"];
  return {
    file: ghPath,
    args: ["auth", "status", "--hostname", GH_COPILOT_HOST, "--json", "hosts"],
    timeout: GH_AUTH_TIMEOUT_MS,
    env: childEnv({
      extra: { NO_COLOR: "1" },
      omit: (upper) => colorForcers.includes(upper),
    }),
  };
}

/** One `gh auth status` entry. `source` never proves that `gh auth token --user` can serve the
 *  account: an env var SHADOWS a saved keyring credential for the same login, so loginWithGhCli
 *  verifies that at selection time. */
export interface GhAccount {
  /** As gh lists it; only GH_COPILOT_HOST entries can be pinned. */
  host: string;

  /** "" when gh could not resolve an env token's login (such an entry is broken). */
  login: string;

  /** gh's `active` flag; a listing that marks none falls to activeGhLogin's only-login rule. */
  active: boolean;

  /** gh's `tokenSource`: `keyring`, the hosts.yml path, or an env var name; "" once gh dropped a rejected refresh credential. */
  source: string;

  /** A FAILED login, never in the picker, kept so its active marker still names the account gh auto-follows. */
  broken?: true;
}

/** The ACTIVE github.com account (a broken one still names itself: it IS what auto follows), else the
 *  only account when the listing marks none active. The only-login fallback needs the WHOLE list to
 *  agree, broken entries included, so a dropped-marker ambiguity never names the wrong account. */
export function activeGhLogin(accounts: GhAccount[]): string | null {
  const github = accounts.filter((a) => a.host === GH_COPILOT_HOST);
  const active = github.find((a) => a.active) ?? null;
  if (active !== null) return active.login === "" ? null : active.login;
  // Agreement BEFORE dropping unnamed entries: an unnamed broken sibling makes the followed account ambiguous.
  const logins = [...new Set(github.map((a) => a.login))];
  if (logins.length !== 1) return null;
  const only = logins[0] ?? "";
  return only === "" ? null : only;
}

/** The env var a login is listed through when its EVERY listing is an env-token source, so it may
 *  have no saved credential behind it; null while a saved one is listed. */
export function ghEnvOnlySource(github: readonly GhAccount[], login: string): string | null {
  const sources = github.filter((a) => a.login === login).map((a) => a.source);
  const envSource = sources.find((s) => /_TOKEN$/.test(s));
  if (envSource === undefined) return null;
  return sources.every((s) => /_TOKEN$/.test(s)) ? envSource : null;
}

/** gh's `--json hosts` document, the fields the menu reads; `state` is `success` or a failure word. */
const GH_AUTH_STATUS_SCHEMA = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    hosts: v.record(
      v.string(),
      v.array(
        v.object({
          state: v.string(),
          active: v.boolean(),
          host: v.string(),
          login: v.string(),
          tokenSource: v.string(),
        }),
      ),
    ),
  }),
);

/** A choice-menu and naming input; the token verdict itself always comes from `gh auth token`
 *  (ghAuthVerdict). A broken login is kept, since its active flag still names what auto follows. */
export function parseGhAuthStatusAccounts(output: string): GhAccount[] {
  const status = v.safeParse(GH_AUTH_STATUS_SCHEMA, output);
  if (!status.success) return [];
  const accounts: GhAccount[] = [];
  const seen = new Set<string>();
  for (const entry of Object.values(status.output.hosts).flat()) {
    const account: GhAccount = {
      host: entry.host,
      login: entry.login,
      active: entry.active,
      source: entry.tokenSource,
    };
    if (entry.state !== "success") account.broken = true;
    // Dedup EXACT repeats only: gh lists an env-token login before the saved accounts, and the same
    // login under both sources must keep the pinnable saved entry.
    const key = `${account.host}|${account.login}|${account.source}|${account.broken ?? false}`;
    if (seen.has(key)) continue;
    seen.add(key);
    accounts.push(account);
  }
  return accounts;
}

/** Exported for tests. A spawn that never completed (an error, the timeout kill) proves NOTHING, and
 *  "unproven" keeps the caller from handing out false "run `gh auth login`" advice. */
export function ghAuthVerdict(result: {
  status: number | null;
  error?: unknown;
}): boolean | "unproven" {
  if (result.error || result.status === null) return "unproven";
  return result.status === 0;
}
