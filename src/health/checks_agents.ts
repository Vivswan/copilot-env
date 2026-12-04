// Pure evaluators for the agent wiring: how Codex, Claude, and Claude Desktop
// stand against the facts probe.ts gathered, plus the `--live` end-to-end
// checks. No I/O, like checks.ts, whose evaluateAll registers these alongside
// the environment and runtime checks.
import { basename, dirname } from "node:path";
import type { ManagedAgentId } from "../agents/configure.ts";
import { antigravitySyncCommand } from "../antigravity/config.ts";
import { type ClaudeDesktopStatus, renderClaudeDesktopStatus } from "../claude/desktop_status.ts";
import { codexHostDriftFrom, codexHostDriftLine } from "../codex/host.ts";
import type { CodexOtherReason } from "../codex/inspect.ts";
import { codexConfigPath, codexProfileConfigPath, codexProviderId } from "../codex/paths.ts";
import type { AuthProvider, ProfileMode } from "../copilot_api/env_state.ts";
import { isDirectBaseUrl } from "../copilot_api/integration_identity.ts";
import { agentAuthCommand, agentStartCommand, type Profile } from "../copilot_api/profile.ts";
import { assertNever } from "../utils/assert.ts";
import type {
  AntigravityFacts,
  BakedCredentialFreshness,
  ClaudeFacts,
  CodexDirectAuthFacts,
  CodexFacts,
  CodexHostFacts,
  LiveProbeFacts,
} from "./facts.ts";
import { type CheckOutcome, type CheckResult, meta, profileAddFix } from "./types.ts";

/** The one could-not-check line for every gh-cli verdict (the default, a named profile, both
 *  agents' Direct checks). `detail` is the look's own account of what happened: the completed
 *  calls' answers and the call that did not complete, so a killed fallback status probe is never
 *  reported as "`gh auth token` did not run" when that call did. Absent detail keeps the generic
 *  line. */
export function ghCouldNotCheck(detail: string | undefined, accountClause: string): string {
  const why = detail ?? "`gh auth token` did not run to completion";
  return `could not check gh authentication (${why}; ${accountClause})`;
}

/** The account note for a gh-cli verdict line, on the failing and unproven lines too (no hidden
 *  information): the pinned login, or the account an auto slot follows right now (bare AUTO when
 *  the list was unreadable). */
export function ghAccountClause(pin: string | null, followed: string | null): string {
  if (pin !== null) return `account '${pin}'`;
  if (followed !== null) return `AUTO - currently account ${followed}`;
  return "AUTO - follows gh's active account";
}

/**
 * Shared by the Codex and Claude Direct checks: both mint the bearer via `gh auth token`.
 * Callers wrap `ghFix` in their own fix selection (a base-URL/provider fix takes precedence). An
 * UNPROVEN probe keeps the warn direction but wears could-not-check words: "not found" / "not
 * authenticated" and their advice would be false claims about a check that never happened.
 */
function describeDirectGhAuth(a: CodexDirectAuthFacts): {
  ok: boolean;
  detail: string;
  ghFix: string;
} {
  // The account is part of the verdict: a pinned slot's verdict is about THAT account (gh's
  // active login is exactly what it did NOT check), and ghActiveLogin is its own probe, so an
  // auto slot names its account even on the unproven line.
  const accountClause = ghAccountClause(a.ghUser ?? null, a.ghActiveLogin ?? null);
  const pinned = (a.ghUser ?? null) !== null;
  const account = pinned ? ` as ${accountClause}` : ` (${accountClause})`;
  switch (a.kind) {
    case "unproven":
      return {
        ok: false,
        detail: `gh auth: ${ghCouldNotCheck(a.ghDetail, accountClause)}`,
        ghFix: "re-run `agent health` (the gh check did not run to completion)",
      };
    case "absent":
      return a.command === null
        ? {
            ok: false,
            detail: "gh auth: GitHub CLI not found",
            ghFix: "install gh and run gh auth login",
          }
        : {
            ok: false,
            detail: `gh auth: ${a.command} is not authenticated${account}`,
            ghFix: "gh auth login",
          };
    case "found":
      return {
        ok: true,
        detail: `gh auth: authenticated via ${a.command}${account}`,
        ghFix: "gh auth login",
      };
    default:
      return assertNever(a);
  }
}

/** The `directAuth` row of the health JSON. Its field presence and key order are the report's
 *  contract, so the row is projected here rather than serialized from the facts union. */
interface DirectAuthJson {
  command: string | null;
  authenticated: boolean;
  unproven?: true;
  ghUser?: string | null;
  ghCommand?: string;
  ghDetail?: string;
  ghActiveLogin?: string | null;
}

function directAuthJson(a: CodexDirectAuthFacts): DirectAuthJson {
  const ghUser = a.ghUser === undefined ? {} : { ghUser: a.ghUser };
  const ghActiveLogin = a.ghActiveLogin === undefined ? {} : { ghActiveLogin: a.ghActiveLogin };
  switch (a.kind) {
    case "found":
      return {
        command: a.command,
        authenticated: true,
        ...ghUser,
        ghCommand: a.ghCommand,
        ...ghActiveLogin,
      };
    case "absent":
      return {
        command: a.command,
        authenticated: false,
        ...ghUser,
        ...(a.command === null ? {} : { ghDetail: a.ghDetail }),
        ...ghActiveLogin,
      };
    case "unproven":
      return {
        command: a.command,
        authenticated: false,
        unproven: true,
        ...ghUser,
        ghDetail: a.ghDetail,
        ...ghActiveLogin,
      };
    default:
      return assertNever(a);
  }
}

type DirectAuthVerdict =
  | { status: "ok"; authLine: string }
  | { status: "warn"; authLine: string; fix: string };

/** How a static wiring's baked value stands against what a rewire would bake; the stale arm names
 *  the rewire because nothing else refreshes a baked value. */
function bakedCredentialClause(
  freshness: BakedCredentialFreshness | undefined,
  rewire: string,
): { stale: boolean; clause: string } {
  switch (freshness) {
    case "stale":
      return { stale: true, clause: `; out of step with the store, re-run \`${rewire}\`` };
    case "unchecked":
      return { stale: false, clause: "; freshness not checked" };
    case "fresh":
    case undefined:
      return { stale: false, clause: "" };
    default:
      return assertNever(freshness);
  }
}

/** The identical decision (static value -> stored token -> gh-cli -> nothing resolves) for
 *  checkCodex and checkClaude. `wiringOk` is each agent's "rest of the wiring is right" signal
 *  (Codex: providerWired; Claude: base URL matches); `directFix` its `agent <cli> --direct` repair. */
function directAuthVerdict(
  f: {
    directUsesToken: boolean;
    provider?: AuthProvider | null;
    directAuth: CodexDirectAuthFacts;
    credential?: "command" | "static" | "none" | null;
    bakedCredential?: BakedCredentialFreshness;
  },
  wiringOk: boolean,
  directFix: string,
  profile: Profile,
): DirectAuthVerdict {
  const getCommand = `${agentAuthCommand(profile)} --get`;
  const authFix = agentAuthCommand(profile);
  if (f.credential === "static") {
    const baked = bakedCredentialClause(f.bakedCredential, directFix);
    const authLine = `auth: GitHub token baked into the config (static-key${baked.clause})`;
    return wiringOk && !baked.stale
      ? { status: "ok", authLine }
      : { status: "warn", authLine, fix: directFix };
  }
  if (f.directUsesToken) {
    const authLine = `auth: stored GitHub token (${getCommand}, no gh CLI)`;
    return wiringOk ? { status: "ok", authLine } : { status: "warn", authLine, fix: directFix };
  }
  if (f.provider === "gh-cli") {
    const { ok: authOk, detail: authLine, ghFix } = describeDirectGhAuth(f.directAuth);
    return wiringOk && authOk
      ? { status: "ok", authLine }
      : { status: "warn", authLine, fix: wiringOk ? ghFix : directFix };
  }
  // A scoped report (`agent health --scope codex`) has no auth row of its own, so a missing
  // credential names its login here even when the rewire is also due.
  return {
    status: "warn",
    authLine: `auth: no credential resolves via \`${getCommand}\``,
    fix: wiringOk ? authFix : `${authFix}, then ${directFix}`,
  };
}

/** A NAMED profile's wiring is DERIVED from its slot's recorded mode; a managed wiring in the
 *  OTHER mode is an interrupted rewire (`profile <name> add` switched the slot but not this agent)
 *  and must not read green. Null when the modes agree, or there is no recorded mode to compare. */
function modeMismatch(
  profile: Profile,
  f: { providerMode: string; expectedMode?: ProfileMode | null },
): { line: string; fix: string } | null {
  if (profile === null || f.expectedMode == null) return null;
  if (f.providerMode !== "direct" && f.providerMode !== "proxy") return null;
  if (f.providerMode === f.expectedMode) return null;
  return {
    line: `wired ${f.providerMode}, but the profile's recorded mode is ${f.expectedMode} (out of step with the store slot)`,
    fix: profileAddFix(profile),
  };
}

/** Keyed off the reason the classifier minted (exhaustive, so a new reason forces a verdict), with
 *  the repair: `repair <file>` for the broken one. Null = "custom": a foreign selection is
 *  re-wirable, so checkCodex's generic model_provider reporting owns it. */
function codexOtherLine(
  reason: CodexOtherReason,
  configPath: string,
  profile: Profile,
): { line: string; repair: string } | null {
  // The inspector mints a profile reason only for a named inspection, so the fallback is unreached.
  const profileFile =
    profile === null ? configPath : codexProfileConfigPath(dirname(configPath), profile);
  switch (reason) {
    case "malformed":
      return { line: "config.toml is present but not valid TOML", repair: `repair ${configPath}` };
    case "read-error":
      return { line: "config.toml exists but could not be read", repair: `repair ${configPath}` };
    case "profile-malformed":
      return {
        line: `${basename(profileFile)} is present but not valid TOML`,
        repair: `repair ${profileFile}`,
      };
    case "profile-read-error":
      return {
        line: `${basename(profileFile)} exists but could not be read`,
        repair: `repair ${profileFile}`,
      };
    case "custom":
      return null;
    default:
      return assertNever(reason);
  }
}

/** No config: fine for the default, but a NAMED profile promises both-agent wiring, so its absence
 *  is an interrupted `agent profile <name> add`. */
function codexUnconfiguredOutcome(configPath: string, profile: Profile): CheckOutcome {
  if (profile === null) {
    return {
      status: "ok",
      detail: `provider: none\nno Codex config at ${configPath} (not wired)`,
    };
  }
  return {
    status: "warn",
    detail: `provider: none\nno Codex config at ${configPath} (profile '${profile}' is not wired into Codex)`,
    fix: profileAddFix(profile),
  };
}

/** Direct: a stored token means the resolver (`agent auth --get`) needs no `gh`; wiring alone
 *  decides. A gh-cli provider is probed live; with no provider at all, nothing resolves and it
 *  warns. */
function codexDirectOutcome(
  f: CodexFacts,
  profile: Profile,
  fileLines: string[],
  directFix: string,
): CheckOutcome {
  const verdict = directAuthVerdict(
    {
      directUsesToken: f.directNeedsNoGh,
      provider: f.provider,
      directAuth: f.directAuth,
      credential: f.credential,
      bakedCredential: f.bakedCredential,
    },
    f.providerWired,
    directFix,
    profile,
  );
  const detail = [
    "provider: direct",
    ...fileLines,
    `model_provider ${f.modelProvider ?? "(unset)"} (direct) → ${f.baseUrl ?? "(missing)"}`,
    verdict.authLine,
  ].join("\n");
  if (verdict.status === "ok") return { status: "ok", detail };
  return { status: "warn", detail, fix: verdict.fix };
}

/** Config exists and the selection is not Direct: precisely which part of the proxy wiring is
 *  off, else the fully wired line. */
function codexProxyOutcome(
  f: CodexFacts,
  profile: Profile,
  fileLines: string[],
  proxyFix: string,
): CheckOutcome {
  const gap = (provider: string, message: string): CheckOutcome => ({
    status: "warn",
    detail: [provider, ...fileLines, message].join("\n"),
    fix: proxyFix,
  });
  if (!f.providerSelected) {
    return gap(
      `provider: ${f.providerMode}`,
      `model_provider is ${f.modelProvider ?? "unset"}, not "${codexProviderId(profile)}"`,
    );
  }
  if (!f.baseUrlMatches) {
    return gap(
      "provider: proxy",
      `copilot-env base_url ${f.baseUrl ?? "(missing)"} is not the running proxy`,
    );
  }
  // Selected + base_url ok, but the managed proxy auth.command (the proxy-token resolver) is
  // missing or foreign.
  if (!f.providerWired) return gap("provider: proxy", "copilot-env proxy is not fully wired");
  // Fully wired. The command shape resolves the key at runtime, so there is no baked value to
  // report; the static shape has one, and the daemon it addresses must be up on its own.
  const baked = bakedCredentialClause(f.bakedCredential, proxyFix);
  const authLine =
    f.credential === "static"
      ? `auth: local proxy key baked into the config (static-key; the daemon must be running: \`${agentStartCommand(
          profile,
        )}\`${baked.clause})`
      : "auth: local proxy key via the proxy-token resolver";
  const detail = [
    "provider: proxy",
    ...fileLines,
    `model_provider ${codexProviderId(profile)} → ${f.baseUrl}`,
    authLine,
  ].join("\n");
  if (baked.stale) return { status: "warn", detail, fix: proxyFix };
  return { status: "ok", detail };
}

export function checkCodex(f: CodexFacts, profile: Profile): CheckResult {
  const configPath = codexConfigPath(f.home);
  // A named profile's selector lives in its own file, named on every row beside config.toml.
  const fileLines = [`config.toml: ${configPath}`];
  if (profile !== null) {
    const profileConfigPath = codexProfileConfigPath(f.home, profile);
    fileLines.push(`${basename(profileConfigPath)}: ${profileConfigPath}`);
  }
  // A named profile's whole wiring (every agent, one mode) is rewritten by ONE command, so every
  // named repair points there instead of `agent profile sync --codex ...`.
  const directFix = profile === null ? "agent init --direct" : profileAddFix(profile);
  const proxyFix = profile === null ? "agent init --proxy" : profileAddFix(profile);
  const base = {
    ...meta("setup.codex"),
    profile,
    value: {
      home: f.home,
      configFile: configPath,
      configExists: f.configExists,
      modelProvider: f.modelProvider,
      providerMode: f.providerMode,
      otherReason: f.otherReason,
      baseUrl: f.baseUrl,
      providerWired: f.providerWired,
      envFilePresent: f.envFilePresent,
      envKeyInDotenv: f.envKeyInDotenv,
      envKeyInEnviron: f.envKeyInEnviron,
      tokenAvailable: f.tokenAvailable,
      directAuth: directAuthJson(f.directAuth),
      // The store-aware "Direct needs no gh" verdict, under the key this JSON report has always
      // used.
      directUsesToken: f.directNeedsNoGh,
    },
  };
  // A file that could not be parsed or read: the managed writers REFUSE such a file, so a re-wire
  // fix cannot land and the repair comes first (mirrors the Claude malformed/read-error arm;
  // codexOtherLine's null sends a foreign "custom" selection to the re-wire path below). Judged
  // before "no config": a named profile's broken file needs repairing whether config.toml exists.
  const broken =
    f.providerMode === "other" ? codexOtherLine(f.otherReason, configPath, profile) : null;
  if (broken !== null) {
    const rewire = profile === null ? "agent profile sync --codex" : profileAddFix(profile);
    return {
      ...base,
      status: "warn",
      detail: ["provider: other", ...fileLines, broken.line].join("\n"),
      fix: `${broken.repair}, then re-run \`${rewire}\``,
    };
  }
  if (!f.configExists) return { ...base, ...codexUnconfiguredOutcome(configPath, profile) };
  const mismatch = modeMismatch(profile, f);
  if (mismatch !== null) {
    return {
      ...base,
      status: "warn",
      detail: [`provider: ${f.providerMode}`, ...fileLines, mismatch.line].join("\n"),
      fix: mismatch.fix,
    };
  }
  if (f.providerMode === "direct") {
    return { ...base, ...codexDirectOutcome(f, profile, fileLines, directFix) };
  }
  return { ...base, ...codexProxyOutcome(f, profile, fileLines, proxyFix) };
}

/** Any key-vs-disk drift warns with the wiring pass that resolves it (the same verdict `agent
 *  profile check --codex` prints). */
export function checkCodexHost(f: CodexHostFacts): CheckResult {
  const configFile = codexConfigPath(f.hostHome);
  const detail = (summary: string) =>
    f.exists ? `${summary}\nconfig.toml: ${configFile}` : summary;
  const base = {
    ...meta("setup.codex-host"),
    profile: null,
    value: {
      supported: f.supported,
      hostHome: f.hostHome,
      configFile,
      exists: f.exists,
      wired: f.wired,
      probeError: f.probeError,
      active: f.active,
      enabled: f.enabled,
    },
  };
  const warn = (summary: string): CheckResult => ({
    ...base,
    status: "warn",
    detail: detail(summary),
    fix: "agent profile sync --codex",
  });
  if (!f.supported) return { ...base, status: "ok", detail: "not built (unsupported on Windows)" };
  const drift = codexHostDriftFrom(f.enabled, {
    hostHome: f.hostHome,
    present: f.exists,
    wired: f.wired,
    probeError: f.probeError,
    active: f.active,
  });
  if (drift !== null) return warn(codexHostDriftLine(drift));
  if (f.enabled) {
    return { ...base, status: "ok", detail: detail(`active per-host CODEX_HOME: ${f.hostHome}`) };
  }
  // Not built, not wanted: informational, an optional feature.
  return { ...base, status: "ok", detail: "not built (optional)" };
}

/** Keyed off the reason the classifier minted, never re-derived from paths here. */
function claudeOtherLine(f: ClaudeFacts & { providerMode: "other" }): string {
  switch (f.otherReason) {
    case "malformed":
      return "settings.json is present but not valid JSON";
    case "read-error":
      return "settings.json exists but could not be read";
    case "custom":
      return `custom apiKeyHelper/ANTHROPIC_BASE_URL set (${f.helperPath ?? f.baseUrl})`;
    default:
      return assertNever(f.otherReason);
  }
}

/** Direct: a stored token means the resolver (`agent auth --get`) needs no `gh`; only the base
 *  URL must be right. A gh-cli provider is probed live; with no provider at all, nothing resolves. */
function claudeDirectOutcome(f: ClaudeFacts, profile: Profile): CheckOutcome {
  const directFix = profile === null ? "agent init --direct" : profileAddFix(profile);
  const baseOk = f.baseUrl !== null && isDirectBaseUrl(f.baseUrl);
  const verdict = directAuthVerdict(f, baseOk, directFix, profile);
  const baseUrlNote = baseOk ? "" : " (not an https Copilot host)";
  const detail = [
    "provider: direct",
    `settings.json: ${f.settingsPath}`,
    `ANTHROPIC_BASE_URL → ${f.baseUrl ?? "(missing)"}${baseUrlNote}`,
    verdict.authLine,
  ].join("\n");
  if (verdict.status === "ok") return { status: "ok", detail };
  return { status: "warn", detail, fix: verdict.fix };
}

/** Proxy: wiring presence AND that ANTHROPIC_BASE_URL points at the resolved proxy port: a stale
 *  URL (after `config port` changed and the daemon rebound) would send Claude to the wrong port,
 *  so it must not read green. Reachability is the proxy check's job. Mirrors the Codex check. */
function claudeProxyOutcome(f: ClaudeFacts, profile: Profile): CheckOutcome {
  const baseUrlOk = f.baseUrl !== null && f.baseUrlMatches;
  // --proxy explicitly: the bare commands auto-detect a mode, which is not guaranteed to re-bake
  // the proxy wiring this fix is repairing.
  const proxyFix = profile === null ? "agent init --proxy" : profileAddFix(profile);
  const baked = bakedCredentialClause(f.bakedCredential, proxyFix);
  const baseUrlNote = baseUrlOk ? "" : " (does not match the resolved proxy port)";
  const credentialLine =
    f.credential === "static"
      ? `credential → static ANTHROPIC_AUTH_TOKEN (static-key; the daemon must be running: \`${agentStartCommand(
          profile,
        )}\`${baked.clause})`
      : `apiKeyHelper → ${f.helperPath ?? "(missing)"}`;
  const detail = [
    "provider: proxy",
    `settings.json: ${f.settingsPath}`,
    `ANTHROPIC_BASE_URL → ${f.baseUrl ?? "(missing)"}${baseUrlNote}`,
    credentialLine,
  ].join("\n");
  if (baseUrlOk && !baked.stale) return { status: "ok", detail };
  if (baked.stale) return { status: "warn", detail, fix: proxyFix };
  const whichPort = profile === null ? "current proxy port" : "profile's proxy port";
  return {
    status: "warn",
    detail,
    fix: `Re-run \`${proxyFix}\` to repoint ANTHROPIC_BASE_URL at the ${whichPort}.`,
  };
}

/** Foreign wiring in the DEFAULT settings.json is the user's own business; in a NAMED profile's
 *  file it is drift: the profile promises managed wiring, and `profile <name> add` refuses to
 *  overwrite an unmanaged file, so the fix names the removal first. */
function claudeOtherOutcome(
  f: ClaudeFacts & { providerMode: "other" },
  profile: Profile,
): CheckOutcome {
  const lines = (last: string) =>
    ["provider: other", `settings.json: ${f.settingsPath}`, last].join("\n");
  if (profile !== null) {
    return {
      status: "warn",
      detail: lines(`${claudeOtherLine(f)}; profile '${profile}' expects managed wiring`),
      fix: `remove ${f.settingsPath} (not managed by copilot-env), then ${profileAddFix(profile)}`,
    };
  }
  // Default-profile exception to "the user's own business": a settings file that could not be
  // read or parsed will trip Claude itself too.
  if (f.otherReason === "malformed" || f.otherReason === "read-error") {
    return {
      status: "warn",
      detail: lines(claudeOtherLine(f)),
      fix: `repair ${f.settingsPath}, then re-run \`agent profile sync --claude\``,
    };
  }
  return { status: "ok", detail: lines(`${claudeOtherLine(f)}; not managed`) };
}

/** none: fine for the default (`cl` writes proxy wiring on first launch); a NAMED profile
 *  promises both-agent wiring, so its absence is an interrupted `agent profile <name> add`. */
function claudeUnconfiguredOutcome(f: ClaudeFacts, profile: Profile): CheckOutcome {
  if (profile === null) {
    return {
      status: "ok",
      detail: [
        "provider: none",
        `settings.json: ${f.settingsPath}`,
        "not configured; run `agent profile sync --claude` (or `agent init --direct|--proxy`)",
      ].join("\n"),
    };
  }
  return {
    status: "warn",
    detail: [
      "provider: none",
      `settings.json: ${f.settingsPath}`,
      `profile '${profile}' is not wired into Claude`,
    ].join("\n"),
    fix: profileAddFix(profile),
  };
}

export function checkClaude(f: ClaudeFacts, profile: Profile): CheckResult {
  const base = {
    ...meta("setup.claude"),
    profile,
    value: {
      home: f.home,
      settingsFile: f.settingsPath,
      settingsExists: f.settingsExists,
      providerMode: f.providerMode,
      otherReason: f.otherReason,
      apiKeyHelper: f.helperPath,
      baseUrl: f.baseUrl,
      directAuth: directAuthJson(f.directAuth),
      directUsesToken: f.directUsesToken,
    },
  };
  const mismatch = modeMismatch(profile, f);
  if (mismatch !== null) {
    return {
      ...base,
      status: "warn",
      detail: [
        `provider: ${f.providerMode}`,
        `settings.json: ${f.settingsPath}`,
        mismatch.line,
      ].join("\n"),
      fix: mismatch.fix,
    };
  }
  if (f.providerMode === "direct") return { ...base, ...claudeDirectOutcome(f, profile) };
  if (f.providerMode === "proxy") return { ...base, ...claudeProxyOutcome(f, profile) };
  if (f.providerMode === "other") return { ...base, ...claudeOtherOutcome(f, profile) };
  return { ...base, ...claudeUnconfiguredOutcome(f, profile) };
}

/** A rendered fix (drift) is a warn, anything else informational. The drift rule lives in
 *  renderClaudeDesktopStatus, shared with `agent profile check --claude`. */
export function checkClaudeDesktop(f: ClaudeDesktopStatus): CheckResult {
  const { lines, fix } = renderClaudeDesktopStatus(f);
  const base = {
    ...meta("setup.claude-desktop"),
    profile: null,
    value: {
      kind: f.kind,
      enabled: f.enabled,
      installed: f.installed,
      ...(f.kind === "unreadable" ? { metaPath: f.metaPath } : {}),
      ...(f.kind === "unjudged" ? { reason: f.reason } : {}),
      ...(f.kind === "inspected"
        ? {
            libraryDir: f.libraryDir,
            owned: f.owned,
            unlisted: f.unlisted,
            entries: f.entries.map((e) => ({ profile: e.profile, mode: e.mode, ...e.verdict })),
            orphans: f.orphans,
            applied: f.applied,
            app: f.app,
          }
        : {}),
    },
  };
  const detail = lines.join("\n");
  return fix === null
    ? { ...base, status: "ok", detail }
    : { ...base, status: "warn", detail, fix };
}

/** Keyed off the reason the classifier minted, never re-derived from the file here. */
function antigravityOtherLine(f: AntigravityFacts & { providerMode: "other" }): string {
  switch (f.otherReason) {
    case "custom":
      return `modelProvider is ${f.provider ?? "not a string"}, not gateway`;
    case "malformed":
      return "settings.json is present but not valid JSON";
    case "read-error":
      return "settings.json exists but could not be read";
    default:
      return assertNever(f.otherReason);
  }
}

/** Wired: the env half must exist (a minted key) and carry a model list, else the re-render. */
function antigravityWiredOutcome(
  f: AntigravityFacts,
  lines: string[],
  rewire: string,
): CheckOutcome {
  const detail = [
    ...lines,
    `AGY_LLM_GATEWAY_URL -> ${f.gatewayUrl ?? "(no proxy key minted yet)"}`,
    `models: ${f.models.length === 0 ? "(none stored yet)" : f.models.join(", ")}`,
  ].join("\n");
  if (f.gatewayUrl !== null && f.models.length > 0) return { status: "ok", detail };
  return { status: "warn", detail, fix: rewire };
}

/** Antigravity's wiring row: the shared file's one key, and the env the profile renders. A missing
 *  key or a URL off the resolved port is a re-render away; a foreign provider is the user's. */
export function checkAntigravity(f: AntigravityFacts, profile: Profile): CheckResult {
  const base = {
    ...meta("setup.antigravity"),
    profile,
    value: {
      settingsFile: f.settingsPath,
      settingsExists: f.settingsExists,
      providerMode: f.providerMode,
      otherReason: f.otherReason,
      gatewayUrl: f.gatewayUrl,
      models: f.models,
    },
  };
  const rewire = profile === null ? antigravitySyncCommand(null) : profileAddFix(profile);
  const lines = [`provider: ${f.providerMode}`, `settings.json: ${f.settingsPath}`];
  if (f.providerMode === "other") {
    const detail = [...lines, antigravityOtherLine(f)].join("\n");
    return { ...base, status: "warn", detail, fix: rewire };
  }
  if (f.providerMode === "none") {
    return {
      ...base,
      status: "warn",
      detail: [...lines, "agy is not wired to the proxy"].join("\n"),
      fix: profile === null ? "agent init" : profileAddFix(profile),
    };
  }
  return { ...base, ...antigravityWiredOutcome(f, lines, rewire) };
}

/** Shared by the three agents: only the ids/labels/group/scopes/fix differ. */
export function checkAgentLive(
  agent: ManagedAgentId,
  f: LiveProbeFacts,
  profile: Profile,
): CheckResult {
  const base = {
    ...meta(`${agent}.live`),
    profile,
    value: { kind: f.kind },
  };
  switch (f.kind) {
    case "skipped":
      return { ...base, status: "ok", detail: `skipped (${agent} CLI not installed)` };
    case "ok":
      return { ...base, status: "ok", detail: `read-only prompt responded via ${f.cli}` };
    case "failed":
      return {
        ...base,
        status: "warn",
        detail: `read-only prompt failed (${f.cli})\n${f.detail}`,
        fix: profile === null ? `agent profile sync --${agent}` : profileAddFix(profile),
      };
    default:
      return assertNever(f);
  }
}
