// The gh CLI look-ups behind a `gh-cli` credential: one `gh auth token` per look (the pinned
// `--user` form for a pin), the account listing, and the proven/unproven marks a consumer renders.
import { spawn, spawnSync } from "node:child_process";
import { findCommand } from "../../lib/os/command.ts";
import {
  type GhAccount,
  type GhSpawnResult,
  type GhSpawnSpec,
  ghAuthStatusSpawnSpec,
  ghAuthTokenSpawnSpec,
  ghAuthVerdict,
  parseGhAuthStatusAccounts,
} from "./gh_cli.ts";

/** `unproven` means the look never RAN to completion (the gh spawn errored or was killed), so a
 *  consumer must say "could not check", never "gh is not authenticated". `absent` is
 *  proven: gh is missing, or it RAN and produced no token. Each miss carries what the spawn or the
 *  `gh` probe reported, and a found token names the gh call that served it, as a report names it. */
export type GhTokenLook =
  | { kind: "found"; token: string; command: string }
  | { kind: "absent"; detail: string }
  | { kind: "unproven"; detail: string };

function firstStderrLine(stderr: string | null | undefined): string {
  return (stderr ?? "").trim().split(/\r?\n/)[0]?.trim() ?? "";
}

/** The call as the user could retype it, so a miss names the gh call it reports. */
function ghCommandLabel(spec: Pick<GhSpawnSpec, "args">): string {
  return `gh ${spec.args.join(" ")}`;
}

/** Exported for tests. Empty output on exit 0 is a proven miss: gh RAN. The detail quotes the
 *  command and gh's first stderr line. */
export function ghTokenLookFromSpawn(
  result: GhSpawnResult,
  command = "gh auth token",
): GhTokenLook {
  const verdict = ghAuthVerdict(result);
  if (verdict === "unproven") {
    const cause = result.error instanceof Error ? result.error.message : "the spawn was killed";
    return { kind: "unproven", detail: `\`${command}\` did not complete (${cause})` };
  }
  const stderr = firstStderrLine(result.stderr);
  const said = stderr ? `: ${stderr}` : "";
  if (!verdict) {
    return { kind: "absent", detail: `\`${command}\` exited ${result.status}${said}` };
  }
  const token = (result.stdout ?? "").trim();
  return token
    ? { kind: "found", token, command }
    : { kind: "absent", detail: `\`${command}\` printed no token${said}` };
}

function runGhSpec(s: GhSpawnSpec): GhSpawnResult {
  return spawnSync(s.file, s.args, {
    encoding: "utf8",
    timeout: s.timeout,
    windowsHide: true,
    env: s.env,
  });
}

/** A settled child's pipes get this long to hand over their last bytes while another holder keeps them open. */
const PIPE_HANDOVER_GRACE_MS = 100;

/**
 * Exported for tests. Settles on `exit`, never on `close`: a descendant gh left behind holding the
 * pipes (a credential helper, a browser opener) keeps `close` from firing for seconds while gh's
 * answer is already here. The streams then end on their own right after the exit; when they do
 * not, a short grace hands over what was read and the rest is the descendant's, not gh's.
 */
export function runGhSpecAsync(s: GhSpawnSpec): Promise<GhSpawnResult> {
  return new Promise((resolve) => {
    const child = spawn(s.file, s.args, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: s.timeout,
      windowsHide: true,
      env: s.env,
    });
    let stdout = "";
    let stderr = "";
    let exited: Pick<GhSpawnResult, "status" | "error"> | null = null;
    let openStreams = 2;
    let settled = false;
    const finish = (): void => {
      if (settled || exited === null) return;
      settled = true;
      // Our ends of the pipes close with the answer; a descendant's writes are not gh's.
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ ...exited, stdout, stderr });
    };
    const streamEnded = (): void => {
      openStreams--;
      if (openStreams === 0) finish();
    };
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.stdout?.on("end", streamEnded);
    child.stderr?.on("end", streamEnded);
    const onExit = (result: Pick<GhSpawnResult, "status" | "error">): void => {
      exited = result;
      if (openStreams === 0) finish();
      else setTimeout(finish, PIPE_HANDOVER_GRACE_MS).unref();
    };
    child.on("error", (error) => onExit({ status: null, error }));
    child.on("exit", (code, signal) => onExit({ status: signal === null ? code : null }));
  });
}

/**
 * ONE gh call per look, on the shared recipe (ghAuthTokenSpawnSpec): the pinned `--user` form for a
 * pin, the plain `gh auth token` for gh's active account. The pin follows no `gh auth switch`; it
 * fails only when gh cannot serve that account by name (logged out, a single-account hosts.yml
 * written before gh 2.40 with no `users:` map, or gh older than 2.40), as a proven miss quoting
 * gh's own refusal; the caller renders the `gh auth login` advice. Exported for tests (`run` is
 * the spawn seam).
 */
export function ghAuthTokenLookVia(
  ghUser: string | null,
  ghPath: string,
  run: (spec: GhSpawnSpec) => GhSpawnResult = runGhSpec,
): GhTokenLook {
  const spec = ghAuthTokenSpawnSpec(ghPath, ghUser);
  return ghTokenLookFromSpawn(run(spec), ghCommandLabel(spec));
}

/** The same call off the event loop, for probes that overlap other work (`agent health`). */
export async function ghAuthTokenLookAsync(
  ghUser: string | null,
  ghPath: string,
): Promise<GhTokenLook> {
  const spec = ghAuthTokenSpawnSpec(ghPath, ghUser);
  return ghTokenLookFromSpawn(await runGhSpecAsync(spec), ghCommandLabel(spec));
}

/** `ghUser` pins the call to that gh account; null follows gh's active account. */
export function ghAuthTokenLook(ghUser: string | null = null): GhTokenLook {
  const gh = findCommand("gh");
  if (gh.kind === "absent") return { kind: "absent", detail: "`gh` is not on this process's PATH" };
  return ghAuthTokenLookVia(ghUser, gh.path);
}

/**
 * Accepted flatten: a FAILED look reads null here. Only for resolver consumers whose miss action is
 * non-destructive (report-and-ask, a skipped import slot, a profile re-acquisition). A site that
 * renders a gh AUTH verdict goes through ghAuthTokenLook and honors the `unproven` mark.
 */
export function ghAuthToken(ghUser: string | null = null): string | null {
  const look = ghAuthTokenLook(ghUser);
  return look.kind === "found" ? look.token : null;
}

/** The account listing: a choice-menu and naming input. A listing is proven even when empty (gh
 *  absent, or no login saved); `unproven` is a look that never RAN to completion; `failed` is a gh
 *  that ran and refused to list, its `detail` naming why. chooseGhAccount refuses every miss: an
 *  unproven listing asks for a retry, a failed one carries its own fix, an empty one asks for
 *  `gh auth login`. */
export type GhAccountsLook =
  | { kind: "listed"; accounts: GhAccount[] }
  | { kind: "unproven" }
  | { kind: "failed"; detail: string };

/** The first gh release whose `gh auth status` takes `--json` (cli/cli#11544). */
const GH_AUTH_STATUS_JSON_SINCE = "2.81.0";

/** Exported for tests. Under `--json` gh exits 0 whatever the accounts' states, so a non-zero exit
 *  is a gh that listed nothing: one too old to know the flag (its usage error names it), or a
 *  fatal error, quoted. */
export function ghAccountsLookFromSpawn(result: GhSpawnResult): GhAccountsLook {
  const verdict = ghAuthVerdict(result);
  if (verdict === "unproven") return { kind: "unproven" };
  if (!verdict) {
    const stderr = firstStderrLine(result.stderr);
    const detail = /unknown flag: --json/.test(stderr)
      ? `gh is older than ${GH_AUTH_STATUS_JSON_SINCE}, the first with \`gh auth status --json\`; upgrade gh`
      : `\`gh auth status --json hosts\` exited ${result.status}${stderr ? `: ${stderr}` : ""}`;
    return { kind: "failed", detail };
  }
  return { kind: "listed", accounts: parseGhAuthStatusAccounts(result.stdout ?? "") };
}

export function ghAccountsLook(): GhAccountsLook {
  const gh = findCommand("gh");
  if (gh.kind === "absent") return { kind: "listed", accounts: [] };
  return ghAccountsLookFromSpawn(runGhSpec(ghAuthStatusSpawnSpec(gh.path)));
}

/** The gh account a `gh-cli` credential follows: one login pinned, or gh's active account. */
export type GhCliAccount = { kind: "auto" } | { kind: "pinned"; login: string };

/** Whether `gh auth token` serves the account, judged BEFORE the slot is recorded (a failed check
 *  would otherwise point the resolver at a `gh` that cannot produce a token); read-only, so a dry
 *  run runs it too. `ghUser` is the slot's own value: the pinned login, or null on auto. */
export type GhCliAccountVerdict =
  | { kind: "serves"; ghUser: string | null }
  | { kind: "miss"; look: Exclude<GhTokenLook, { kind: "found" }> }
  | { kind: "cannot-serve-by-name"; login: string; detail: string };

/** The pin's own `--user` look is the only one asked. The plain call's token is whichever account
 *  gh has active, so a miss never consults it: a hosts.yml gh wrote before 2.40 (no `users:` map)
 *  and a gh older than 2.40 both refuse a login by name while serving the plain call, and the
 *  credential following that account would spend whatever account a later `gh auth login` makes
 *  active. `look` is a test seam. */
export function ghCliAccountVerdict(
  account: GhCliAccount,
  look: (ghUser: string | null) => GhTokenLook = ghAuthTokenLook,
): GhCliAccountVerdict {
  if (account.kind === "auto") {
    const gh = look(null);
    return gh.kind === "found" ? { kind: "serves", ghUser: null } : { kind: "miss", look: gh };
  }
  const pinned = look(account.login);
  switch (pinned.kind) {
    case "found":
      return { kind: "serves", ghUser: account.login };
    case "unproven":
      return { kind: "miss", look: pinned };
    case "absent":
      return { kind: "cannot-serve-by-name", login: account.login, detail: pinned.detail };
  }
}
