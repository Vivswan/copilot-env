// The token copilot-env sends on its own behalf to GitHub's REST API (the release lookups): the
// one read that borrows gh's login without the gh-cli provider. The one-credential rule guards
// whose Copilot credit a token spends, and this read spends none; a token only lifts a rate limit.
import { liveLookupsDisabled } from "../../lib/os/live_lookups.ts";
import { Credential } from "./credential.ts";
import { ghTokenFromEnv } from "./gh_cli.ts";
import { ghAuthToken, memoizedGhToken } from "./gh_look.ts";

/** gh under the live-lookups knob: nothing, never a spawn. */
const NO_GH: typeof ghAuthToken = () => null;

/** The seams, for tests: the environment, and the gh look. */
interface GithubApiTokenDeps {
  env?: NodeJS.ProcessEnv;
  gh?: typeof ghAuthToken;
}

/**
 * The token at hand for a read of GitHub's REST API, or null for an anonymous read: the default
 * credential (a gh-cli one through its pinned account), then COPILOT_GITHUB_TOKEN / GH_TOKEN /
 * GITHUB_TOKEN, then gh's active login. Never asks. Every gh call is a live lookup of this
 * machine, off under CI_NO_LIVE_LOOKUPS_ENV like the others, and made once per account.
 *
 * @throws {Error} the credential store cannot be read
 */
export function githubApiToken(deps: GithubApiTokenDeps = {}): string | null {
  const gh = memoizedGhToken(liveLookupsDisabled() ? NO_GH : (deps.gh ?? ghAuthToken));
  const own = new Credential().resolve(gh);
  if (own !== null) return own;

  const shell = ghTokenFromEnv(deps.env);
  if (shell !== null) return shell;

  return gh(null);
}
