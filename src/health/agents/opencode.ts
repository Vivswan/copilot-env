// OpenCode's health: the wiring facts gathered from OpenCode's opencode.json (the managed provider
// entry and the `model` selection) and the profile's key file, and the rows those facts earn.
// Registered in registry.ts; the Direct-auth vocabulary it shares with the other agents is
// shared.ts's.

import {
  inspectOpencodeProfile,
  MODEL_KEY,
  type OpencodeWiringStatus,
  opencodeOtherDetail,
  opencodeRouteExpectation,
  PROVIDER_ID,
  selectionText,
} from "../../harness/opencode/inspect.ts";
import { EMPTY_PICKER_EVIDENCE, opencodePickerReadiness } from "../../harness/opencode/models.ts";
import {
  opencodeDbPath,
  opencodeOverlayPath,
  opencodeProfileHome,
} from "../../harness/opencode/paths.ts";
import { credentialRefusalRemedy } from "../../harness/wiring/direct.ts";
import type { PickerReadiness } from "../../harness/wiring/rendering.ts";
import * as fs from "../../lib/fs/facade.ts";
import { displayUrl } from "../../lib/net/display_url.ts";
import { type AuthProvider, CopilotEnvState, type ProfileMode } from "../../store/env_state.ts";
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
  ownIdentityLine,
} from "./shared.ts";

/** The wiring plus the store facts the check frames a credential miss with; the credential is
 *  always the value in the key file, so `provider` is omitted as for every static wiring and
 *  `bakedCredential` compares that value with what a rewire would bake now. */
export type OpencodeFacts = OpencodeWiringStatus &
  OwnIdentityFacts & {
    /** The config dir inspected: the ProbeDeps seam's for the default, a named profile's own home. */
    home: string;

    /** OpenCode's opencode.json under that dir. */
    configPath: string;

    /** The profile's key file in copilot-env's home. */
    keyPath: string;

    /** The database OpenCode writes the profile's sessions to. */
    dbPath: string;

    /** The user's opencode.jsonc beside the config, when one sits there: OpenCode merges it last; copilot-env does not read it. */
    overlayPath: string | null;

    /** directAuthFor's verdict; a static shape gets the unprobed row. */
    directAuth: DirectAuthFacts;

    /** Direct, and the value sits in the key file, so no gh is needed. */
    directUsesToken: boolean;

    /** The slot's provider, framing a credential miss; omitted for the static shape it always is. */
    provider?: AuthProvider | null;

    /** Named runs only: the store slot's recorded mode, which the wiring's mode must match. */
    expectedMode?: ProfileMode | null;

    /** Whether the baked value still equals what a rewire would bake now. */
    bakedCredential?: BakedCredentialFreshness;
  };

/** The identity a re-render would resolve under OpenCode's own User-Agent (ProbeRun.ownIdentityFacts)
 *  against the id the entry bakes: judged on Direct, and on a `none` wiring under a Direct record
 *  (a landing that rendered no entry because nothing was accepted). */
function opencodeIdentityFacts(
  run: ProbeRun,
  status: OpencodeWiringStatus,
  recordedMode: ProfileMode | null,
): Promise<OwnIdentityFacts> {
  const direct =
    status.providerMode === "direct" ||
    (status.providerMode === "none" && recordedMode === "direct");
  return run.ownIdentityFacts("opencode", direct, status.token, status.integrationId);
}

async function gatherOpencode(run: ProbeRun, facts: HealthFacts): Promise<void> {
  const profile = run.profile;
  // A named profile's home is its own, under copilot-env's root; the seam answers the default's.
  const home = profile === null ? run.deps.agents.opencode.home() : opencodeProfileHome(profile);
  const expected = opencodeRouteExpectation(profile, run.wiringPort());
  // Both files three-way (inspectOpencodeProfile), so an unreadable one classifies other, never none.
  const { configPath, keyPath, status } = inspectOpencodeProfile(home, profile, expected);
  const { directAuth, noGhNeeded } = await run.directAuthFor(authShapeOf(status));
  // The default's slot records a mode too (the one every harness shares); the launch holds the
  // wiring to it, so the row does as well.
  const expectedMode = new CopilotEnvState().readProfileSlot(profile).mode;
  const overlayPath = opencodeOverlayPath(home);
  facts.opencode = {
    home,
    configPath,
    keyPath,
    dbPath: opencodeDbPath(profile),
    overlayPath: fs.exists(overlayPath) ? overlayPath : null,
    directAuth,
    directUsesToken: status.providerMode === "direct" && noGhNeeded,
    ...status,
    ...run.storeFacts(status.credential),
    expectedMode,
    ...run.bakedCredentialFacts(status, () => status.token),
    ...(await opencodeIdentityFacts(run, status, expectedMode)),
  };
}

/** The wiring's mode against the slot's recorded one, for the default and a named profile alike
 *  (the shared modeMismatch judges named profiles only): the re-render from the record repairs it. */
function opencodeModeMismatch(
  profile: Profile,
  f: OpencodeFacts,
): { line: string; fix: string } | null {
  if (f.expectedMode == null || !f.wired || f.providerMode === f.expectedMode) return null;
  return {
    line: `wired ${f.providerMode}, but the profile's recorded mode is ${f.expectedMode} (out of step with the store slot)`,
    fix: profile === null ? agentProfileVerbCommand(null, "sync") : profileAddFix(profile),
  };
}

function fileLines(f: OpencodeFacts): string[] {
  return [`opencode.json: ${f.configPath}`, `key: ${f.keyPath}`, `db: ${f.dbPath}`];
}

/** The user's `opencode.jsonc` beside the config, as its own row (ok: it is theirs), so the wiring
 *  row judges the file copilot-env writes alone; null when none is there. */
function overlayRow(f: OpencodeFacts, profile: Profile): CheckResult | null {
  if (f.overlayPath === null) return null;
  return {
    ...meta("setup.opencode-overlay"),
    profile,
    value: { overlayFile: f.overlayPath },
    status: "ok",
    detail: `opencode.jsonc: ${f.overlayPath} (yours: OpenCode merges it over opencode.json last, so a key it sets wins; copilot-env does not read it)`,
  };
}

/** The picker as the row prints it; an empty one carries what it means for OpenCode. */
function modelsLine(picker: PickerReadiness): string {
  if (picker.kind === "empty") return `models: (none rendered: ${EMPTY_PICKER_EVIDENCE})`;
  return `models: ${picker.models.join(", ")}`;
}

/** An empty picker is a wiring that cannot serve a prompt: red, with the fetch that fills it. */
function emptyPicker(detail: string, picker: PickerReadiness & { kind: "empty" }): CheckOutcome {
  return { status: "fail", detail, fix: picker.repair };
}

/** A config wired to Copilot whose key file is gone sends no credential: the rewire restores it. */
function missingKey(f: OpencodeFacts & { wired: true }, detail: string, fix: string): CheckOutcome {
  return {
    status: "warn",
    detail: `${detail}\nauth: no key file at ${f.keyPath} (OpenCode would send no credential)`,
    fix,
  };
}

/** The selection line, with the destination judged against the profile's route; the URL's query
 *  values redacted (displayUrl), as a baseURL can carry a credential there. A `model` of a shape
 *  the readers do not judge (the object form, an `{env:}` reference) is the user's: the entry's
 *  first model is the one judged, said. */
function selectionLine(f: OpencodeFacts & { wired: true }): string {
  const note = f.baseUrlMatches ? "" : " (not this profile's Copilot route)";
  const judged = selectionText(f.selected);
  const theirs =
    f.defaultModel !== null && f.defaultModel !== judged
      ? ` (the file's ${MODEL_KEY} = ${f.defaultModel} is yours; OpenCode decides)`
      : "";
  return `${MODEL_KEY} ${judged} -> ${displayUrl(f.baseUrl)}${note}${theirs}`;
}

/** Direct: the entry's host is the slot's Copilot host, the baked token fresh. */
function opencodeDirectOutcome(
  f: OpencodeFacts & { wired: true },
  picker: PickerReadiness,
  profile: Profile,
): CheckOutcome {
  const directFix = profile === null ? "agent init --direct" : profileAddFix(profile);
  const verdict = directAuthVerdict(f, f.baseUrlMatches, directFix, profile);
  // The shared verdict's line credits the `static-key` preference; OpenCode's value is always baked.
  const baked = bakedCredentialClause(f.bakedCredential, directFix);
  const identity = ownIdentityLine(f.identity, "opencode", profile);
  const detail = [
    "provider: direct",
    ...fileLines(f),
    selectionLine(f),
    ...(identity === null ? [] : [identity.line]),
    modelsLine(picker),
  ].join("\n");
  if (f.refusal !== null) {
    return directRefusalOutcome(detail, f.refusal, {
      profile,
      sync: agentProfileVerbCommand(profile, "sync"),
      bakedCredential: f.bakedCredential,
    });
  }
  if (picker.kind === "empty") return emptyPicker(detail, picker);
  if (f.credential === "none") return missingKey(f, detail, directFix);
  const withAuth = `${detail}\nauth: GitHub token in the key file (OpenCode runs no command slot${baked.clause})`;
  // A stale entry outranks a clean credential: the file sends what the slot no longer says.
  if (identity?.fix) return { status: "warn", detail: withAuth, fix: identity.fix };
  if (verdict.status === "ok") return { status: "ok", detail: withAuth };
  return { status: "warn", detail: withAuth, fix: verdict.fix };
}

/** Proxy: the URL must name the resolved daemon port, and the baked daemon key must be current. */
function opencodeProxyOutcome(
  f: OpencodeFacts & { wired: true },
  picker: PickerReadiness,
  profile: Profile,
): CheckOutcome {
  const proxyFix = profile === null ? "agent init --proxy" : profileAddFix(profile);
  const baked = bakedCredentialClause(f.bakedCredential, proxyFix);
  const detail = ["provider: proxy", ...fileLines(f), selectionLine(f), modelsLine(picker)].join(
    "\n",
  );
  if (picker.kind === "empty") return emptyPicker(detail, picker);
  if (f.credential === "none") return missingKey(f, detail, proxyFix);
  const withAuth = `${detail}\ncredential -> the daemon's key in the key file (the daemon must be running: \`${agentStartCommand(
    profile,
  )}\`${baked.clause})`;
  if (f.baseUrlMatches && !baked.stale) return { status: "ok", detail: withAuth };
  if (baked.stale) return { status: "warn", detail: withAuth, fix: proxyFix };
  const whichPort = profile === null ? "current proxy port" : "profile's proxy port";
  return {
    status: "warn",
    detail: withAuth,
    fix: `Re-run \`${proxyFix}\` to repoint the entry at the ${whichPort}.`,
  };
}

/** A file the readers refuse, or a selection that is not ours: warn, with the repair the start
 *  names too (opencodeOtherDetail). */
function opencodeOtherOutcome(
  f: OpencodeFacts & { providerMode: "other" },
  profile: Profile,
): CheckOutcome {
  const rewire = profile === null ? agentProfileVerbCommand(null, "sync") : profileAddFix(profile);
  const { line, repair } = opencodeOtherDetail(f, f.configPath, f.keyPath);
  const detail = ["provider: other", ...fileLines(f), line].join("\n");
  return { status: "warn", detail, fix: `${repair} re-run \`${rewire}\`` };
}

/** none: nothing of ours is fine for the default (`oc` refuses with the re-render until a wiring
 *  lands); a key file beside no entry is the empty picker; an entry with no selection is an
 *  unfinished wiring; a NAMED profile promises every agent's wiring, so its absence is an
 *  interrupted add. */
function opencodeUnconfiguredOutcome(
  f: OpencodeFacts & { providerMode: "none" },
  picker: PickerReadiness,
  profile: Profile,
): CheckOutcome {
  const rewire = profile === null ? agentProfileVerbCommand(null, "sync") : profileAddFix(profile);
  const base = ["provider: none", ...fileLines(f)];
  if (f.refusal !== null) {
    // No Direct entry to judge the baked credential against here (the freshness fact of this
    // arm compares the GitHub token with the proxy key), so the remedy is the credential landing.
    const detail = [...base, modelsLine(picker)].join("\n");
    return directRefusalOutcome(detail, f.refusal, {
      profile,
      sync: agentProfileVerbCommand(profile, "sync"),
    });
  }
  if (f.credential === "static" && picker.kind === "empty") {
    return emptyPicker([...base, modelsLine(picker)].join("\n"), picker);
  }
  if (f.models.length > 0) {
    const detail = [...base, modelsLine(picker), `${MODEL_KEY} is unset`].join("\n");
    return { status: "warn", detail, fix: rewire };
  }
  const detail = [...base, `no ${PROVIDER_ID} entry in opencode.json`].join("\n");
  if (profile === null) {
    return {
      status: "ok",
      detail: `${detail}; run \`${rewire}\` (or \`agent init --direct|--proxy\`)`,
    };
  }
  return { status: "warn", detail, fix: profileAddFix(profile) };
}

export function checkOpencode(f: OpencodeFacts, profile: Profile): CheckResult {
  const base = {
    ...meta("setup.opencode"),
    profile,
    value: {
      home: f.home,
      configFile: f.configPath,
      keyFile: f.keyPath,
      dbFile: f.dbPath,
      providerMode: f.providerMode,
      otherReason: f.otherReason,
      baseUrl: f.baseUrl === null ? null : displayUrl(f.baseUrl),
      defaultModel: f.defaultModel,
      models: f.models,
      directAuth: directAuthJsonFor("opencode", f.directAuth),
      directUsesToken: f.directUsesToken,
    },
  };
  const picker = opencodePickerReadiness(f.models, profile);
  // A wired selection names one of the entry's models, so a drifted wiring always has a picker.
  const mismatch = opencodeModeMismatch(profile, f);
  if (mismatch !== null) {
    return {
      ...base,
      status: "warn",
      detail: [
        `provider: ${f.providerMode}`,
        ...fileLines(f),
        mismatch.line,
        modelsLine(picker),
      ].join("\n"),
      fix: mismatch.fix,
    };
  }
  if (f.wired) {
    const outcome =
      f.providerMode === "direct"
        ? opencodeDirectOutcome(f, picker, profile)
        : opencodeProxyOutcome(f, picker, profile);
    return { ...base, ...outcome };
  }
  if (f.providerMode === "other") return { ...base, ...opencodeOtherOutcome(f, profile) };
  return { ...base, ...opencodeUnconfiguredOutcome(f, picker, profile) };
}

/** OpenCode 2.5.1's event for a model no provider lists (the probe, 2026-12-10); nameOpencodeLiveFailure says what it means through our wiring. */
const UNAVAILABLE_MODEL_RE = /Model unavailable: (\S+)/;

/** OpenCode 2.5.1's event for a credential the endpoint refused (the probe, 2026-12-10), as the live formatter prints it: the message, then the `provider.auth` type and the status (jsonOutputReason). */
const AUTH_ERROR_RE = /\(provider\.auth, status (40[13])\)/;

/** A live failure in its own words: the model OpenCode was asked for is no model of ours, or the
 *  credential the key file carries was refused by the host it reached. */
export function nameOpencodeLiveFailure(facts: LiveProbeFacts, profile: Profile): LiveProbeFacts {
  if (facts.kind !== "failed") return facts;
  const unavailable = UNAVAILABLE_MODEL_RE.exec(facts.detail);
  if (unavailable !== null) {
    return {
      ...facts,
      detail: `opencode was asked for ${unavailable[1]}, which the managed entry does not list (the picker's ids are its models)\n${facts.detail}`,
    };
  }
  const refused = AUTH_ERROR_RE.exec(facts.detail);
  if (refused !== null) {
    return {
      ...facts,
      detail: `Copilot refused the credential the key file carries (${refused[1]}); run ${credentialRefusalRemedy(profile, agentProfileVerbCommand(profile, "sync"))}\n${facts.detail}`,
    };
  }
  return facts;
}

/** The OpenCode rows in report order: the wiring, the user's overlay when one is there, then its live probe. */
function opencodeChecks(facts: HealthFacts, profile: Profile): CheckResult[] {
  const out: CheckResult[] = [];
  if (facts.opencode) {
    out.push(checkOpencode(facts.opencode, profile));
    const overlay = overlayRow(facts.opencode, profile);
    if (overlay !== null) out.push(overlay);
  }
  if (facts.live?.opencode) out.push(checkAgentLive("opencode", facts.live.opencode, profile));
  return out;
}

export const opencodeHealth: AgentHealth = {
  gather: (run, _scope, facts) => gatherOpencode(run, facts),
  checks: opencodeChecks,
  judgeLive: (facts, profile) => nameOpencodeLiveFailure(facts, profile),
};
