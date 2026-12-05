// The Direct-mode GitHub credential over the shared state store (env_state.ts). The domain lives here
// so the agent config writers, health, and the daemon never import the `commands/` layer; the
// interactive surface (the provider prompt, the device flow) is src/commands/auth/sign_in.ts on top,
// and the command (`runAuth`) src/commands/auth/auth.ts.
import { PLANNED_SECRET } from "../../lib/fs/dry_run.ts";
import { dryRunActive } from "../../lib/fs/facade.ts";
import {
  type AuthProvider,
  CopilotEnvState,
  credentialProvider,
  type ProvisionedCredential,
  type StoredCredential,
  type TokenProvider,
} from "../../store/env_state.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import { activeGhLogin, GH_COPILOT_HOST } from "./gh_cli.ts";
import {
  type GhAccountsLook,
  type GhTokenLook,
  ghAccountsLook,
  ghAuthToken,
  ghAuthTokenLook,
} from "./gh_look.ts";
import { type GithubLoginLook, githubLoginLook } from "./github_login.ts";

interface CredentialStatus {
  provider: AuthProvider | null;
  resolves: boolean;
}

/**
 * A thin facade over CopilotEnvState; pass an existing state only to share one read/write cursor.
 * `profile` addresses that named profile's slot, and a named profile NEVER falls back to the default
 * credential: ask, never silently fall back.
 */
export class Credential {
  private readonly state: CopilotEnvState;

  private readonly profile: Profile;

  constructor(state: CopilotEnvState = new CopilotEnvState(), profile: Profile = null) {
    this.state = state;
    this.profile = profile;
  }

  read(): StoredCredential {
    return this.state.readCredential(this.profile);
  }

  provider(): AuthProvider | null {
    // env_state.ts parses the slot at the read boundary, so a corrupt provider already reads as none.
    return credentialProvider(this.read());
  }

  /**
   * NO implicit `gh` fallback: none -> null, and the caller prompts or errors. `gh` substitutes the
   * gh-cli probe so batch callers (the settings-bundle import) memoize one spawn per pinned account;
   * it never changes WHICH source is consulted.
   */
  resolve(gh: (ghUser: string | null) => string | null = ghAuthToken): string | null {
    const credential = this.read();
    switch (credential.kind) {
      case "stored":
        return credential.token;
      case "gh-cli":
        return gh(credential.ghUser);
      case "none":
        return null;
    }
  }

  /**
   * The gh-cli reason comes from THE look that failed, never a second one, so a recorded-but-broken
   * provider never reads as "not logged in" (`agent auth` would then say the opposite). `look` is the test seam.
   */
  resolveWithReason(
    look: (ghUser: string | null) => GhTokenLook = ghAuthTokenLook,
  ): { token: string; reason: null } | { token: null; reason: string } {
    const credential = this.read();
    const slot = this.profile === null ? "" : ` for ${profileLabel(this.profile)}`;
    switch (credential.kind) {
      case "stored":
        return { token: credential.token, reason: null };
      case "none": {
        const login =
          this.profile === null
            ? "run `agent auth` to log in"
            : `run \`agent profile ${this.profile} auth\` to log in ` +
              "(a named profile never falls back to the default credential)";
        return { token: null, reason: `no GitHub credential configured${slot} - ${login}` };
      }
      case "gh-cli": {
        const probe = look(credential.ghUser);
        if (probe.kind === "found") return { token: probe.token, reason: null };
        const who = credential.ghUser === null ? "gh-cli" : `gh-cli as ${credential.ghUser}`;
        const detail = probe.detail;
        const path = detail.includes("PATH")
          ? " (an MCP client or IDE may start this process with a minimal PATH)"
          : "";
        return {
          token: null,
          reason: `provider '${who}' is selected${slot} but no credential resolves: ${detail}${path}`,
        };
      }
    }
  }

  /** Usable RIGHT NOW: a recorded-but-broken provider (gh-cli after `gh` logout) is NOT authenticated,
   *  so init/auth re-ask and start refuses, and a bare `gh` login the user never opted into never counts. */
  isAuthenticated(): boolean {
    return this.resolve() !== null;
  }

  status(): CredentialStatus {
    return { provider: this.provider(), resolves: this.resolve() !== null };
  }

  /** A NAMED profile must already exist: creation is `agent profile <name> add`'s atomic commit, so this
   *  never leaves a half profile behind. */
  record(credential: ProvisionedCredential): void {
    this.state.setCredential(this.profile, credential);
  }

  store(provider: TokenProvider, token: string): void {
    this.record({ kind: "stored", provider, token });
  }

  clear(): boolean {
    return this.state.clearCredential(this.profile);
  }
}

/** BRACKET-FREE by contract: a surface that wants parens adds its own. */
export function credentialSourceLabel(credential: StoredCredential): string | null {
  switch (credential.kind) {
    case "none":
    case "stored":
      return credential.provider;
    case "gh-cli":
      return credential.ghUser === null ? "gh-cli" : `gh-cli as ${credential.ghUser}`;
  }
}

/** An AUTO gh-cli slot names the account it follows right now and every account it may use, so a
 *  read-back through here says whose credit the credential can spend; an unproven or empty look
 *  never guesses. A batch caller passes one memoized `look`. */
export function liveCredentialSourceLabel(
  credential: StoredCredential,
  look: () => GhAccountsLook = ghAccountsLook,
): string | null {
  if (credential.kind === "gh-cli" && credential.ghUser === null) {
    const listing = look();
    const accounts = listing.kind === "listed" ? listing.accounts : [];
    const active = activeGhLogin(accounts);
    const logins = [
      ...new Set(
        accounts.filter((a) => a.host === GH_COPILOT_HOST && a.login !== "").map((a) => a.login),
      ),
    ];
    const parts = [
      active === null ? null : `currently ${active}`,
      logins.length === 0 ? null : `may use ${logins.join(", ")}`,
    ].filter((part) => part !== null);
    // Bracket-free like credentialSourceLabel: the callers add the one paren level.
    return `gh-cli on auto${parts.length === 0 ? "" : `: ${parts.join("; ")}`}`;
  }
  return credentialSourceLabel(credential);
}

/** The read-back label WITH the account (`gh-token as octocat`). The account is a LABEL, never a
 *  gate: a missed look says why and the status it decorates stands. BRACKET-FREE like its peers,
 *  so a miss's raw error text (`dns error (os error 2)`) has its parens turned into commas here. */
export async function accountSourceLabel(
  credential: StoredCredential,
  look: () => GhAccountsLook = ghAccountsLook,
  loginLook: (token: string) => Promise<GithubLoginLook> = githubLoginLook,
): Promise<string | null> {
  if (credential.kind !== "stored") return liveCredentialSourceLabel(credential, look);
  const who = await loginLook(credential.token);
  if (who.login !== null) return `${credential.provider} as ${who.login}`;
  const detail = who.detail.replace(/\s*\(/g, ", ").replace(/\)/g, "");
  return `${credential.provider}; account unverified: ${detail}`;
}

/** A credential that resolves now, with its token. */
export interface ResolvedProvisioned {
  credential: ProvisionedCredential;
  token: string;
}

export function resolveProvisioned(credential: StoredCredential): ResolvedProvisioned | null {
  if (credential.kind === "stored") return { credential, token: credential.token };
  if (credential.kind === "gh-cli") {
    const token = ghAuthToken(credential.ghUser);
    return token === null ? null : { credential, token };
  }
  return null;
}

/** Whether `credential` is a dry run's stand-in for a login that did not run (PLANNED_SECRET).
 *  Only inside a dry run: a real token spelled like the placeholder is a token. */
export function isPlannedCredential(credential: ProvisionedCredential): boolean {
  return dryRunActive() && credential.kind === "stored" && credential.token === PLANNED_SECRET;
}
