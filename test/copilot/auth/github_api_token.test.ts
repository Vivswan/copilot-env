import { githubApiToken } from "../../../src/copilot/auth/github_api_token.ts";
import { CI_NO_LIVE_LOOKUPS_ENV } from "../../../src/lib/os/live_lookups.ts";
import { CopilotEnvState, type ProvisionedCredential } from "../../../src/store/env_state.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

// The order is the contract docs/install/update.md states for what the release lookup sends. The
// gh step, pinned or active, is a live lookup of this machine the suite must never reach, and a
// look that misses is made once: the credential's own ask and the fallback share it. A row's `gh`
// is gh's answer per account asked, "" for its active login; an absent account is a miss.
test("githubApiToken: the own credential, then the shell's token, then gh's login, asked once; the live-lookups knob keeps gh out of every step", () => {
  const rows: {
    name: string;
    stored?: ProvisionedCredential;
    env: Record<string, string>;
    gh: Record<string, string>;
    liveLookups: boolean;
    token: string | null;
    asked: (string | null)[];
  }[] = [
    {
      name: "a stored credential wins; gh is never asked",
      stored: { kind: "stored", provider: "copilot", token: "gho_stored" },
      env: { GH_TOKEN: "ghp_shell" },
      gh: { "": "gho_active" },
      liveLookups: true,
      token: "gho_stored",
      asked: [],
    },
    {
      name: "a gh-cli credential through its pinned account",
      stored: { kind: "gh-cli", ghUser: "octocat" },
      env: { GH_TOKEN: "ghp_shell" },
      gh: { octocat: "gho_pinned", "": "gho_active" },
      liveLookups: true,
      token: "gho_pinned",
      asked: ["octocat"],
    },
    {
      name: "a gh-cli credential gh cannot serve falls to the shell's token",
      stored: { kind: "gh-cli", ghUser: "octocat" },
      env: { GITHUB_TOKEN: "ghp_shell" },
      gh: {},
      liveLookups: true,
      token: "ghp_shell",
      asked: ["octocat"],
    },
    {
      name: "an auto gh-cli credential gh cannot serve: the one miss serves the fallback too",
      stored: { kind: "gh-cli", ghUser: null },
      env: {},
      gh: {},
      liveLookups: true,
      token: null,
      asked: [null],
    },
    {
      name: "nothing stored: the shell's token",
      env: { GITHUB_TOKEN: "ghp_shell" },
      gh: { "": "gho_active" },
      liveLookups: true,
      token: "ghp_shell",
      asked: [],
    },
    {
      name: "nothing stored, nothing in the shell: gh's active login",
      env: {},
      gh: { "": "gho_active" },
      liveLookups: true,
      token: "gho_active",
      asked: [null],
    },
    {
      name: "gh with no login either: anonymous",
      env: {},
      gh: {},
      liveLookups: true,
      token: null,
      asked: [null],
    },
    {
      name: "the knob keeps gh out of the fallback",
      env: {},
      gh: { "": "gho_active" },
      liveLookups: false,
      token: null,
      asked: [],
    },
    {
      name: "the knob keeps gh out of a pinned gh-cli credential: the shell's token serves",
      stored: { kind: "gh-cli", ghUser: "octocat" },
      env: { GITHUB_TOKEN: "ghp_shell" },
      gh: { octocat: "gho_pinned" },
      liveLookups: false,
      token: "ghp_shell",
      asked: [],
    },
    {
      name: "the knob keeps gh out of an auto gh-cli credential: anonymous",
      stored: { kind: "gh-cli", ghUser: null },
      env: {},
      gh: { "": "gho_active" },
      liveLookups: false,
      token: null,
      asked: [],
    },
    {
      name: "a stored token stands under the knob",
      stored: { kind: "stored", provider: "gh-token", token: "ghu_stored" },
      env: {},
      gh: {},
      liveLookups: false,
      token: "ghu_stored",
      asked: [],
    },
  ];
  const restoreEnv = envSnapshot([CI_NO_LIVE_LOOKUPS_ENV]);
  let home = "";
  try {
    for (const row of rows) {
      home = removeDir(home);
      home = isolateProxyHome("copilot-api-token-");
      if (row.stored !== undefined) new CopilotEnvState().setCredential(null, row.stored);
      if (row.liveLookups) delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
      else process.env[CI_NO_LIVE_LOOKUPS_ENV] = "1";
      const asked: (string | null)[] = [];
      const gh = (ghUser: string | null = null): string | null => {
        asked.push(ghUser);
        return row.gh[ghUser ?? ""] ?? null;
      };
      expect(githubApiToken({ env: row.env, gh }), row.name).toBe(row.token);
      expect(asked, row.name).toEqual(row.asked);
    }
  } finally {
    restoreEnv();
    removeDir(home);
  }
});
