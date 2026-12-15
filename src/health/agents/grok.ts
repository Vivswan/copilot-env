// Grok's health: the wiring facts gathered from grok's config.toml (the managed tables and the
// `[models]` selection) and the profile's rendered env, the rows those facts earn, and the alias
// row over grok's bin dir. Registered in registry.ts; the Direct-auth vocabulary it shares with
// the other agents is shared.ts's.
import { currentHost } from "../../harness/cli/clis.ts";
import { grokSecondNamePath, VENDORS } from "../../harness/cli/vendors.ts";
import {
  bakedGrokToken,
  type GrokWiringStatus,
  grokOtherDetail,
  grokRouteExpectation,
  inspectGrokProfile,
  MODELS_KEY,
} from "../../harness/grok/inspect.ts";
import { GROK_UPDATER_OFF_ENV } from "../../harness/grok/launch.ts";
import {
  EMPTY_PICKER_EVIDENCE,
  GROK_DEFAULT_MODEL,
  grokPickerReadiness,
  shadowedBuiltins,
} from "../../harness/grok/models.ts";
import { grokProfileHome } from "../../harness/grok/paths.ts";
import type { PickerReadiness } from "../../harness/wiring/rendering.ts";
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

/** grok's second name in its bin dir (`GROK_BIN_DIR` honored), read once on the whole-environment
 *  run at the path the install's removal names (grokSecondNamePath), by its rule
 *  (VENDORS.grok.ownsAlias). */
interface GrokAliasFacts {
  /** `agent` (`agent.exe` on Windows) in grok's bin dir. */
  path: string;

  /** Whether the entry there is grok's own alias now: a link to its download, on Windows a copy beside grok.exe. */
  grokOwns: boolean;
}

/** The wiring plus the store facts the check frames a credential miss with; the credential is
 *  always the value in the rendering, so `provider` is omitted as for every static wiring and
 *  `bakedCredential` compares that value with what a rewire would bake now. */
export type GrokFacts = GrokWiringStatus &
  OwnIdentityFacts & {
    /** The GROK_HOME inspected: the ProbeDeps seam's for the default, a named profile's own. */
    home: string;

    /** grok's config.toml under that home. */
    configPath: string;

    /** The profile's rendered env file in copilot-env's home. */
    envPath: string;

    /** directAuthFor's verdict; a static shape gets the unprobed row. */
    directAuth: DirectAuthFacts;

    /** Direct, and the value sits in the rendering, so no gh is needed. */
    directUsesToken: boolean;

    /** The slot's provider, framing a credential miss; omitted for the static shape it always is. */
    provider?: AuthProvider | null;

    /** Named runs only: the store slot's recorded mode, which the wiring's mode must match. */
    expectedMode?: ProfileMode | null;

    /** Whether the baked value still equals what a rewire would bake now. */
    bakedCredential?: BakedCredentialFreshness;

    /** Whole-environment runs only: grok's bin dir is the account's, never a profile's. */
    alias?: GrokAliasFacts;
  };

/** The identity a re-render would resolve under grok's own User-Agent (ProbeRun.ownIdentityFacts)
 *  against the id the selected table bakes: judged on Direct, and on a `none` wiring under a
 *  Direct record (a landing that rendered no table because nothing was accepted). */
function grokIdentityFacts(
  run: ProbeRun,
  status: GrokWiringStatus,
  recordedMode: ProfileMode | null,
): Promise<OwnIdentityFacts> {
  const direct =
    status.providerMode === "direct" ||
    (status.providerMode === "none" && recordedMode === "direct");
  return run.ownIdentityFacts("grok", direct, bakedGrokToken(status), status.integrationId);
}

/** The entry the install's removal takes out, judged by the removal's own rule. */
function grokAliasFacts(): GrokAliasFacts {
  const host = currentHost();
  const path = grokSecondNamePath(host);
  return { path, grokOwns: VENDORS.grok.ownsAlias(host, path) };
}

async function gatherGrok(run: ProbeRun, facts: HealthFacts): Promise<void> {
  const profile = run.profile;
  // A named profile's home is its own, under copilot-env's root; the seam answers the default's.
  const home = profile === null ? run.deps.agents.grok.home() : grokProfileHome(profile);
  const expected = grokRouteExpectation(profile, run.wiringPort());
  // Both files three-way (inspectGrokProfile), so an unreadable one classifies other, never none.
  const { configPath, envPath, status } = inspectGrokProfile(home, profile, expected);
  const { directAuth, noGhNeeded } = await run.directAuthFor(authShapeOf(status));
  // The default's slot records a mode too (the one every harness shares); the launch holds the
  // wiring to it, so the row does as well.
  const expectedMode = new CopilotEnvState().readProfileSlot(profile).mode;
  const grok: GrokFacts = {
    home,
    configPath,
    envPath,
    directAuth,
    directUsesToken: status.providerMode === "direct" && noGhNeeded,
    ...status,
    ...run.storeFacts(status.credential),
    expectedMode,
    ...run.bakedCredentialFacts(status, () => bakedGrokToken(status)),
    ...(await grokIdentityFacts(run, status, expectedMode)),
  };
  // The bin dir is the account's, so the alias is judged once, on the whole-environment run.
  if (profile === null) grok.alias = grokAliasFacts();
  facts.grok = grok;
}

/** The wiring's mode against the slot's recorded one, for the default and a named profile alike
 *  (the shared modeMismatch judges named profiles only): the re-render from the record repairs it. */
function grokModeMismatch(profile: Profile, f: GrokFacts): { line: string; fix: string } | null {
  if (f.expectedMode == null || !f.wired || f.providerMode === f.expectedMode) return null;
  return {
    line: `wired ${f.providerMode}, but the profile's recorded mode is ${f.expectedMode} (out of step with the store slot)`,
    fix: profile === null ? agentProfileVerbCommand(null, "sync") : profileAddFix(profile),
  };
}

function fileLines(f: GrokFacts): string[] {
  return [`config.toml: ${f.configPath}`, `env: ${f.envPath}`];
}

/** The picker as the row prints it; an empty one carries what it means for grok, and an id grok
 *  also has built in says that the table stands in for it. */
function modelsLine(picker: PickerReadiness): string {
  if (picker.kind === "empty") return `models: (none rendered: ${EMPTY_PICKER_EVIDENCE})`;
  const shadowed = shadowedBuiltins(picker.models);
  const standIn =
    shadowed.length === 0
      ? ""
      : `\n${shadowed.join(", ")}: a managed table, standing in for grok's built-in of the same id (xAI) while it stands`;
  return `models: ${picker.models.join(", ")}${standIn}`;
}

/** An empty picker is a wiring that cannot serve a prompt: red, with the fetch that fills it. */
function emptyPicker(detail: string, picker: PickerReadiness & { kind: "empty" }): CheckOutcome {
  return { status: "fail", detail, fix: picker.repair };
}

/** A config wired to Copilot whose rendering is gone sends no credential: the rewire restores it. */
function missingRendering(
  f: GrokFacts & { wired: true },
  detail: string,
  fix: string,
): CheckOutcome {
  return {
    status: "warn",
    detail: `${detail}\nauth: no rendering at ${f.envPath} (grok would send no credential)`,
    fix,
  };
}

/** The selection line, with the destination judged against the profile's route; the URL's query
 *  values redacted (displayUrl), as a base_url can carry a credential there. */
function selectionLine(f: GrokFacts & { wired: true }): string {
  const note = f.baseUrlMatches ? "" : " (not this profile's Copilot route)";
  return `[${MODELS_KEY}] default ${f.selected} -> ${displayUrl(f.baseUrl)}${note}`;
}

/** The session-title call runs through `[models] session_summary`. Unset, or naming no table in
 *  the file, the call falls to grok's own default, grok-4.6: the managed table of that id while
 *  one stands, else grok's built-in (with no session_summary, grok 1.0.106 sent the title
 *  call so and Copilot refused it); the turn still answers, so a sound wiring reads warn with the
 *  re-render that pins the role. A role naming the user's own table is their choice, left alone
 *  (the sync keeps it, so a warning there would never clear). */
function titleRoleIssue(f: GrokFacts & { wired: true }, profile: Profile): string | null {
  if (f.sessionSummary !== null && f.sessionSummaryTable) return null;
  const state = f.sessionSummary === null ? "is unset" : `= "${f.sessionSummary}" names no table`;
  const fallsTo = f.models.includes(GROK_DEFAULT_MODEL)
    ? `grok's default ${GROK_DEFAULT_MODEL}, the managed table of that id while it stands`
    : `grok's built-in ${GROK_DEFAULT_MODEL} (with no session_summary, grok 1.0.106 sent it so and Copilot refused)`;
  return `[${MODELS_KEY}] session_summary ${state}: the title call falls to ${fallsTo}; run \`${agentProfileVerbCommand(profile, "sync")}\``;
}

/** An outcome that would read ok turns warn when the title role is not ours to credit. */
function withTitleRole(
  outcome: CheckOutcome,
  f: GrokFacts & { wired: true },
  profile: Profile,
): CheckOutcome {
  const issue = titleRoleIssue(f, profile);
  if (issue === null || outcome.status !== "ok") return outcome;
  return {
    status: "warn",
    detail: `${outcome.detail}\n${issue}`,
    fix: agentProfileVerbCommand(profile, "sync"),
  };
}

/** Direct: the selected table's host is the slot's Copilot host, the baked token fresh. */
function grokDirectOutcome(
  f: GrokFacts & { wired: true },
  picker: PickerReadiness,
  profile: Profile,
): CheckOutcome {
  const directFix = profile === null ? "agent init --direct" : profileAddFix(profile);
  const verdict = directAuthVerdict(f, f.baseUrlMatches, directFix, profile);
  // The shared verdict's line credits the `static-key` preference; grok's value is always baked.
  const baked = bakedCredentialClause(f.bakedCredential, directFix);
  const identity = ownIdentityLine(f.identity, "grok", profile);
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
  if (f.credential === "none") return missingRendering(f, detail, directFix);
  const withAuth = `${detail}\nauth: GitHub token in the rendering (grok runs no command slot${baked.clause})`;
  // A stale rendering outranks a clean credential: the file sends what the slot no longer says.
  if (identity?.fix) return { status: "warn", detail: withAuth, fix: identity.fix };
  if (verdict.status === "ok") return { status: "ok", detail: withAuth };
  return { status: "warn", detail: withAuth, fix: verdict.fix };
}

/** Proxy: the URL must name the resolved daemon port, and the baked daemon key must be current. */
function grokProxyOutcome(
  f: GrokFacts & { wired: true },
  picker: PickerReadiness,
  profile: Profile,
): CheckOutcome {
  const proxyFix = profile === null ? "agent init --proxy" : profileAddFix(profile);
  const baked = bakedCredentialClause(f.bakedCredential, proxyFix);
  const detail = ["provider: proxy", ...fileLines(f), selectionLine(f), modelsLine(picker)].join(
    "\n",
  );
  if (picker.kind === "empty") return emptyPicker(detail, picker);
  if (f.credential === "none") return missingRendering(f, detail, proxyFix);
  const withAuth = `${detail}\ncredential -> the daemon's key in the rendering (the daemon must be running: \`${agentStartCommand(
    profile,
  )}\`${baked.clause})`;
  if (f.baseUrlMatches && !baked.stale) return { status: "ok", detail: withAuth };
  if (baked.stale) return { status: "warn", detail: withAuth, fix: proxyFix };
  const whichPort = profile === null ? "current proxy port" : "profile's proxy port";
  return {
    status: "warn",
    detail: withAuth,
    fix: `Re-run \`${proxyFix}\` to repoint the tables at the ${whichPort}.`,
  };
}

/** A file the readers refuse, or a selection that is not ours: warn, with the repair the start
 *  names too (grokOtherDetail). */
function grokOtherOutcome(
  f: GrokFacts & { providerMode: "other" },
  profile: Profile,
): CheckOutcome {
  const rewire = profile === null ? agentProfileVerbCommand(null, "sync") : profileAddFix(profile);
  const { line, repair } = grokOtherDetail(f, f.configPath, f.envPath);
  const detail = ["provider: other", ...fileLines(f), line].join("\n");
  return { status: "warn", detail, fix: `${repair} re-run \`${rewire}\`` };
}

/** none: nothing of ours is fine for the default (`gk` refuses with the re-render until a wiring
 *  lands); a rendering beside no table, or tables with no selection, is an unfinished wiring; a
 *  NAMED profile promises every agent's wiring, so its absence is an interrupted add. */
function grokUnconfiguredOutcome(
  f: GrokFacts & { providerMode: "none" },
  picker: PickerReadiness,
  profile: Profile,
): CheckOutcome {
  const rewire = profile === null ? agentProfileVerbCommand(null, "sync") : profileAddFix(profile);
  const base = ["provider: none", ...fileLines(f)];
  if (f.refusal !== null) {
    // No Direct rendering to judge the baked credential against here (the freshness fact of this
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
    const detail = [...base, modelsLine(picker), `[${MODELS_KEY}] default is unset`].join("\n");
    return { status: "warn", detail, fix: rewire };
  }
  const detail = [...base, "no managed table in config.toml"].join("\n");
  if (profile === null) {
    return {
      status: "ok",
      detail: `${detail}; run \`${rewire}\` (or \`agent init --direct|--proxy\`)`,
    };
  }
  return { status: "warn", detail, fix: profileAddFix(profile) };
}

export function checkGrok(f: GrokFacts, profile: Profile): CheckResult {
  const base = {
    ...meta("setup.grok"),
    profile,
    value: {
      home: f.home,
      configFile: f.configPath,
      envFile: f.envPath,
      providerMode: f.providerMode,
      otherReason: f.otherReason,
      baseUrl: f.baseUrl === null ? null : displayUrl(f.baseUrl),
      defaultModel: f.defaultModel,
      models: f.models,
      directAuth: directAuthJsonFor("grok", f.directAuth),
      directUsesToken: f.directUsesToken,
    },
  };
  const picker = grokPickerReadiness(f.models, profile);
  // A wired selection names one of the picker's tables, so a drifted wiring always has a picker.
  const mismatch = grokModeMismatch(profile, f);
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
        ? grokDirectOutcome(f, picker, profile)
        : grokProxyOutcome(f, picker, profile);
    return { ...base, ...withTitleRole(outcome, f, profile) };
  }
  if (f.providerMode === "other") return { ...base, ...grokOtherOutcome(f, profile) };
  return { ...base, ...grokUnconfiguredOutcome(f, picker, profile) };
}

/** grok 1.0.106's failure text for a model id no table carries (the probe, 2026-12-09); nameGrokLiveFailure says what it means through our wiring. */
const UNKNOWN_MODEL_RE = /Couldn't set model '([^']+)'.*unknown model id/;

/** grok 1.0.106's failure text for a credential the endpoint refused (the probe, 2026-12-09); nameGrokLiveFailure says what it means through our wiring. */
const UNAUTHORIZED_RE = /Unauthorized \(401\) from (\S+?)(?::\s|\s|$)/;

/** A live failure in its own words: the model grok was asked for is no table of ours (a
 *  `GROK_DEFAULT_MODEL` or `-m` outside the picker), or the credential the rendering carries was
 *  refused by the host it reached. */
export function nameGrokLiveFailure(facts: LiveProbeFacts): LiveProbeFacts {
  if (facts.kind !== "failed") return facts;
  const unknown = UNKNOWN_MODEL_RE.exec(facts.detail);
  if (unknown !== null) {
    return {
      ...facts,
      detail: `grok was asked for ${unknown[1]}, which is no table of ours (the picker's ids are the tables)\n${facts.detail}`,
    };
  }
  const refused = UNAUTHORIZED_RE.exec(facts.detail);
  if (refused !== null) {
    return {
      ...facts,
      detail: `${refused[1]} refused the credential the rendering carries; re-render after \`agent auth\`\n${facts.detail}`,
    };
  }
  return facts;
}

/** grok's `agent` back in its bin dir (its installer makes it, and with the auto-updater on a start
 *  outside a wired shell re-makes it): a shell without the integration whose PATH leads with that
 *  dir then runs grok as `agent`, so the row names the likely cause and the install's own removal
 *  as the repair. Nothing there, or someone else's `agent`, is ok and goes unnamed. */
function checkGrokAlias(f: GrokAliasFacts): CheckResult {
  const base = {
    ...meta("setup.grok-alias"),
    profile: null,
    value: { path: f.path, grokOwns: f.grokOwns },
  };
  if (!f.grokOwns) return { ...base, status: "ok", detail: `nothing of grok's at ${f.path}` };
  const knob = Object.entries(GROK_UPDATER_OFF_ENV)
    .map(([name, value]) => `${name}=${value}`)
    .join(" ");
  return {
    ...base,
    status: "warn",
    detail: `${f.path} is grok's own and shadows copilot-env's agent where grok's bin dir leads PATH; grok's auto-updater re-links it, which a wired shell's ${knob} prevents`,
    fix: "agent shell clis",
  };
}

/** The Grok rows in report order: the wiring, the alias, then its live probe. */
function grokChecks(facts: HealthFacts, profile: Profile): CheckResult[] {
  const out: CheckResult[] = [];
  if (facts.grok) out.push(checkGrok(facts.grok, profile));
  if (facts.grok?.alias) out.push(checkGrokAlias(facts.grok.alias));
  if (facts.live?.grok) out.push(checkAgentLive("grok", facts.live.grok, profile));
  return out;
}

export const grokHealth: AgentHealth = {
  gather: (run, _scope, facts) => gatherGrok(run, facts),
  checks: grokChecks,
  judgeLive: (facts) => nameGrokLiveFailure(facts),
};
