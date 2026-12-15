// The `agent settings import` domain: a parsed bundle (bundle.ts) planned once against the
// current stores, then applied. Cross-agent (import re-wires BOTH agents), so it lives in
// src/harness/. Everything the bundle does not carry is re-derived on import, never copied:
// agent config files, daemon homes, port reservations, the Codex catalog cache fields, and the
// machine-local ownership ledger (src/store/ownership.ts).
//
// The bundle wins where it resolves: a bundle credential this machine can resolve REPLACES the
// local slot, and a store write is not rolled back when the wiring after it fails (the slot
// stays committed-but-unwired for a re-add or `agent sync`). Proxy wiring is the one
// credential-free write: `agent start` resolves the credential itself and refuses without one.
//
//   bundle credential unresolvable here -> local slot kept; skipped whole when it is unresolvable too
//   profile absent from the bundle      -> untouched
//   bundle mode "none"                  -> that agent left alone
import { Credential } from "../../copilot/auth/credential.ts";
import { ghAuthToken, memoizedGhToken } from "../../copilot/auth/gh_look.ts";
import { directOverlayIn } from "../../copilot/direct_pair.ts";
import { type FileChange, underDryRunMarker, withDryRun } from "../../lib/fs/dry_run.ts";
import { underInternalRoot } from "../../lib/fs/report_write.ts";
import { withNarrationMuted } from "../../lib/terminal/logger.ts";
import { caught, type Message, scannable } from "../../lib/terminal/message.ts";
import type { GlobalConfigData, GlobalMapKey } from "../../store/config_registry.ts";
import { CopilotEnvConfig, type CopilotEnvConfigData } from "../../store/env_config.ts";
import {
  CopilotEnvState,
  type ProfileCredentialData,
  type ProfileMode,
  type ProfileSlotData,
  type ProvisionedCredential,
} from "../../store/env_state.ts";
import {
  agentProfileVerbCommand,
  type Profile,
  type ProfileName,
  parseProfileName,
} from "../../store/profile.ts";
import type { AgentAdapter } from "../adapter.ts";
import { HARNESS_IDS, type HarnessId } from "../harness.ts";
import { configureDefaultAgents } from "../landing.ts";
import type { AgentProviderMode } from "../provider_mode.ts";
import { allAgents, enabledAgents, enabledHarnesses } from "../registry.ts";
import { directPairIncomplete } from "../wiring/direct.ts";
import { wireManagedAgents } from "../wiring/named.ts";
import { CREDENTIAL_BEARING_PREFS, REDACTED_TOKEN, type SettingsBundle } from "./bundle.ts";

// --- import planning --------------------------------------------------------
//
// The import is ONE plan computed up front (every slot's landing, the default modes); the
// confirmation and the apply both execute that plan, so the prompt cannot describe a landing the
// apply would not perform. The confirmation's file list is the apply itself run on the fs seam's
// overlay (previewImportChanges). The gh CLI is probed once per pinned account (ghUser; null is
// gh's active account) per import.

/** Import test seams, threaded through to the wiring layers untouched.
 *  `ghAuthToken` substitutes the gh CLI token probe so gh-cli slot handling is
 *  testable without spawning the machine's real `gh`. */
export interface ImportDeps {
  ghAuthToken?: typeof ghAuthToken;
}

/** What applyImportPlan did, for the command layer to render. `modes` is null when nothing managed
 *  was in the bundle or every slot was skipped; the command layer prints each failure at its
 *  stream's width. */
export interface ImportOutcome {
  /** Both agents' modes after the default re-derivation; null when neither agent was written. */
  modes: Record<HarnessId, AgentProviderMode> | null;

  /** Named profiles fully restored (credential + mode + both agents wired). */
  wiredProfiles: ProfileName[];

  /** Human-readable reasons for slots/wiring intentionally left alone. */
  skipped: Message[];

  /** Wiring failures the import went past, default or per-profile; any makes the exit non-zero. */
  failures: Message[];
}

/**
 * One slot's planned landing, judged on the RESULTING store slot. A gh-cli slot whose `gh`
 * does not resolve lands as `keep`: gh failing only rules out the BUNDLE's credential, not
 * the machine's.
 */
type SlotPlan =
  // The bundle's credential lands (a real token, or gh-cli once the local `gh` proved it
  // resolves); already in the store's provisioned union, so the apply can never write half
  // a credential. `resolvedToken` is what the slot resolves to, handed to the wiring so
  // nothing re-runs a resolver.
  | { action: "write"; credential: ProvisionedCredential; resolvedToken: string | null }
  // Nothing usable travels: the local slot survives untouched and ITS resolution decides
  // wireability, so a redacted bundle over a working local credential still wires normally.
  | { action: "keep"; resolvedToken: string | null }
  // Nothing resolves at all; `reason` says why (with the gh hint when gh-cli was involved)
  // and the apply writes nothing to the slot.
  | { action: "skip"; reason: string };

function localSlotToken(
  profile: Profile,
  gh: (ghUser: string | null) => string | null,
): string | null {
  return new Credential(undefined, profile).resolve(gh);
}

function planSlotCredential(
  slot: ProfileCredentialData,
  profile: Profile,
  gh: (ghUser: string | null) => string | null,
): SlotPlan {
  const { githubToken, authProvider, ghUser } = slot;
  if (authProvider === "gh-cli") {
    const ghToken = gh(ghUser);
    if (ghToken !== null) {
      return { action: "write", credential: { kind: "gh-cli", ghUser }, resolvedToken: ghToken };
    }
    const local = localSlotToken(profile, gh);
    if (local !== null) return { action: "keep", resolvedToken: local };
    return {
      action: "skip",
      reason:
        "the bundle relies on the gh CLI login, which does not resolve a token on this " +
        "machine (`gh auth login`), and no stored credential resolves either",
    };
  }
  // A redacted placeholder is not a token, so that slot falls through to keep/skip.
  if (authProvider !== null && githubToken !== null && githubToken !== REDACTED_TOKEN) {
    return {
      action: "write",
      credential: { kind: "stored", provider: authProvider, token: githubToken },
      resolvedToken: githubToken,
    };
  }
  const local = localSlotToken(profile, gh);
  if (local !== null) return { action: "keep", resolvedToken: local };
  return {
    action: "skip",
    reason: "the bundle carries no usable token and no stored credential resolves",
  };
}

/** Only managed modes are ours to write. Direct needs the default credential to resolve (its
 *  helper fetches the token at request time); proxy is written credential-free, and `agent start`
 *  resolves the credential itself, refusing without one. */
function importableMode(
  mode: AgentProviderMode,
  label: string,
  defaultUsable: boolean,
): { mode: ProfileMode | null; skipped: Message | null } {
  if (mode === "none") return { mode: null, skipped: null };
  if (mode === "other") {
    return {
      mode: null,
      skipped: `${label} wiring: the bundle recorded an unmanaged provider - left untouched`,
    };
  }
  if (mode === "direct" && !defaultUsable) {
    return {
      mode: null,
      skipped: scannable({
        headline: `${label} direct wiring: no credential resolves for the default slot.`,
        lead: "Fix:",
        actions: [
          ["agent auth", "log in"],
          ["agent init --direct", "then wire it"],
        ],
      }),
    };
  }
  return { mode, skipped: null };
}

/** One profile's parsed bundle slot plus its planned landing. */
interface PlannedProfile {
  name: ProfileName;
  slot: ProfileSlotData;
  landing: SlotPlan;
}

/** The complete import plan: what lands where, what gets wired, and what gets skipped (and why).
 *  `modes` are the per-agent default modes the apply will write (null = leave alone); `skipped` is
 *  decided here so the summary and the apply agree. */
export interface ImportPlan {
  bundle: SettingsBundle;
  defaultSlot: SlotPlan;
  modes: Record<HarnessId, ProfileMode | null>;
  profiles: PlannedProfile[];
  skipped: Message[];
}

/** How far an import reaches. The whole store lands the default's credential and wiring and
 *  reconciles every Desktop entry; one named profile's bundle (`agent profile <name> settings
 *  import`) never touches the default, so the default's rebake rules below stay off for it and
 *  the apply leaves every other profile's Desktop entry as it is (its own profile's write carries
 *  that profile's entry). */
export interface ImportScope {
  defaultWiring: boolean;
}

/** One value per harness, keyed by its id: the bundle's `modes` keys ARE the harness ids. */
function byHarness<T>(
  agents: readonly AgentAdapter[],
  value: (agent: AgentAdapter) => T,
): Record<HarnessId, T> {
  const out = {} as Record<HarnessId, T>;
  for (const agent of agents) out[agent.id] = value(agent);
  for (const id of HARNESS_IDS) if (!(id in out)) throw new Error(`no adapter registered as ${id}`);
  return out;
}

/** Every agent's default landing, decided at PLAN time, so the skip lines and the
 *  preview name every agent's file. `pairUnstored` is the apply's own test (runAgentConfig),
 *  judged under the BUNDLE's overlay: the apply replaces the preferences before it wires, so the
 *  local ones would answer for the wrong document. The plan alone knows one more fact: a default
 *  credential landing takes the pair with it.
 *
 *  A bundle with no default wiring still rebakes every agent on such a default: a landing is where
 *  the pair is probed and stored, and nothing else in the import would wire it. */
function planDefaultModes(
  bundle: SettingsBundle,
  defaultSlot: SlotPlan,
  scope: ImportScope,
): { modes: ImportPlan["modes"]; skipped: Message[] } {
  const defaultUsable = defaultSlot.action !== "skip";
  const agents = allAgents();
  const wirings = byHarness(agents, (agent) =>
    importableMode(bundle.modes[agent.id], agent.label, defaultUsable),
  );
  const modes = byHarness(agents, (agent) => wirings[agent.id].mode);
  const wiringSkips = byHarness(agents, (agent) => wirings[agent.id].skipped);
  const recorded = new CopilotEnvState().readProfileSlot(null).mode;
  const namedAgents = agents.filter((agent) => modes[agent.id] !== null);
  // The schema refuses two managed modes, so every named agent names this one.
  const named = namedAgents[0] === undefined ? null : modes[namedAgents[0].id];
  const partial = named !== null && namedAgents.length < agents.length;
  /** A landing overrides a skip line for the OTHER agents (an unmanaged or gated mode there): the
   *  write sets the mode every agent shares, so the line says what lands instead. A plain `none`
   *  for such an agent is no event and gets no line. */
  const landEvery = (mode: ProfileMode, why: string): void => {
    for (const agent of agents) {
      if (modes[agent.id] === null && wiringSkips[agent.id] !== null) {
        wiringSkips[agent.id] = `${agent.label} wiring: ${why} (one mode for every agent)`;
      }
      modes[agent.id] = mode;
    }
  };
  const pairUnstored =
    scope.defaultWiring &&
    recorded === "direct" &&
    (defaultSlot.action === "write" ||
      directPairIncomplete(null, directOverlayIn(bundle.config, null)));
  if (agents.every((agent) => bundle.modes[agent.id] === "none") && pairUnstored) {
    for (const agent of agents) modes[agent.id] = "direct";
  } else if (scope.defaultWiring && partial && recorded === null) {
    landEvery(
      named,
      `the default profile has no recorded mode, so the bundle's ${named} wiring lands for every agent`,
    );
  } else if (partial && named === "direct" && pairUnstored) {
    landEvery("direct", "the default's Direct pair is not stored, so every agent is rebaked");
  }
  const skipped = agents
    .map((agent) => wiringSkips[agent.id])
    .filter((line): line is Message => line !== null);
  return { modes, skipped };
}

/** Each named slot's landing. A credential with no mode can only RE-AUTH an existing profile; with
 *  none here, writing it would create the half profile the atomic slot commit exists to prevent,
 *  so that slot is skipped whole. */
function planProfiles(
  bundle: SettingsBundle,
  gh: (ghUser: string | null) => string | null,
): { profiles: PlannedProfile[]; skipped: Message[] } {
  const state = new CopilotEnvState();
  const profiles: PlannedProfile[] = [];
  const skipped: Message[] = [];
  for (const [rawName, slot] of Object.entries(bundle.profiles)) {
    const name = parseProfileName(rawName);
    let landing = planSlotCredential(slot, name, gh);
    if (landing.action === "write" && slot.mode === null && !state.profileSlotStatus(name).exists) {
      landing = {
        action: "skip",
        reason:
          "the bundle records a credential but no mode, and no profile exists here to re-auth",
      };
    }
    if (landing.action === "skip") {
      // The re-add acquires the profile's own credential itself, so it is the
      // one repair that works whether or not the profile already exists here.
      skipped.push(
        `profile '${name}': ${landing.reason} - not imported; run ` +
          `\`agent profile ${name} add --direct|--proxy\``,
      );
    }
    profiles.push({ name, slot, landing });
  }
  return { profiles, skipped };
}

/** Compute the whole import plan against the CURRENT stores. */
export function planImport(
  bundle: SettingsBundle,
  deps: ImportDeps = {},
  scope: ImportScope = { defaultWiring: true },
): ImportPlan {
  const gh = memoizedGhToken(deps.ghAuthToken ?? ghAuthToken);
  const skipped: Message[] = [...(bundle.skippedConfig ?? [])];
  const defaultSlot = planSlotCredential(bundle.credential, null, gh);
  if (defaultSlot.action === "skip" && bundle.credential.authProvider !== null) {
    // Only a slot the bundle carried is an event; skipped wiring gets its own importableMode
    // message.
    skipped.push(`default credential: ${defaultSlot.reason}; run \`agent auth\``);
  }
  const wiring = planDefaultModes(bundle, defaultSlot, scope);
  skipped.push(...wiring.skipped);
  const planned = planProfiles(bundle, gh);
  skipped.push(...planned.skipped);
  return { bundle, defaultSlot, modes: wiring.modes, profiles: planned.profiles, skipped };
}

// --- import apply -------------------------------------------------------------

/** A credential-bearing preference is exported as REDACTED_TOKEN by default and, on import, treated
 *  like a redacted token (the local value stays). Absence still means unset, as for every other
 *  preference. */
function isRedactedPref(config: CopilotEnvConfigData, key: GlobalMapKey): boolean {
  return CREDENTIAL_BEARING_PREFS.some((k) => k === key) && config.global[key] === REDACTED_TOKEN;
}

/** Restore, not merge: keys absent from the bundle revert to their defaults, per profile section
 *  too, which is safe only because the strict parse rejected junk instead of dropping it. A
 *  redacted key keeps the local value, as a redacted token keeps the local credential. */
function importPreferences(config: CopilotEnvConfigData): void {
  const store = new CopilotEnvConfig();
  const global: GlobalConfigData = { ...config.global };
  for (const key of CREDENTIAL_BEARING_PREFS) {
    if (isRedactedPref(config, key)) global[key] = store.read().global[key];
  }
  store.replace({ global, profiles: config.profiles });
}

/** No mode: a re-auth. planImport skipped the no-profile case; the store's own guard still fires
 *  if a concurrent --del raced the plan, hence the try. A complete Direct slot is rebaked with a
 *  fresh selection, as `agent profile <name> auth` does: the credential write took the previous
 *  pair with it, and the Desktop reconcile after the profiles renders the slot's pair. */
async function reauthProfile(
  state: CopilotEnvState,
  name: ProfileName,
  landing: SlotPlan,
  outcome: ImportOutcome,
  wire: boolean,
): Promise<void> {
  if (landing.action !== "write") return;
  try {
    state.setCredential(name, landing.credential);
    const landed = state.readProfileSlot(name);
    if (landed.kind === "complete" && landed.mode === "direct") {
      if (!wire) {
        outcome.skipped.push(unwiredProfileLine(name, "direct"));
        return;
      }
      await wireManagedAgents(name, "direct", false, "probe", {
        credentialToken: landing.resolvedToken,
      });
      outcome.wiredProfiles.push(name);
    }
  } catch (e) {
    outcome.failures.push(caught(e, (message) => `profile '${name}': ${message}`));
  }
}

/**
 * Credential + mode land as ONE commitProfile write, the machinery `agent profile <name> add` uses.
 * Each profile stands alone: a failure is recorded and the next profile still runs.
 *
 *   a crash mid-import   -> at worst a complete-but-unwired slot, re-derived by `agent sync`
 *   a proxy-mode profile -> still needs its OWN resolvable credential, unlike the default slot
 *                           (the rule addNamed enforces in src/commands/wire/add.ts)
 */
async function importProfiles(
  plan: ImportPlan,
  outcome: ImportOutcome,
  wire: boolean,
): Promise<void> {
  const state = new CopilotEnvState();
  for (const { name, slot, landing } of plan.profiles) {
    if (landing.action === "skip") continue;
    if (slot.mode === null) {
      await reauthProfile(state, name, landing, outcome, wire);
      continue;
    }
    const credential =
      landing.action === "write" ? landing.credential : keptCredential(state, name);
    if (credential === null) {
      // Only reachable if the local credential vanished between plan and apply.
      outcome.failures.push(`profile '${name}': its stored credential no longer resolves`);
      continue;
    }
    try {
      // A new credential probes (its stored pair went with the old one); a kept credential renders
      // the slot's pair, or probes through the gap when none was stored.
      state.commitProfile(name, { credential, mode: slot.mode });
      if (!wire) {
        outcome.skipped.push(unwiredProfileLine(name, slot.mode));
        continue;
      }
      await wireManagedAgents(
        name,
        slot.mode,
        false,
        landing.action === "write" ? "probe" : "stored",
        {
          credentialToken: landing.resolvedToken,
        },
      );
      outcome.wiredProfiles.push(name);
    } catch (e) {
      outcome.failures.push(caught(e, (message) => `profile '${name}': ${message}`));
    }
  }
}

/** A kept slot's own credential for the atomic mode commit; null only when the
 *  slot stopped resolving after the plan judged it (a plan/apply race). */
function keptCredential(state: CopilotEnvState, name: ProfileName): ProvisionedCredential | null {
  const credential = state.readProfileSlot(name).credential;
  return credential.kind === "none" ? null : credential;
}

/** Stores first, then everything else is RE-DERIVED through the same machinery `agent init`
 *  (configureDefaultAgents) and `agent profile` (wireManagedAgents) use. Every wiring path takes the
 *  plan's already-resolved credential except the Claude Desktop syncs:
 *
 *    a named profile's Desktop sync -> claudeAdapter.configureProfile passes no directToken
 *    an unwired default entry       -> syncTarget resolves that slot itself, and the reconcile
 *                                      below runs even for a config-only import */
export async function applyImportPlan(
  plan: ImportPlan,
  scope: ImportScope = { defaultWiring: true },
): Promise<ImportOutcome> {
  const outcome: ImportOutcome = {
    modes: null,
    wiredProfiles: [],
    skipped: [...plan.skipped],
    failures: [],
  };
  importPreferences(plan.bundle.config);
  if (plan.defaultSlot.action === "write") {
    new CopilotEnvState().setCredential(null, plan.defaultSlot.credential);
  }
  // The managed agents as the bundle's keys, just landed, select them; the modes record still
  // names every harness, a harness that is off landing `none`. With no agent on, the import is
  // still a restore: it records what the bundle says and renders nothing (recordUnwiredDefault,
  // the `wire` flag below), so the backup it printed rolls an all-off store back.
  const managed = enabledAgents();
  const defaultMode = Object.values(plan.modes).find((mode) => mode !== null) ?? null;
  if (defaultMode !== null && managed.length === 0) {
    recordUnwiredDefault(defaultMode, outcome);
  } else if (defaultMode !== null) {
    const landed = await configureDefaultAgents(
      {
        ...plan.modes,
        // null = wire credential-free (only proxy modes survive the gate
        // without a resolvable slot).
        ghToken: plan.defaultSlot.action === "skip" ? null : plan.defaultSlot.resolvedToken,
      },
      managed,
    );
    outcome.modes = byHarness(allAgents(), (agent) => landed[agent.id]);
    outcome.failures.push(...landed.failures);
  }
  await importProfiles(plan, outcome, managed.length > 0);
  await syncDerivedSurfaces(plan, scope);
  return outcome;
}

/** The default's record with no agent on: the bundle's one managed mode (its schema admits one)
 *  is recorded as `add` with no credential records it, nothing rendered, and the skip line names
 *  the switch and the wiring that follows it. */
function recordUnwiredDefault(mode: ProfileMode, outcome: ImportOutcome): void {
  new CopilotEnvState().recordDefaultMode(mode);
  outcome.modes = byHarness(allAgents(), () => "none");
  outcome.skipped.push(
    `default wiring: no agent is on, so the ${mode} mode is recorded and nothing is rendered; ` +
      "switch an agent on (`agent config set <agent>.enabled true`), then `agent init`",
  );
}

/** The skip line of a named slot recorded with no agent on, naming its own re-render. */
function unwiredProfileLine(name: ProfileName, mode: ProfileMode): string {
  return (
    `profile '${name}': no agent is on, so its ${mode} mode is recorded and nothing is rendered; ` +
    `switch an agent on (\`agent config set <agent>.enabled true\`), then \`${agentProfileVerbCommand(name, "sync")}\``
  );
}

/** The import can land a slot or a preference that no adapter write follows (a re-auth with no
 *  mode, a baked static-key), so each harness re-derives what it renders from them (Claude's
 *  Desktop entries) after every import: the default's whole, a named bundle its profile's entry
 *  alone, since what it landed reaches there and nowhere else. */
async function syncDerivedSurfaces(plan: ImportPlan, scope: ImportScope): Promise<void> {
  if (scope.defaultWiring) {
    // The imported `claude.desktop` preference lands even when no wiring was re-derived.
    for (const harness of enabledHarnesses()) await harness.afterDefaultSync?.();
    return;
  }
  for (const { name, landing } of plan.profiles) {
    if (landing.action === "skip") continue;
    for (const harness of enabledHarnesses()) await harness.afterNamedSync?.(name);
  }
}

/** The files the import would create or rewrite: the apply itself, run on the fs seam's overlay
 *  with every spawned child a silent dry run and its narration muted (the real run's follows the
 *  confirmation). A create of copilot-env's own homes or inside them is bookkeeping, as the write
 *  ledger treats it; a rewrite or delete there changes recorded state and is listed. A throw is the
 *  real apply's, raised here before anything lands. */
export async function previewImportChanges(
  plan: ImportPlan,
  scope: ImportScope = { defaultWiring: true },
  apply: typeof applyImportPlan = applyImportPlan,
): Promise<FileChange[]> {
  const run = await withNarrationMuted(() =>
    underDryRunMarker(() => withDryRun(() => apply(plan, scope))),
  );
  if (run.status === "failed") throw run.error;
  return run.changes.filter(
    (change) =>
      change.verdict === "rewrite" ||
      change.verdict === "delete" ||
      (change.verdict === "create" && !underInternalRoot(change.path)),
  );
}
