// `agent profile [<name>] identity` and `set identity <id|auto> [--<harness>]`: the Copilot client
// identities a credential is accepted under, on every host that matters. The view's facts (the
// survey, the slot, the identity each harness sends, the models), the interactive chooser, and
// the pin, profile-wide or one harness's own; the credential command (auth.ts) registers the
// verb, resolves the token, refuses a headless chooser, and dispatches here. The view's lines are
// identity_view.ts's, the readings of a survey src/copilot/integration_identity.ts's. Nothing
// here logs in.

import { consola } from "consola";
import { Credential } from "../../copilot/auth/credential.ts";
import {
  type CatalogAnswers,
  DEFAULT_COPILOT_API_BASE,
  directIdentity,
  type IdentityHostSurvey,
  type IdentityVerdict,
  identityCandidates,
  nextLandingPick,
  pinnedIdentityCandidates,
  readSlot,
  type SlotReading,
  sameOrigin,
  selectDirectIdentityAndHost,
  surveyIdentityCatalogs,
  surveyIntegrationIdentities,
  verdictOf,
  withExtraCandidates,
} from "../../copilot/integration_identity.ts";
import { listedAliases, pickAliasesOver } from "../../copilot/models/model_ids.ts";
import { type ModelListEntry, parseModelList } from "../../copilot/models/model_list.ts";
import {
  type DirectModelListing,
  DirectRefusedError,
  directModels,
} from "../../harness/direct_models.ts";
import type { Harness, HarnessId } from "../../harness/harness.ts";
import {
  type IdentityView,
  identityView,
  type UnlistedModels,
} from "../../harness/identity_view.ts";
import { MANAGED_MODE_DETAIL, providerModeDetail } from "../../harness/provider_mode.ts";
import { enabledHarnesses, harnessFor } from "../../harness/registry.ts";
import {
  type DirectWiring,
  directPairIncomplete,
  directWiring,
  harnessIdentityNames,
  resolveHarnessDirectWiring,
} from "../../harness/wiring/direct.ts";
import {
  codexUserAgent,
  harnessIdentitySource,
  harnessUserAgent,
  userAgentFamily,
} from "../../harness/wiring/direct_user_agent.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { dryRunActive } from "../../lib/fs/facade.ts";
import { colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { caught, rethrown, ScannableError } from "../../lib/terminal/message.ts";
import { prompt } from "../../lib/terminal/prompt.ts";
import { terminalWidth, wrapLine } from "../../lib/terminal/wrap.ts";
import { proxyAdmin } from "../../proxy/catalog_source.ts";
import { proxyStatus } from "../../proxy/daemon.ts";
import {
  CODEX_IDENTITY_NAME,
  configKeyDef,
  parseIntegrationIdPin,
} from "../../store/config_registry.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import {
  CopilotEnvState,
  type HarnessIdentities,
  type ProfileMode,
} from "../../store/env_state.ts";
import {
  agentAuthCommand,
  agentStartCommand,
  type Profile,
  profileLabel,
} from "../../store/profile.ts";
import { resyncProfile } from "../wire/sync.ts";
import {
  hostLabel,
  type IdentityViewPage,
  identityViewJson,
  identityViewLines,
  type OwnIdentity,
  verdictCell,
} from "./identity_view.ts";
import { modelCount, modelTableLines } from "./model_table.ts";

// Narration to stderr; the table is the stdout.
const logger = createStderrLogger();

/** `auto` has its own variant so clearing the pin never depends on a credential resolving; `pin`
 *  carries a domain-validated id. */
export type IdentityChoice = { kind: "pin"; id: string } | { kind: "auto" };

/** `choose` is `--set` with no value: the interactive pick, in a terminal. */
export type IdentityRequest = IdentityChoice | { kind: "choose" };

declare const pinTargetBrand: unique symbol;

/** Where a pin lands: every harness of the profile, or one harness of a Direct profile. Only
 *  pinTarget mints one, so no menu, survey, or write runs for a target that was not judged. */
export interface PinTarget {
  readonly profile: Profile;
  readonly harness: HarnessId | null;
  readonly [pinTargetBrand]: true;
}

export function parseIdentityChoice(raw: string): IdentityChoice {
  const id = parseIntegrationIdPin(raw);
  return id.toLowerCase() === "auto" ? { kind: "auto" } : { kind: "pin", id };
}

/** `harness`'s identity as its own probe resolves it (resolveHarnessDirectWiring: the writer's
 *  memoized probe, under this credential on this host), in the view's three states. The view
 *  renders nothing and claims no id, so it keeps none; a fallback, or a credential Copilot refused,
 *  names no id (the writer keeps the id its file sends, which the view never reads; health names
 *  the credential). The accepted id is named as every row is (CODEX_IDENTITY_NAME for the
 *  header-less set). */
async function ownIdentity(
  wiring: DirectWiring,
  harness: HarnessId,
  token: string,
): Promise<OwnIdentity> {
  const resolved = await resolveHarnessDirectWiring(wiring, harness, token, {
    keeps: null,
    quiet: true,
  });
  if (resolved.kind === "refused" && resolved.refusal.kind === "identity") {
    return { kind: "none", reason: resolved.refusal.reason };
  }
  if (resolved.kind === "refused" || resolved.kind === "fallback") return { kind: "unverified" };

  return { kind: "accepted", name: resolved.wiring.directIntegrationId ?? CODEX_IDENTITY_NAME };
}

/** The identity each harness sends, and the resolution behind each own-User-Agent harness's. */
interface SentIdentities {
  /** By name: its pin, the profile's identity, or the id its own probe accepted; absent while not known, unverified, or none. */
  sent: Partial<Record<HarnessId, string>>;

  /** What each harness probing under its own User-Agent resolved (ownIdentity), by harness. */
  own: Partial<Record<HarnessId, OwnIdentity>>;
}

/** The identity each harness sends while the profile's identity is in use: its own pin, else the
 *  profile's identity for a harness reading the slot (the wiring's own accessor). A harness
 *  probing under its own User-Agent follows the mode: on Direct what its own probe resolves
 *  (ownIdentity), on the proxy the profile's identity like every client of the daemon, and with
 *  no mode recorded nothing. Before the slot is in use nothing is rendered, and only a pin can
 *  be named. */
async function sentIdentities(
  slot: SlotReading,
  pins: HarnessIdentities,
  hostInUse: string,
  token: string,
  mode: ProfileMode | null,
  harnesses: readonly HarnessId[],
): Promise<SentIdentities> {
  const own: Partial<Record<HarnessId, OwnIdentity>> = {};
  if (slot.kind !== "in-use") {
    const pinnedAlone = harnesses.filter((id) => pins[id] !== undefined);
    return { sent: Object.fromEntries(pinnedAlone.map((id) => [id, pins[id]])), own };
  }
  const profileId = slot.identity === CODEX_IDENTITY_NAME ? null : slot.identity;
  const wiring = directWiring(profileId, hostInUse, pins);
  const names = harnessIdentityNames(wiring, (id) => id ?? CODEX_IDENTITY_NAME);
  const sent: Partial<Record<HarnessId, string>> = {};
  for (const harness of harnesses) {
    const probes =
      pins[harness] === undefined && harnessIdentitySource(harness) === "own-user-agent";
    if (!probes || mode === "proxy") {
      sent[harness] = names[harness];
      continue;
    }
    if (mode !== "direct") continue;

    const resolved = await ownIdentity(wiring, harness, token);
    own[harness] = resolved;
    if (resolved.kind === "accepted") sent[harness] = resolved.name;
  }
  return { sent, own };
}

/** The rows discovery verified servable under the profile's identity that its catalog does not
 *  list. Null while that identity is not in use or gave no catalog on the host in use (nothing to
 *  verify there), and when discovery fails: the catalogs alone are still the view. Discovery
 *  reads the survey's answers (`surveyed`), so the view asks Copilot for each catalog once. */
async function unlistedModels(
  profile: Profile,
  slot: SlotReading,
  inUseColumn: IdentityHostSurvey | undefined,
  surveyed: CatalogAnswers,
): Promise<UnlistedModels | null> {
  if (slot.kind !== "in-use" || inUseColumn === undefined) return null;
  const verdict = verdictOf(inUseColumn, slot.identity);
  if (verdict?.kind !== "accepted" || verdict.models === null) return null;
  try {
    const listing = await directModels(profile, null, surveyed);
    return {
      identity: listing.identity,
      rows: listing.models.filter((row) => row.unlisted === true),
    };
  } catch (e) {
    logger.warn(
      caught(
        e,
        (message) =>
          `The unlisted models were not checked (${message}); the catalogs alone are listed.`,
      ),
    );
    return null;
  }
}

/** Everything the view prints for `profile` under `token`: one survey of every identity on every
 *  host, the slot's reading, the identity each harness sends (an own-User-Agent harness's through
 *  the writer's own probe), and the unlisted models. It never selects, never stores a pair, and
 *  never reads the agent files; the unlisted check keeps its verdicts in the store, as discovery
 *  does for every caller. */
async function identityViewPage(
  profile: Profile,
  token: string,
  pinned: string | null,
): Promise<IdentityViewPage> {
  const userAgent = codexUserAgent();
  const configuredHost = new CopilotEnvConfig().copilotHost(profile);
  const state = new CopilotEnvState();
  const stored = state.readProfileDirectPair(profile);
  const pins = state.readHarnessIdentities(profile);
  // The view covers the managed harnesses: an agent that is off has no column, and its pin
  // waits with it.
  const shown = enabledHarnesses().map((harness) => harness.id);
  const hostInUse = configuredHost ?? stored.host ?? DEFAULT_COPILOT_API_BASE;
  // Rows: the candidates in the one header set every mode sends, plus the pin, the stored
  // identity, and each harness's own pin when they are not candidates, so every identity a
  // harness sends has a row with a probed verdict and a slot in every model row.
  const rows = withExtraCandidates(
    identityCandidates(userAgent),
    [
      pinned,
      stored.integrationId === undefined ? null : (stored.integrationId ?? CODEX_IDENTITY_NAME),
      ...shown.map((id) => pins[id] ?? null),
    ],
    (id) => directIdentity(userAgent, id),
  );
  const { survey, answers } = await surveyIdentityCatalogs(token, rows, {
    configuredHost: hostInUse,
  });
  const wouldPick = nextLandingPick(survey, hostInUse, identityCandidates(userAgent));
  const slot = readSlot(pinned, stored, configuredHost, wouldPick);
  const inUseColumn = survey.hosts.find((h) => sameOrigin(h.apiBase, hostInUse));
  const mode = state.readProfileSlot(profile).mode;
  const { sent, own } = await sentIdentities(slot, pins, hostInUse, token, mode, shown);
  const view = identityView({
    harnesses: shown,
    survey,
    hostInUse,
    sent,
    pinned: new Set(shown.filter((id) => pins[id] !== undefined)),
    unlisted: await unlistedModels(profile, slot, inUseColumn, answers),
  });
  return {
    view,
    own,
    mode,
    pinned,
    configuredHost,
    slot,
    designatedUnknown: survey.designatedUnknown,
    profile,
    color: colorEnabled(),
  };
}

function printView(page: IdentityViewPage): void {
  for (const line of identityViewLines(page)) console.log(line);
}

/** `agent profile [<name>] identity` and its `models` alias: the view of `token`, as its lines
 *  or as JSON. */
export async function runIdentities(profile: Profile, token: string, json: boolean): Promise<void> {
  const pinned = new CopilotEnvConfig().pinnedIntegrationId(profile);
  const page = await identityViewPage(profile, token, pinned);
  if (json) {
    console.log(JSON.stringify(identityViewJson(page), null, 2));
    return;
  }
  printView(page);
}

function printModelTable(
  heading: readonly string[],
  models: ModelListEntry[],
  aliases: Readonly<Record<string, string>>,
): void {
  const width = terminalWidth();
  for (const line of heading) for (const wrapped of wrapLine(line, width)) console.log(wrapped);
  for (const line of modelTableLines(models, { width, aliases })) console.log(line);
}

/** `--<harness>`: the Direct listing read under that harness's own header set (its User-Agent and
 *  its identity; Copilot keys the catalog on both), narrowed to the rows the harness can call. Its
 *  own wiring's parser decides (Harness.callable), asked over the same catalog, so the list
 *  follows the wiring. The read is Direct in every mode (the proxy sends one identity for every
 *  client), so the heading names the read and the profile's own mode apart: the read's facts on
 *  one line, the route on the next, so no label or identity length wraps a phrase at 80 columns. */
export async function printHarnessModels(
  profile: Profile,
  harness: HarnessId,
  json: boolean,
): Promise<void> {
  const via = `via ${MANAGED_MODE_DETAIL.direct}`;
  let listing: DirectModelListing;
  try {
    listing = await directModels(profile, harness);
  } catch (e) {
    if (e instanceof DirectRefusedError) throw e;
    const hint = `see \`${agentAuthCommand(profile)} --check\``;
    throw rethrown(e, (message) => `could not list models ${via}: ${message}; ${hint}`);
  }
  const { identity } = listing;
  const agent = harnessFor(harness);
  const callable = agent.callable(listing.catalog);
  // The listing names this identity on a sibling-only row too when its bare id is ours (a twin).
  const own = new Set(parseModelList(listing.catalog).map((entry) => entry.id));
  const models = listing.models.filter(
    (row) => (own.has(row.id) || row.unlisted === true) && callable(row.id),
  );
  const aliases = pickAliasesOver(listing.catalog, models);
  if (json) {
    console.log(JSON.stringify({ source: "direct", harness, identity, aliases, models }, null, 2));
    return;
  }

  if (models.length === 0) {
    // The pair the catalog was read under and the count it gave: Copilot keys the catalog on both.
    // The codex identity is the absence of the header, so the pair names no id for it.
    const family = userAgentFamily(harnessUserAgent(harness));
    const pair = identity === CODEX_IDENTITY_NAME ? "no integration id" : identity;
    consola.warn(
      `No models for ${agent.label} ${via}: ${own.size} listed under ${family} with ${pair}, none ${agent.label} can call.`,
    );
    return;
  }
  const mode = new CopilotEnvState().readProfileSlot(profile).mode ?? "none";
  printModelTable(
    [
      `${modelCount(models.length)} for ${agent.label} as ${identity}`,
      `read from ${MANAGED_MODE_DETAIL.direct}; profile mode: ${providerModeDetail(mode)}:`,
    ],
    models,
    aliases,
  );
}

/** `--proxy`: the running proxy's own catalog; refused while the proxy is down. */
export async function printProxyModels(profile: Profile, json: boolean): Promise<void> {
  const status = await proxyStatus(profile);
  if (!status.up) {
    const whose = profile === null ? "" : ` for profile '${profile}'`;
    throw new Error(
      `the local proxy${whose} is not running (run \`${agentStartCommand(profile)}\`)`,
    );
  }

  const { port } = status;
  const via =
    profile === null
      ? `via the local proxy (port ${port})`
      : `via profile '${profile}' local proxy (port ${port})`;
  let models: ModelListEntry[];
  let aliases: Record<string, string>;
  try {
    const admin = proxyAdmin(profile, port);
    models = parseModelList(await admin.getRawModels());
    // The daemon's live map, never a recomputation: what it resolves today, whatever the last
    // sync landed.
    aliases = listedAliases(await admin.getModelMappings(), models);
  } catch (e) {
    const check = profile === null ? "agent health" : `${agentStartCommand(profile)} --check`;
    throw rethrown(e, (message) => `could not list models ${via}: ${message}; check \`${check}\``);
  }
  if (json) {
    console.log(JSON.stringify({ source: "proxy", aliases, models }, null, 2));
    return;
  }

  if (models.length === 0) {
    consola.warn(`No models in the catalog ${via}.`);
    return;
  }
  printModelTable([`${modelCount(models.length)} ${via}:`], models, aliases);
}

/** The interactive pick, in a terminal: the view shows the rows, then the picker offers every
 *  identity at least one host accepted, plus auto, each labelled with the same verdicts the key
 *  showed. `codex` is never offered: it is not a pin (see INTEGRATION_ID_DOMAIN), auto yields it.
 *  With `harness` the pick is that harness's own, where `auto` is the profile's identity. */
export async function chooseIdentity(
  { profile, harness }: PinTarget,
  token: string,
): Promise<IdentityChoice> {
  const pinned = new CopilotEnvConfig().pinnedIntegrationId(profile);
  const page = await identityViewPage(profile, token, pinned);
  printView(page);
  const { view } = page;
  const offered = view.identities.filter(
    (identity) =>
      identity.name !== CODEX_IDENTITY_NAME &&
      identity.verdicts.some((verdict) => verdict?.kind === "accepted"),
  );
  const cell = (verdict: IdentityVerdict | undefined): string =>
    verdict === undefined ? "not probed" : verdictCell(verdict, paintFor(false));
  const verdicts = (identity: IdentityView["identities"][number]): string =>
    view.hosts
      .map(
        (host, i) =>
          `${hostLabel(host, { inUse: false, pinned: page.configuredHost !== null && i === 0 })} ${cell(identity.verdicts[i])}`,
      )
      .join(", ");

  // The row the harness sends by a pin of its own, apart from the profile's.
  const own = view.identities.find((identity) =>
    identity.harnesses.some((sender) => sender.id === harness && sender.pinned),
  );

  const held = harness === null ? pinned : (own?.name ?? null);
  const current = (name: string): string => (name === held ? " (current pin)" : "");
  const auto = harness === null ? "probe per credential" : "the profile's identity";
  const scope = harness === null ? "" : ` for ${harnessFor(harness).label}`;
  const value = await prompt(`Which Copilot client identity should be pinned${scope}?`, {
    type: "select",
    options: [
      { label: `auto - ${auto}${held === null ? " (current)" : ""}`, value: "auto" },
      ...offered.map((identity) => ({
        label: `${identity.name} - ${verdicts(identity)}${current(identity.name)}`,
        value: identity.name,
      })),
    ],
    cancel: "reject",
  });
  return parseIdentityChoice(String(value));
}

function noteIdentityApplies(): void {
  const hint = configKeyDef("identity")?.applyHint;
  if (hint !== undefined) logger.info(hint);
}

/** A host in a pin's survey: its label in the refusal and the narration, and its verdict for the
 *  pinned id. */
interface PinHost {
  label: string;
  verdict: IdentityVerdict | undefined;
}

/** A pin's survey, read once for the refusals and the narration. */
interface PinSurvey {
  /** Every surveyed host, the host in use among them as the configured column. */
  hosts: PinHost[];

  /** The host the pin's requests go to; undefined when the survey holds no column for it. */
  inUse: PinHost | undefined;

  /** The account's host could not be looked up (transient), so its column is missing. */
  designatedUnknown: boolean;

  /** A `host` literal is configured: the refusal names "the host in use", not auto's pick. */
  literal: boolean;
}

async function surveyPin(
  id: string,
  profile: Profile,
  token: string,
  harness: HarnessId | null,
): Promise<PinSurvey> {
  const configuredHost = new CopilotEnvConfig().copilotHost(profile);
  // The header set the write will bake: the harness's own (its User-Agent with the pin), else the
  // profile-wide one every harness without a pin sends.
  const userAgent = harness === null ? codexUserAgent() : harnessUserAgent(harness);
  // The host the pin's requests go to: the `host` literal, else the slot's stored host (what
  // every re-render bakes under the pin), else the pin's own selection (a slot never probed: the
  // next re-render probes and stores). Surveyed as the configured column, so it always has a
  // row whatever the account lookup answers.
  const inUseHost =
    configuredHost ??
    new CopilotEnvState().readProfileDirectPair(profile)?.host ??
    (
      await selectDirectIdentityAndHost(token, userAgent, {
        pinned: id,
        fixedHost: configuredHost,
        narrator: logger,
      })
    ).apiBase;
  const survey = await surveyIntegrationIdentities(token, pinnedIdentityCandidates(id, userAgent), {
    configuredHost: inUseHost,
  });
  const inUseIndex = survey.hosts.findIndex((h) => sameOrigin(h.apiBase, inUseHost));
  const hosts = survey.hosts.map((column, i) => ({
    // Under `auto` the selection's host rides in as the configured column; its label says so.
    label:
      configuredHost === null && column.role === "configured"
        ? `${new URL(column.apiBase).host} (in use for this identity)`
        : hostLabel(column, {
            inUse: configuredHost !== null && i === inUseIndex,
            pinned: configuredHost !== null && i === inUseIndex,
          }),
    verdict: column.verdicts[0]?.verdict,
  }));
  return {
    hosts,
    inUse: hosts[inUseIndex],
    designatedUnknown: survey.designatedUnknown,
    literal: configuredHost !== null,
  };
}

/** Refuses the pin when every surveyed host rejects it, or the host its requests go to does. */
function refuseRejectedPin(id: string, pin: PinSurvey): void {
  // "Every host" needs the account's host to be known: a transient lookup failure hides that
  // column, so the surveyed hosts' rejections alone cannot say so.
  if (!pin.designatedUnknown && pin.hosts.every((h) => h.verdict?.kind === "rejected")) {
    throw new Error(
      [
        `every host rejects this credential under \`${id}\`; not pinned:`,
        ...pin.hosts.map(
          (h) => `  - ${h.label}: ${h.verdict?.kind === "rejected" ? h.verdict.detail : ""}`,
        ),
      ].join("\n"),
    );
  }
  // The host in use decides alone: acceptance elsewhere cannot carry a pin its requests never reach.
  const { inUse } = pin;
  if (inUse?.verdict?.kind === "rejected") {
    const why = pin.literal ? "the host in use" : "the host auto selects for this identity";
    throw new Error(
      `${inUse.label} rejects this credential under \`${id}\`; not pinned, every request ` +
        `goes to ${why}: ${inUse.verdict.detail}`,
    );
  }
}

/** Says what carries the pin (the hosts accepting it, else nothing: unverified) beside every
 *  verdict that is not an acceptance. */
function narratePinGround(id: string, pin: PinSurvey): void {
  const accepted = pin.hosts.filter((h) => h.verdict?.kind === "accepted").map((h) => h.label);
  const ground =
    accepted.length === 0
      ? "pinning unverified"
      : `pinning on ${accepted.join(" and ")} accepting it`;
  if (pin.designatedUnknown) {
    logger.warn(`The account's designated host could not be looked up (transient); ${ground}.`);
  }
  for (const h of pin.hosts) {
    if (h.verdict === undefined || h.verdict.kind === "accepted") continue;
    const outcome = h.verdict.kind === "rejected" ? "rejects" : "could not verify";
    logger.warn(`${h.label}: ${outcome} \`${id}\` (${h.verdict.detail}); ${ground}.`);
  }
}

/** A request's pin as a refusal words it: the menu's is the placeholder, nothing being picked yet. */
function requestedValue(request: IdentityRequest): string {
  if (request.kind === "pin") return request.id;
  return request.kind === "auto" ? "auto" : "<id|auto>";
}

/** The per-harness form, pin or `auto`, on a profile that is not Direct: the proxy sends one
 *  identity for every client, and a profile not yet wired has nothing to bake it into. Decided
 *  once, before any survey, menu, or write (pinTarget); the readers never ask the mode (a proxy
 *  write drops the map in the store). */
function refuseHarnessFormOffDirect(
  profile: Profile,
  harness: HarnessId,
  request: IdentityRequest,
): void {
  const mode = new CopilotEnvState().readProfileSlot(profile).mode;
  if (mode === "direct") return;
  const label = harnessFor(harness).label;
  const value = requestedValue(request);
  const why =
    mode === "proxy"
      ? "is wired to the proxy, which sends one identity for every client"
      : "has no Direct wiring yet";
  throw new ScannableError({
    headline: `${label}'s identity cannot differ from the profile's: ${profileLabel(profile)} ${why}.`,
    evidence: [
      `\`${value}\` for ${label} alone is Direct's: each Direct harness sends its own headers`,
    ],
    lead: "Fix:",
    actions: [
      ["agent profile <name> add --direct", `one profile per identity: a Direct one for ${label}`],
      [
        `agent profile <name> identity --set ${value}`,
        "its identity, every harness of that profile",
      ],
    ],
  });
}

/** The target `request` names for `profile`, judged here and nowhere else: a proxy profile hears
 *  the route for the per-harness form, not a rejection a survey adds. */
export function pinTarget(
  profile: Profile,
  harness: HarnessId | null,
  request: IdentityRequest,
): PinTarget {
  if (harness !== null) refuseHarnessFormOffDirect(profile, harness, request);
  return { profile, harness } as PinTarget;
}

/** The identity write, profile-wide or one harness's own, at its one owner (a harness form was
 *  judged Direct's before any survey, pinTarget). `auto --<harness>` drops the
 *  harness's pin, and the profile-wide forms take the per-harness pins with them, since every
 *  harness is to bake the profile's again. */
function storeIdentity(profile: Profile, harness: HarnessId | null, id: string | null): void {
  const state = new CopilotEnvState();
  if (harness === null) {
    // The same literal `agent profile set identity auto` stores; the store reads it as no pin.
    new CopilotEnvConfig().setProfile(profile, { identity: id ?? "auto" });
    state.clearHarnessIdentities(profile);
    return;
  }
  state.setHarnessIdentity(profile, harness, id);
}

/** The harnesses a pin's scope names: every managed one, or the one the flag named. */
function pinnedHarnesses(harness: HarnessId | null): Harness[] {
  return harness === null ? enabledHarnesses() : [harnessFor(harness)];
}

/** A pin that does not land is a stale rendering, so the targeted harnesses' Direct files are
 *  re-rendered now (the same re-render as `sync`, one harness alone under a flag) while the
 *  profile is Direct, its pair renders, and a credential resolves to bake. False otherwise: the
 *  proxy applies it at its next daemon start, an unrendered pair at its next landing (the hint says so). */
async function rerenderIdentity(
  profile: Profile,
  targets: readonly Harness[],
  token: string | null,
): Promise<boolean> {
  const mode = new CopilotEnvState().readProfileSlot(profile).mode;
  // No managed harness: nothing to re-render, so the pin waits for the next wiring (the hint).
  if (targets.length === 0) return false;
  if (token === null || mode !== "direct" || directPairIncomplete(profile)) return false;
  await resyncProfile(profile, targets);
  // A named re-render runs quiet (no discovery); this write is explicit, so each targeted
  // harness's derived surface (Claude Desktop's entry) is refreshed under the new identity.
  if (profile !== null) {
    for (const h of targets) await h.afterNamedSync?.(profile);
  }
  return true;
}

/** The `auto` confirmation's body: what the scope sends again, by how it forms its identity. A
 *  harness probing under its own User-Agent never sends the profile's, so `auto` returns it to
 *  that probe, run at each sync and never stored. */
function autoRestored(harness: HarnessId | null): string {
  if (harness === null)
    return "auto for every harness: the identity is probed per credential again";
  const label = harnessFor(harness).label;
  if (harnessIdentitySource(harness) === "own-user-agent") {
    return `auto for ${label}: resolved under its own User-Agent at each sync`;
  }
  return `the profile's for ${label} again`;
}

/** What the restore command in a pin's confirmation does, by how the scope forms its identity. */
function autoRestores(harness: HarnessId | null): string {
  if (harness === null) return "restores probing";
  if (harnessIdentitySource(harness) === "own-user-agent") {
    return "returns it to resolving under its own User-Agent at each sync";
  }
  return "returns it to the profile's";
}

/** What the write did, once it landed: the value and its scope, then the files re-rendered or the
 *  hint on when it applies. A dry run printed its plan instead. */
async function landIdentity(
  profile: Profile,
  harness: HarnessId | null,
  id: string | null,
  token: string | null,
): Promise<void> {
  storeIdentity(profile, harness, id);
  const targets = pinnedHarnesses(harness);
  const rendered = await rerenderIdentity(profile, targets, token);
  if (dryRunActive()) return;
  const scope = harness === null ? "every harness" : harnessFor(harness).label;
  const restore = `${configSetCommand("identity", "auto", profile)}${harness === null ? "" : ` --${harness}`}`;
  if (id === null) {
    logger.success(`identity = ${autoRestored(harness)}.`);
  } else {
    logger.success(
      `identity = ${id} for ${scope} (pinned; \`${restore}\` ${autoRestores(harness)}).`,
    );
  }
  if (rendered) {
    const labels = targets.map((h) => h.label);
    logger.info(`Re-rendered the Direct files of ${labels.join(", ")}.`);
    return;
  }
  noteIdentityApplies();
}

/** Pins `id` unless the host its requests would go to rejects it definitively (the `host`
 *  literal, else the slot's stored host, else what `auto` selects for it), or every surveyed host
 *  does. Otherwise the other hosts' verdicts are narrated, and with no acceptance at all (an
 *  unresolvable credential, every probe inconclusive, the account's host unknown) the pin lands
 *  unverified and says so. A harness pin is judged the same way: the host is the profile's. */
async function pinIdentity(
  id: string,
  profile: Profile,
  harness: HarnessId | null,
  credential: Credential,
): Promise<void> {
  const { token, reason } = credential.resolveWithReason();
  if (token === null) {
    logger.warn(`Pinning \`${id}\` unverified: ${reason}.`);
  } else {
    const pin = await surveyPin(id, profile, token, harness);
    refuseRejectedPin(id, pin);
    narratePinGround(id, pin);
  }
  await landIdentity(profile, harness, id, token);
}

/** `set identity <id|auto> [--<harness>]` and the chooser's pick: the pin, or the return to
 *  probing, for every harness or the one named. */
export async function runIdentity(
  { profile, harness }: PinTarget,
  choice: IdentityChoice,
): Promise<void> {
  switch (choice.kind) {
    case "auto":
      await landIdentity(profile, harness, null, new Credential(undefined, profile).resolve());
      return;
    case "pin":
      await pinIdentity(choice.id, profile, harness, new Credential(undefined, profile));
      return;
    default:
      assertNever(choice);
  }
}
