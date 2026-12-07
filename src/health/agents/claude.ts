// Claude Code's health: the wiring facts gathered from its settings file (a named profile's own
// settings-<name>.json), the Claude Desktop library, and the rows those facts earn. Registered in
// registry.ts; the Direct-auth vocabulary it shares with the other agents is shared.ts's.

import { isDirectBaseUrl } from "../../copilot/integration_identity.ts";
import { inspectClaudeDesktop } from "../../harness/claude/desktop/reconcile.ts";
import {
  type ClaudeDesktopStatus,
  renderClaudeDesktopStatus,
} from "../../harness/claude/desktop/status.ts";
import {
  bakedClaudeIntegrationId,
  bakedClaudeToken,
  type ClaudeWiringStatus,
  inspectClaudeWiring,
} from "../../harness/claude/inspect.ts";
import { settingsPathFor } from "../../harness/claude/paths.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import * as fs from "../../lib/fs/facade.ts";
import type { AuthProvider, ProfileMode } from "../../store/env_state.ts";
import { agentStartCommand, type Profile } from "../../store/profile.ts";
import type { BakedCredentialFreshness, BakedIdentity, DirectAuthFacts } from "../facts.ts";
import { authShapeOf, type HealthFacts } from "../facts.ts";
import type { ProbeRun } from "../probe.ts";
import { type CheckOutcome, type CheckResult, meta, profileAddFix } from "../types.ts";
import type { AgentHealth } from "./registry.ts";
import {
  bakedCredentialClause,
  bakedIdentityLine,
  checkAgentLive,
  directAuthJson,
  directAuthVerdict,
  modeMismatch,
} from "./shared.ts";

/** Claude's wiring plus the same store facts as CodexFacts (`provider`, `expectedMode`, and
 *  `bakedCredential` read alike). `directUsesToken` holds because a GitHub token is provisioned in
 *  the store for the resolver (`agent auth --get`) or because the wiring is static. */
export type ClaudeFacts = ClaudeWiringStatus & {
  /** The Claude config dir inspected, from the ProbeDeps seam (deps.agents.claude.home()). */
  home: string;

  /** settingsPathFor(home, profile): settings.json, or a named profile's settings-<name>.json. */
  settingsPath: string;

  /** directAuthFor's gh verdict for this wiring; a token or static shape gets the unprobed row. */
  directAuth: DirectAuthFacts;

  /** The slot's provider, framing a non-gh-cli credential miss; omitted for a static wiring. */
  provider?: AuthProvider | null;

  /** Narrowed named runs only: the profile's recorded mode (see CodexFacts). */
  expectedMode?: ProfileMode | null;

  /** Direct only, else false: no `gh` login needed (a provisioned store token or static wiring). */
  directUsesToken: boolean;

  /** Present only for a static wiring. */
  bakedCredential?: BakedCredentialFreshness;

  /** The file's baked integration id against the slot's (judgeBakedIdentity); unjudged off Direct. */
  identity: BakedIdentity;
};

async function gatherClaude(run: ProbeRun, facts: HealthFacts): Promise<void> {
  const profile = run.profile;
  const home = run.deps.agents.claude.home();
  // A named profile answers from its own settings-<name>.json, read three-way
  // (readTextResult) so an unreadable file classifies other/read-error, not "none".
  const settingsPath = settingsPathFor(home, profile);
  const settingsRead = fs.readTextResult(settingsPath);
  // "direct" here means the credential shape truly is ours, addressed at THIS profile (never
  // a stale/foreign/mis-addressed helper); directAuthFor then decides the gh probe.
  const wiring = inspectClaudeWiring(settingsRead, run.wiringPort(), profile);
  const { directAuth, noGhNeeded } = await run.directAuthFor(authShapeOf(wiring));
  facts.claude = {
    home,
    settingsPath,
    directAuth,
    directUsesToken: wiring.providerMode === "direct" && noGhNeeded,
    ...wiring,
    ...run.storeFacts(wiring.credential),
    ...run.bakedCredentialFacts(wiring, () => bakedClaudeToken(settingsRead)),
    ...run.bakedIdentityFacts("claude", wiring, () => bakedClaudeIntegrationId(settingsRead)),
  };
  // The Desktop library spans the default AND every profile, so it is judged once, on the
  // whole-environment run only.
  if (profile === null) facts.claudeDesktop = inspectClaudeDesktop();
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
  const identity = bakedIdentityLine(f.identity, "claude", profile);
  const baseUrlNote = baseOk ? "" : " (not an https Copilot host)";
  const detail = [
    "provider: direct",
    `settings.json: ${f.settingsPath}`,
    `ANTHROPIC_BASE_URL → ${f.baseUrl ?? "(missing)"}${baseUrlNote}`,
    ...(identity === null ? [] : [identity.line]),
    verdict.authLine,
  ].join("\n");
  // A stale rendering outranks a clean credential: the file sends what the slot no longer says.
  if (identity?.fix) return { status: "warn", detail, fix: identity.fix };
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

/** The Claude rows in report order: the wiring, the Desktop library, then its live probe. */
function claudeChecks(facts: HealthFacts, profile: Profile): CheckResult[] {
  const out: CheckResult[] = [];
  if (facts.claude) out.push(checkClaude(facts.claude, profile));
  if (facts.claudeDesktop) out.push(checkClaudeDesktop(facts.claudeDesktop));
  if (facts.live?.claude) out.push(checkAgentLive("claude", facts.live.claude, profile));
  return out;
}

export const claudeHealth: AgentHealth = {
  gather: (run, _scope, facts) => gatherClaude(run, facts),
  checks: claudeChecks,
};
