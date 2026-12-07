// Codex's health: the wiring facts gathered from its config.toml (and a named profile's own
// selection), the per-host CODEX_HOME farm, and the rows those facts earn. Registered in
// registry.ts; the Direct-auth vocabulary it shares with the other agents is shared.ts's.
import { basename, dirname, join } from "node:path";
import {
  codexHostDriftFrom,
  codexHostDriftLine,
  codexHostFarm,
} from "../../harness/codex/host_farm.ts";
import {
  bakedCodexIntegrationId,
  bakedCodexToken,
  CODEX_ENV_KEY,
  type CodexOtherReason,
  type CodexWiringStatus,
  inspectCodexWiring,
} from "../../harness/codex/inspect.ts";
import {
  codexConfigPath,
  codexProfileConfigPath,
  codexProviderId,
} from "../../harness/codex/paths.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import * as fs from "../../lib/fs/facade.ts";
import { readTextOrNull } from "../../lib/fs/facade.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import type { AuthProvider, ProfileMode } from "../../store/env_state.ts";
import { agentStartCommand, type Profile } from "../../store/profile.ts";
import type { BakedCredentialFreshness, BakedIdentity, DirectAuthFacts } from "../facts.ts";
import { authShapeOf, type CodexHostFacts, type HealthFacts } from "../facts.ts";
import type { ProbeRun } from "../probe.ts";
import {
  type CheckOutcome,
  type CheckResult,
  type HealthScope,
  meta,
  profileAddFix,
  SETUP_SCOPES,
} from "../types.ts";
import type { AgentHealth } from "./registry.ts";
import {
  bakedCredentialClause,
  bakedIdentityLine,
  checkAgentLive,
  directAuthJson,
  directAuthVerdict,
  modeMismatch,
} from "./shared.ts";

/** Codex's wiring plus the store facts the check frames a credential miss with.
 *    provider         -> omitted for a static wiring: the store is then consulted for
 *                        `bakedCredential` alone, and only best-effort
 *    expectedMode     -> the store slot's recorded mode, the source of truth the wiring derives
 *                        from; a wiring whose managed mode disagrees is an interrupted rewire,
 *                        never green
 *    directNeedsNoGh  -> the wiring execs `agent auth --get` AND the store classifies the
 *                        credential as a stored token, or the wiring is static (the value sits in
 *                        the config, whatever the slot's provider); distinct from the wiring's own
 *                        `directUsesToken`, a pure CONFIG fact */
export type CodexFacts = CodexWiringStatus & {
  /** The CODEX_HOME inspected, from the ProbeDeps seam (deps.agents.codex.home()). */
  home: string;

  /** directAuthFor's gh verdict for this wiring; a token or static shape gets the unprobed row. */
  directAuth: DirectAuthFacts;

  /** The slot's provider, framing a non-gh-cli credential miss; omitted for a static wiring. */
  provider?: AuthProvider | null;

  /** Named runs only: the store slot's recorded mode, which the managed mode must match. */
  expectedMode?: ProfileMode | null;

  /** Direct only: no `gh` login needed, per directAuthFor: a stored token, or a static wiring. */
  directNeedsNoGh: boolean;

  /** Present only for a static wiring. */
  bakedCredential?: BakedCredentialFreshness;

  /** The file's baked integration id against the slot's (judgeBakedIdentity); unjudged off Direct. */
  identity: BakedIdentity;
};

async function gatherCodex(run: ProbeRun, facts: HealthFacts): Promise<void> {
  const profile = run.profile;
  const home = run.deps.agents.codex.home();
  // config.toml is read three-way (readTextResult) so an unreadable file classifies
  // other/read-error instead of collapsing into the absent/none verdict a null would
  // produce; the .env read stays don't-care (absence and unreadability are alike).
  const configRead = fs.readTextResult(codexConfigPath(home));
  const envText = readTextOrNull(join(home, ".env"));
  // A named profile inspects ITS selection (`<name>.config.toml` over the suffixed provider
  // table in config.toml) against ITS resolved port; the profile file is read three-way for
  // the same reason config.toml is.
  const selection =
    profile === null
      ? { profile }
      : { profile, profileToml: fs.readTextResult(codexProfileConfigPath(home, profile)) };
  const wiring = inspectCodexWiring(
    configRead,
    envText,
    run.wiringPort(),
    Boolean(process.env[CODEX_ENV_KEY]),
    selection,
  );
  const { directAuth, noGhNeeded } = await run.directAuthFor(authShapeOf(wiring));
  facts.codex = {
    home,
    directAuth,
    // The wiring's `directUsesToken` stays a pure CONFIG fact; the store-aware "Direct
    // needs no gh" verdict travels on its own field (`directNeedsNoGh`, what checkCodex
    // consumes).
    directNeedsNoGh: wiring.providerMode === "direct" && noGhNeeded,
    ...wiring,
    ...run.storeFacts(wiring.credential),
    ...run.bakedCredentialFacts(wiring, () => bakedCodexToken(configRead, profile)),
    ...run.bakedIdentityFacts("codex", wiring, () => bakedCodexIntegrationId(configRead, profile)),
  };
}

/** The per-host CODEX_HOME farm, judged once on the whole-environment setup run. */
function gatherCodexHost(facts: HealthFacts): void {
  const farm = codexHostFarm();
  facts.codexHost = {
    supported: process.platform !== "win32",
    hostHome: farm.hostHome,
    exists: farm.present,
    wired: farm.wired,
    probeError: farm.probeError,
    active: farm.active,
    enabled: new CopilotEnvConfig().codexHostEnabled(),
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
  const identity = bakedIdentityLine(f.identity, "codex", profile);
  const detail = [
    "provider: direct",
    ...fileLines,
    `model_provider ${f.modelProvider ?? "(unset)"} (direct) → ${f.baseUrl ?? "(missing)"}`,
    ...(identity === null ? [] : [identity.line]),
    verdict.authLine,
  ].join("\n");
  // A stale rendering outranks a clean credential: the file sends what the slot no longer says.
  if (identity?.fix) return { status: "warn", detail, fix: identity.fix };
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
  // A named profile's whole wiring (both agents, one mode) is rewritten by ONE command, so every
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

/** The Codex rows in report order: the wiring, its live probe, then the host farm. */
function codexChecks(facts: HealthFacts, profile: Profile): CheckResult[] {
  const out: CheckResult[] = [];
  if (facts.codex) out.push(checkCodex(facts.codex, profile));
  if (facts.live?.codex) out.push(checkAgentLive("codex", facts.live.codex, profile));
  if (facts.codexHost) out.push(checkCodexHost(facts.codexHost));
  return out;
}

export const codexHealth: AgentHealth = {
  async gather(run: ProbeRun, scope: HealthScope, facts: HealthFacts): Promise<void> {
    await gatherCodex(run, facts);
    // Account-wide, so never on a narrowed run; the setup scopes alone, as every setup row.
    if (run.profile === null && SETUP_SCOPES.includes(scope)) gatherCodexHost(facts);
  },
  checks: codexChecks,
};
