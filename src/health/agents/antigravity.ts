// Antigravity's health: the wiring facts gathered from agy's shared settings file (judged against
// the managed-keys table, empty today) and the profile's rendered env, and the rows those facts
// earn. Registered in registry.ts; the Direct-auth vocabulary it shares with the other agents is
// shared.ts's.

import { readAntigravitySettings } from "../../harness/antigravity/config.ts";
import {
  DIRECT_URL_SUFFIX,
  directGatewayOrigin,
  EMPTY_PICKER_EVIDENCE,
  GATEWAY_URL_ENV,
  pickerReadiness,
  readGatewayEnv,
} from "../../harness/antigravity/env.ts";
import {
  type AntigravityWiringStatus,
  bakedAntigravityIntegrationId,
  bakedAntigravityToken,
  inspectAntigravityWiring,
} from "../../harness/antigravity/inspect.ts";
import { antigravityEnvPath, antigravitySettingsPath } from "../../harness/antigravity/paths.ts";
import type { PickerReadiness } from "../../harness/wiring/rendering.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import * as fs from "../../lib/fs/facade.ts";
import type { AuthProvider, ProfileMode } from "../../store/env_state.ts";
import { agentProfileVerbCommand, agentStartCommand, type Profile } from "../../store/profile.ts";
import type { BakedCredentialFreshness, DirectAuthFacts, OwnIdentityFacts } from "../facts.ts";
import { authShapeOf, type HealthFacts, type LiveProbeFacts } from "../facts.ts";
import type { ProbeRun } from "../probe.ts";
import { type CheckOutcome, type CheckResult, meta, profileAddFix } from "../types.ts";
import type { AgentHealth } from "./registry.ts";
import {
  bakedCredentialClause,
  checkAgentLive,
  directAuthJsonFor,
  directAuthVerdict,
  directRefusalOutcome,
  modeMismatch,
  ownIdentityLine,
} from "./shared.ts";

/** The wiring plus the store facts the check frames a credential miss with; the credential is
 *  always the value in the rendering, so `provider` is omitted as for every static wiring and
 *  `bakedCredential` compares that value with what a rewire would bake now. */
export type AntigravityFacts = AntigravityWiringStatus &
  OwnIdentityFacts & {
    /** The shared settings file, under the home the ProbeDeps seam answers. */
    settingsPath: string;

    /** The profile's rendered env file in copilot-env's home. */
    envPath: string;

    /** directAuthFor's verdict; a static shape gets the unprobed row. */
    directAuth: DirectAuthFacts;

    /** Direct, and the value sits in the rendering, so no gh is needed. */
    directUsesToken: boolean;

    /** The slot's provider, framing a credential miss; omitted for the static shape it always is. */
    provider?: AuthProvider | null;

    /** Named runs only: the store slot's recorded mode, which the rendering's mode must match. */
    expectedMode?: ProfileMode | null;

    /** Whether the baked value still equals what a rewire would bake now. */
    bakedCredential?: BakedCredentialFreshness;
  };

async function gatherAntigravity(run: ProbeRun, facts: HealthFacts): Promise<void> {
  const profile = run.profile;
  const settingsPath = antigravitySettingsPath(run.deps.agents.antigravity.home());
  const envPath = antigravityEnvPath(profile);
  // Both files three-way (readTextResult), so an unreadable one classifies other, never none; the
  // settings file only when a pass has business there (readAntigravitySettings).
  const wiring = inspectAntigravityWiring(
    readAntigravitySettings(settingsPath),
    fs.readTextResult(envPath),
    run.wiringPort(),
  );
  const { directAuth, noGhNeeded } = await run.directAuthFor(authShapeOf(wiring));
  facts.antigravity = {
    settingsPath,
    envPath,
    directAuth,
    directUsesToken: wiring.providerMode === "direct" && noGhNeeded,
    ...wiring,
    ...run.storeFacts(wiring.credential),
    ...run.bakedCredentialFacts(wiring, () => bakedAntigravityToken(wiring)),
    // The rendering's id against what a re-render resolves under agy's own User-Agent, probed
    // with the rendering's own token (a landing nothing accepted still renders, so Direct alone).
    ...(await run.ownIdentityFacts(
      "antigravity",
      wiring.providerMode === "direct",
      bakedAntigravityToken(wiring),
      bakedAntigravityIntegrationId(wiring),
    )),
  };
}

/** Keyed off the reason the classifier minted, never re-derived from the files here. */
function antigravityOtherLine(f: AntigravityFacts & { providerMode: "other" }): string {
  switch (f.otherReason) {
    case "custom": {
      const { settings } = f;
      const key =
        settings.kind === "other" && settings.otherReason === "custom" ? settings.key : "";
      return `settings.json holds another value for ${key}; not ours`;
    }
    case "malformed":
      return "settings.json is present but not valid JSON";
    case "read-error":
      return "settings.json exists but could not be read";
    case "env-malformed":
      return "the env file is present but not a rendering of ours";
    case "env-read-error":
      return "the env file exists but could not be read";
    default:
      return assertNever(f.otherReason);
  }
}

/** The repair a reason names: the broken file for a file the writers refuse, else the re-render. */
function antigravityRepair(
  f: AntigravityFacts & { providerMode: "other" },
  rewire: string,
): string {
  switch (f.otherReason) {
    case "malformed":
    case "read-error":
      return `repair ${f.settingsPath}, then re-run \`${rewire}\``;
    case "env-malformed":
    case "env-read-error":
      return `remove ${f.envPath}, then re-run \`${rewire}\``;
    case "custom":
      return rewire;
    default:
      return assertNever(f.otherReason);
  }
}

/** The settings file is named only while the table manages a key in it: with none, the user's
 *  file is no business of the row. */
function settingsLine(f: AntigravityFacts): string[] {
  return f.settings.kind === "unmanaged" ? [] : [`settings.json: ${f.settingsPath}`];
}

/** Direct: the URL's host must be a Copilot base in the `#` form, the baked token fresh. */
function antigravityDirectOutcome(
  f: AntigravityFacts & { wired: true },
  picker: PickerReadiness,
  profile: Profile,
): CheckOutcome {
  const directFix = profile === null ? "agent init --direct" : profileAddFix(profile);
  const baseOk = directGatewayOrigin(f.baseUrl) !== null;
  const verdict = directAuthVerdict(f, baseOk, directFix, profile);
  // The shared verdict's line credits the `static-key` preference; agy's value is always baked.
  const baked = bakedCredentialClause(f.bakedCredential, directFix);
  const identity = ownIdentityLine(f.identity, "antigravity", profile);
  const detail = [
    "provider: direct",
    ...settingsLine(f),
    `env: ${f.envPath}`,
    `${GATEWAY_URL_ENV} -> ${f.baseUrl}${baseOk ? "" : ` (not <https Copilot host>${DIRECT_URL_SUFFIX})`}`,
    ...(identity === null ? [] : [identity.line]),
    modelsLine(picker),
    `auth: GitHub token in the rendering (agy has no command slot${baked.clause})`,
  ].join("\n");
  if (f.refusal !== null) {
    return directRefusalOutcome(detail, f.refusal, {
      profile,
      sync: agentProfileVerbCommand(profile, "sync"),
      bakedCredential: f.bakedCredential,
    });
  }
  if (picker.kind === "empty") return emptyPicker(detail, picker);
  // A stale rendering outranks a clean credential: the file sends what the slot no longer says.
  if (identity?.fix) return { status: "warn", detail, fix: identity.fix };
  if (verdict.status === "ok") return { status: "ok", detail };
  return { status: "warn", detail, fix: verdict.fix };
}

/** An empty picker is a wiring that cannot serve a prompt: red, with the fetch that fills it. */
function emptyPicker(detail: string, picker: PickerReadiness & { kind: "empty" }): CheckOutcome {
  return { status: "fail", detail, fix: picker.repair };
}

/** Proxy: the URL must name the resolved daemon port, and the baked daemon key must be current. */
function antigravityProxyOutcome(
  f: AntigravityFacts & { wired: true },
  picker: PickerReadiness,
  profile: Profile,
): CheckOutcome {
  const proxyFix = profile === null ? "agent init --proxy" : profileAddFix(profile);
  const baked = bakedCredentialClause(f.bakedCredential, proxyFix);
  const portNote = f.baseUrlMatches ? "" : " (does not match the resolved proxy port)";
  const detail = [
    "provider: proxy",
    ...settingsLine(f),
    `env: ${f.envPath}`,
    `${GATEWAY_URL_ENV} -> ${f.baseUrl}${portNote}`,
    modelsLine(picker),
    `credential -> the daemon's key in the env (the daemon must be running: \`${agentStartCommand(
      profile,
    )}\`${baked.clause})`,
  ].join("\n");
  if (picker.kind === "empty") return emptyPicker(detail, picker);
  if (f.baseUrlMatches && !baked.stale) return { status: "ok", detail };
  if (baked.stale) return { status: "warn", detail, fix: proxyFix };
  const whichPort = profile === null ? "current proxy port" : "profile's proxy port";
  return {
    status: "warn",
    detail,
    fix: `Re-run \`${proxyFix}\` to repoint ${GATEWAY_URL_ENV} at the ${whichPort}.`,
  };
}

/** The picker as the row prints it; an empty one carries what it means for agy. */
function modelsLine(picker: PickerReadiness): string {
  const models =
    picker.kind === "ready"
      ? picker.models.join(", ")
      : `(none rendered: ${EMPTY_PICKER_EVIDENCE})`;
  return `models: ${models}`;
}

/** A managed key the user set otherwise is their own business for the default, drift for a named
 *  profile; a file the readers refuse warns either way, with the repair. */
function antigravityOtherOutcome(
  f: AntigravityFacts & { providerMode: "other" },
  profile: Profile,
): CheckOutcome {
  const rewire = profile === null ? agentProfileVerbCommand(null, "sync") : profileAddFix(profile);
  const detail = [
    "provider: other",
    ...settingsLine(f),
    `env: ${f.envPath}`,
    antigravityOtherLine(f),
  ].join("\n");
  if (profile === null && f.otherReason === "custom") {
    return { status: "ok", detail: `${detail}; not managed` };
  }
  return { status: "warn", detail, fix: antigravityRepair(f, rewire) };
}

/** none: fine for the default (`ag` refuses with the re-render until one lands); a NAMED profile
 *  promises every agent's wiring, so its absence is an interrupted `agent profile <name> add`. */
function antigravityUnconfiguredOutcome(f: AntigravityFacts, profile: Profile): CheckOutcome {
  const gap =
    f.settings.kind === "none"
      ? `settings.json lacks ${f.settings.missing.join(", ")}`
      : "no rendering stored for this profile";
  const detail = ["provider: none", ...settingsLine(f), `env: ${f.envPath}`, gap].join("\n");
  if (profile === null) {
    return {
      status: "ok",
      detail: `${detail}; run \`${agentProfileVerbCommand(null, "sync")}\` (or \`agent init --direct|--proxy\`)`,
    };
  }
  return { status: "warn", detail, fix: profileAddFix(profile) };
}

export function checkAntigravity(f: AntigravityFacts, profile: Profile): CheckResult {
  const base = {
    ...meta("setup.antigravity"),
    profile,
    value: {
      settingsFile: f.settingsPath,
      settings: f.settings.kind,
      envFile: f.envPath,
      providerMode: f.providerMode,
      otherReason: f.otherReason,
      baseUrl: f.baseUrl,
      models: f.models,
      directAuth: directAuthJsonFor("antigravity", f.directAuth),
      directUsesToken: f.directUsesToken,
    },
  };
  const picker = f.wired ? pickerReadiness(f.env, profile) : null;
  const mismatch = modeMismatch(profile, f);
  if (mismatch !== null) {
    // The re-add the drift names renders the picker afresh too, so one fix serves both; the empty
    // picker keeps the row red, since a drifted wiring that cannot serve a prompt is not a warning.
    return {
      ...base,
      status: picker?.kind === "empty" ? "fail" : "warn",
      detail: [
        `provider: ${f.providerMode}`,
        ...settingsLine(f),
        `env: ${f.envPath}`,
        mismatch.line,
        ...(picker === null ? [] : [modelsLine(picker)]),
      ].join("\n"),
      fix: mismatch.fix,
    };
  }
  if (f.wired && picker !== null) {
    const outcome =
      f.providerMode === "direct"
        ? antigravityDirectOutcome(f, picker, profile)
        : antigravityProxyOutcome(f, picker, profile);
    return { ...base, ...outcome };
  }
  if (f.providerMode === "other") return { ...base, ...antigravityOtherOutcome(f, profile) };
  return { ...base, ...antigravityUnconfiguredOutcome(f, profile) };
}

/** agy's own words for an HTTP failure (`request failed (code 404): ...`). */
const AGY_404_RE = /request failed \(code 404\)/;

/** A 404 through a Direct rendering is the `#` form's one failure: an agy that parses its URL POSTs
 *  /v1/chat/completions, which the Copilot host does not serve. Named, so the live row says so. */
export function nameDirectQuirkFailure(
  facts: LiveProbeFacts,
  gatewayUrl: string | null,
): LiveProbeFacts {
  if (facts.kind !== "failed" || gatewayUrl === null) return facts;
  if (directGatewayOrigin(gatewayUrl) === null || !AGY_404_RE.test(facts.detail)) return facts;
  return {
    ...facts,
    detail:
      `the Copilot host answered 404 through ${GATEWAY_URL_ENV}=${gatewayUrl}: this agy appears to parse the URL and POST ` +
      `${directGatewayOrigin(gatewayUrl)}/v1/chat/completions, which the host does not serve (the \`#\` form relied on ` +
      `agy string-appending its path into the fragment)\n${facts.detail}`,
  };
}

/** The Antigravity rows in report order: the wiring, then its live probe. */
function antigravityChecks(facts: HealthFacts, profile: Profile): CheckResult[] {
  const out: CheckResult[] = [];
  if (facts.antigravity) out.push(checkAntigravity(facts.antigravity, profile));
  if (facts.live?.antigravity) {
    out.push(checkAgentLive("antigravity", facts.live.antigravity, profile));
  }
  return out;
}

export const antigravityHealth: AgentHealth = {
  gather: (run, _scope, facts) => gatherAntigravity(run, facts),
  checks: antigravityChecks,
  // The rendering the live prompt ran through, re-read here: the URL decides whether a 404 is the quirk's.
  judgeLive: (facts, profile) => {
    const read = readGatewayEnv(profile);
    return nameDirectQuirkFailure(facts, read.kind === "env" ? read.env[GATEWAY_URL_ENV] : null);
  },
};
