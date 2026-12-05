// `agent profile [<name>] identity` and `set identity <id|auto>`: the Copilot client identities a
// credential is accepted under, on the Direct and the proxy host. The survey's table, the
// interactive chooser, and the pin; the credential command (auth.ts) registers the verb, resolves
// the token, refuses a headless chooser, and dispatches here. The readings of a survey are
// src/copilot/integration_identity.ts's. Nothing here logs in.

import { Credential } from "../../copilot/auth/credential.ts";
import {
  COPILOT_CLI_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  directIdentity,
  type IdentityHostSurvey,
  type IdentitySurvey,
  type IdentityVerdict,
  INTEGRATION_ID_HEADER,
  identityCandidates,
  nextLandingPick,
  pinnedIdentityCandidates,
  readSlot,
  type SlotReading,
  sameOrigin,
  selectDirectIdentityAndHost,
  surveyedNames,
  surveyIntegrationIdentities,
  VSCODE_CHAT_INTEGRATION_ID,
  verdictOf,
  withExtraCandidates,
} from "../../copilot/integration_identity.ts";
import { codexUserAgent } from "../../harness/wiring/direct_user_agent.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { dryRunActive } from "../../lib/fs/facade.ts";
import { colorEnabled, paintFor, plainText } from "../../lib/terminal/ansi.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { prompt } from "../../lib/terminal/prompt.ts";
import { formatTable } from "../../lib/terminal/table.ts";
import { terminalWidth, wrapLine } from "../../lib/terminal/wrap.ts";
import { trackedDaemonAlive } from "../../proxy/daemon.ts";
import {
  CODEX_IDENTITY_NAME,
  configKeyDef,
  parseIntegrationIdPin,
} from "../../store/config_registry.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import { CopilotEnvState, type StoredDirectPair } from "../../store/env_state.ts";
import {
  agentAddCommand,
  agentStartCommand,
  agentStopCommand,
  type Profile,
} from "../../store/profile.ts";

// Narration to stderr; the table is the stdout.
const logger = createStderrLogger();

/** `auto` has its own variant so clearing the pin never depends on a credential resolving; `pin`
 *  carries a domain-validated id. */
export type IdentityChoice = { kind: "pin"; id: string } | { kind: "auto" };

export function parseIdentityChoice(raw: string): IdentityChoice {
  const id = parseIntegrationIdPin(raw);
  return id.toLowerCase() === "auto" ? { kind: "auto" } : { kind: "pin", id };
}

const IDENTITY_NOTES: Record<string, string> = {
  [CODEX_IDENTITY_NAME]: `the default: no ${INTEGRATION_ID_HEADER} header (auto only)`,
  [COPILOT_CLI_INTEGRATION_ID]: "GitHub Copilot CLI; accepts fine-grained PATs",
  [VSCODE_CHAT_INTEGRATION_ID]: "copilot-api's former default",
};

/** The survey's palette, `agent config`'s: bold header, cyan names, green accepted, yellow
 *  rejected, dim for the rest. Resolved once at the command edge (colorEnabled()), so a test can
 *  force it on. */
type SurveyPaint = ReturnType<typeof paintFor>;

/** The cell carries the verdict and a tag (status or "network error"); the full reason follows the
 *  table, so a 160-char rejection body never widens it. `mark` is `*` (in use) or `>` (the next
 *  landing's pick). */
function verdictCell(
  verdict: IdentityVerdict | undefined,
  mark: string,
  paint: SurveyPaint,
): string {
  const suffix = mark === "" ? "" : ` ${paint.green(mark)}`;
  if (verdict === undefined) return `${paint.dim("-")}${suffix}`;
  const tag = (detail: string): string =>
    detail.startsWith("network error") ? "network error" : (detail.split(" ")[0] ?? "");
  switch (verdict.kind) {
    case "accepted":
      return `${paint.green(
        `accepted${
          verdict.models === null
            ? ""
            : ` (${verdict.models} ${verdict.models === 1 ? "model" : "models"})`
        }`,
      )}${suffix}`;
    case "rejected":
      return `${paint.yellow(`rejected (${tag(verdict.detail)})`)}${suffix}`;
    case "inconclusive":
      return `${paint.dim(`unclear (${tag(verdict.detail)})`)}${suffix}`;
    default:
      return assertNever(verdict);
  }
}

/** Why a column is shown (and whether it is the host in use). The configured column is the `host`
 *  literal, or under `auto` the slot's stored host. */
function hostTags(column: IdentityHostSurvey, inUse: boolean, literal: boolean): string[] {
  const tags: string[] = [];
  if (column.role === "designated") tags.push("account");
  if (column.role === "configured") tags.push(literal ? "host" : "stored");
  if (inUse) tags.push("in use");
  return tags;
}

/** A column's header: the host, its tags in `paint`. A reason line, dim as a whole, passes none, so
 *  dim never nests in dim. */
function hostLabel(
  column: IdentityHostSurvey,
  inUse = false,
  literal = true,
  paint: (text: string) => string = plainText,
): string {
  const tags = hostTags(column, inUse, literal);
  const host = new URL(column.apiBase).host;
  return tags.length === 0 ? host : `${host} ${paint(`(${tags.join(", ")})`)}`;
}

export interface IdentityTableInput {
  /** Every row under the one header set every mode sends (directClientHeaders). */
  survey: IdentitySurvey;

  /** The `identity` key's literal, or null for `auto` (probing). */
  pinned: string | null;

  /** The `host` literal, or null for `auto`. */
  configuredHost: string | null;

  /** The slot's probed halves; a half undefined while never probed. */
  stored: StoredDirectPair;

  /** Where every request goes: the literal, else the stored host, else the generic host a first probe starts on. */
  hostInUse: string;

  /** What the slot decides for this credential, resolved once in surveyAndTable (SlotReading). */
  slot: SlotReading;

  /** A running daemon keeps the identity and host it launched with, so the mark is not what is sent now. */
  daemonRunning: boolean;

  /** Named in the notes' start, stop, and landing commands; null is the default profile. */
  profile: Profile;

  /** colorEnabled() at the command edge; plain off a TTY. */
  color: boolean;
}

/** One row per identity: the name, a verdict cell per host (the mark on the host in use), its
 *  note. `*` is the identity in use, `>` the next landing's pick while the slot is empty. */
function identityRows(
  input: IdentityTableInput,
  names: readonly string[],
  inUseColumn: IdentityHostSurvey | null,
  paint: SurveyPaint,
): string[][] {
  const { survey, slot } = input;
  const inUse = slot.kind === "in-use" ? slot.identity : null;
  const wouldPick = slot.kind === "empty" ? slot.wouldPick : null;
  const mark = (column: IdentityHostSurvey, name: string): string => {
    if (column !== inUseColumn) return "";
    if (inUse === name) return "*";
    return wouldPick === name ? ">" : "";
  };
  return names.map((name) => [
    paint.cyan(name),
    ...survey.hosts.map((c) => verdictCell(verdictOf(c, name), mark(c, name), paint)),
    IDENTITY_NOTES[name] ?? "",
  ]);
}

/** Every rejection behind a rendered cell, dim and wrapped, after the table. */
function rejectionLines(
  input: IdentityTableInput,
  names: readonly string[],
  paint: SurveyPaint,
  width: number | null,
): string[] {
  const literal = input.configuredHost !== null;
  return names.flatMap((name) =>
    input.survey.hosts.flatMap((c) => {
      const verdict = verdictOf(c, name);
      if (verdict === undefined || verdict.kind === "accepted") return [];
      const reason = `${name} on ${hostLabel(c, false, literal)}: ${verdict.detail}`;
      return wrapLine(paint.dim(reason), width, "  ", "    ");
    }),
  );
}

/** The slot's note: what the next landing stores while a half is missing, or the probed identity
 *  a pin overlays; null when the slot and the pin agree. */
function slotNote(input: IdentityTableInput): string | null {
  const { slot, pinned, stored, profile } = input;
  const start = agentStartCommand(profile);
  const landing = `\`${agentAddCommand(profile)}${profile === null ? "" : " --direct"}\``;
  if (slot.kind === "empty") {
    return (
      `Nothing stored yet for this profile: run ${landing} (or \`${start}\`) once; ` +
      "it probes on the host in use and stores the identity and host it lands on."
    );
  }
  if (slot.kind === "half") {
    return (
      `The ${slot.missing} is not stored yet for this profile: run ${landing} (or ` +
      `\`${start}\`) once; it probes and stores what it lands on.`
    );
  }
  if (pinned === null || stored.integrationId === undefined) return null;
  const probed = stored.integrationId ?? CODEX_IDENTITY_NAME;
  if (pinned === probed) return null;
  return (
    `Slot: the probed identity is ${probed}; the pin ` +
    `overlays it at every re-render and daemon start.`
  );
}

/** The notes under the table: the account's host when its lookup failed, the slot's own, and a
 *  daemon that still sends what it launched with. */
function tableNotes(input: IdentityTableInput): string[] {
  const notes: string[] = [];
  if (input.survey.designatedUnknown) {
    notes.push(
      "Host: the account's designated host could not be looked up (transient); only the hosts " +
        "above were surveyed.",
    );
  }
  const slot = slotNote(input);
  if (slot !== null) notes.push(slot);
  if (input.daemonRunning) {
    const start = agentStartCommand(input.profile);
    const restart = `\`${agentStopCommand(input.profile)}\`, then \`${start}\``;
    notes.push(
      "Proxy: a daemon is running and keeps the identity and host it launched with; restart it " +
        `to apply a change: ${restart}.`,
    );
  }
  return notes;
}

/** One column per host, one row per identity. `*` marks the one identity in use, on the host in
 *  use, or `>` the next landing's pick while the slot is empty; the notes name what would move it. */
export function identityTableLines(input: IdentityTableInput): string[] {
  const width = terminalWidth();
  const paint = paintFor(input.color);
  const { survey, pinned, configuredHost, hostInUse, slot } = input;
  const wouldPick = slot.kind === "empty" ? slot.wouldPick : null;
  const inUseColumn = survey.hosts.find((h) => sameOrigin(h.apiBase, hostInUse)) ?? null;
  const names = surveyedNames(survey);
  const inUseHost = new URL(hostInUse).host;
  const legend =
    "* = in use: the pin, else the slot's probed identity; what every Direct " +
    "re-render bakes and a daemon launch sends, on the host in use" +
    (wouldPick === null ? "" : "; > = would be picked by the next landing (nothing stored yet)");
  return [
    ...wrapLine(
      pinned === null ? "identity: auto" : `identity: pinned to ${pinned}`,
      width,
      "",
      "  ",
    ),
    ...wrapLine(
      configuredHost === null ? `host: auto (${inUseHost} in use)` : `host: ${configuredHost}`,
      width,
      "",
      "  ",
    ),
    ...wrapLine(paint.dim(legend), width, "", "  "),
    ...formatTable(identityRows(input, names, inUseColumn, paint), {
      header: [
        paint.bold("identity"),
        ...survey.hosts.map((c) =>
          hostLabel(c, c === inUseColumn, configuredHost !== null, paint.dim),
        ),
        "note",
      ],
      wrap: [false, ...survey.hosts.map(() => false), true],
      indent: "",
      width,
      color: input.color,
    }),
    ...tableNotes(input).flatMap((note) => wrapLine(paint.dim(note), width, "", "  ")),
    ...rejectionLines(input, names, paint, width),
  ];
}

async function surveyAndTable(
  profile: Profile,
  token: string,
  pinned: string | null,
): Promise<IdentitySurvey> {
  const userAgent = codexUserAgent();
  const configuredHost = new CopilotEnvConfig().copilotHost(profile);
  // The survey itself never probes to select and never writes: a slot with no pair reads as none,
  // and the landing that probes stores it.
  const stored = new CopilotEnvState().readProfileDirectPair(profile);
  const hostInUse = configuredHost ?? stored.host ?? DEFAULT_COPILOT_API_BASE;
  // Rows: the candidates in the one header set every mode sends, plus the pin and the stored
  // identity when they are not candidates (a pin lands them there), so the row the mark lands on
  // always carries a probed verdict.
  const rows = withExtraCandidates(
    identityCandidates(userAgent),
    [
      pinned,
      stored.integrationId === undefined ? null : (stored.integrationId ?? CODEX_IDENTITY_NAME),
    ],
    (id) => directIdentity(userAgent, id),
  );
  const survey = await surveyIntegrationIdentities(token, rows, { configuredHost: hostInUse });
  const wouldPick = nextLandingPick(survey, hostInUse, identityCandidates(userAgent));
  const slot = readSlot(pinned, stored, configuredHost, wouldPick);
  for (const line of identityTableLines({
    survey,
    pinned,
    configuredHost,
    stored,
    hostInUse,
    slot,
    daemonRunning: trackedDaemonAlive(profile),
    profile,
    color: colorEnabled(),
  })) {
    console.log(line);
  }
  return survey;
}

/** `agent profile [<name>] identity`: the survey of `token`, as a table; a read, never a write. */
export async function runIdentities(profile: Profile, token: string): Promise<void> {
  await surveyAndTable(profile, token, new CopilotEnvConfig().pinnedIntegrationId(profile));
}

/** The interactive pick, in a terminal: the survey shows the rows, then the picker offers every
 *  identity at least one host accepted, plus auto, each labelled with the same verdicts the table
 *  showed. `codex` is never offered: it is not a pin (see INTEGRATION_ID_DOMAIN), auto yields it. */
export async function chooseIdentity(profile: Profile, token: string): Promise<IdentityChoice> {
  const pinned = new CopilotEnvConfig().pinnedIntegrationId(profile);
  const survey = await surveyAndTable(profile, token, pinned);
  const names = surveyedNames(survey).filter(
    (name) =>
      name !== CODEX_IDENTITY_NAME &&
      survey.hosts.some((c) => verdictOf(c, name)?.kind === "accepted"),
  );
  const cell = (column: IdentityHostSurvey, name: string): string => {
    const verdict = verdictOf(column, name);
    return verdict === undefined ? "not probed" : verdictCell(verdict, "", paintFor(false));
  };
  const current = (name: string): string => (name === pinned ? " (current pin)" : "");
  const value = await prompt("Which Copilot client identity should be pinned?", {
    type: "select",
    options: [
      {
        label: `auto - probe per credential${pinned === null ? " (current)" : ""}`,
        value: "auto",
      },
      ...names.map((name) => ({
        label: `${name} - ${survey.hosts
          .map((c) => `${hostLabel(c)} ${cell(c, name)}`)
          .join(", ")}${current(name)}`,
        value: name,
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

async function surveyPin(id: string, profile: Profile, token: string): Promise<PinSurvey> {
  const configuredHost = new CopilotEnvConfig().copilotHost(profile);
  // The host the pin's requests go to: the `host` literal, else the slot's stored host (what
  // every re-render bakes under the pin), else the pin's own selection (a slot never probed: the
  // next re-render probes and stores). Surveyed as the configured column, so it always has a
  // row whatever the account lookup answers.
  const inUseHost =
    configuredHost ??
    new CopilotEnvState().readProfileDirectPair(profile)?.host ??
    (
      await selectDirectIdentityAndHost(token, codexUserAgent(), {
        pinned: id,
        fixedHost: configuredHost,
        narrator: logger,
      })
    ).apiBase;
  const survey = await surveyIntegrationIdentities(
    token,
    pinnedIdentityCandidates(id, codexUserAgent()),
    { configuredHost: inUseHost },
  );
  const inUseIndex = survey.hosts.findIndex((h) => sameOrigin(h.apiBase, inUseHost));
  const hosts = survey.hosts.map((column, i) => ({
    // Under `auto` the selection's host rides in as the configured column; its label says so.
    label:
      configuredHost === null && column.role === "configured"
        ? `${new URL(column.apiBase).host} (in use for this identity)`
        : hostLabel(column, configuredHost !== null && i === inUseIndex),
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

/** Pins `id` unless the host its requests would go to rejects it definitively (the `host`
 *  literal, else the slot's stored host, else what `auto` selects for it), or every surveyed host
 *  does. Otherwise the other hosts' verdicts are narrated, and with no acceptance at all (an
 *  unresolvable credential, every probe inconclusive, the account's host unknown) the pin lands
 *  unverified and says so. */
async function pinIdentity(id: string, profile: Profile, credential: Credential): Promise<void> {
  const { token, reason } = credential.resolveWithReason();
  if (token === null) {
    logger.warn(`Pinning \`${id}\` unverified: ${reason}.`);
  } else {
    const pin = await surveyPin(id, profile, token);
    refuseRejectedPin(id, pin);
    narratePinGround(id, pin);
  }
  new CopilotEnvConfig().setProfile(profile, { identity: id });
  if (dryRunActive()) return;
  logger.success(
    `identity = ${id} (pinned; \`${configSetCommand(
      "identity",
      "auto",
      profile,
    )}\` restores probing).`,
  );
  noteIdentityApplies();
}

/** `set identity <id|auto>` and the chooser's pick: the pin, or the return to probing. */
export async function runIdentity(profile: Profile, choice: IdentityChoice): Promise<void> {
  switch (choice.kind) {
    case "auto":
      // The same literal `agent profile set identity auto` stores; the store reads it as no pin.
      new CopilotEnvConfig().setProfile(profile, { identity: "auto" });
      // A dry run prints the plan in the landing's place.
      if (dryRunActive()) return;
      logger.success("identity = auto: the identity is probed per credential again.");
      noteIdentityApplies();
      return;
    case "pin":
      await pinIdentity(choice.id, profile, new Credential(undefined, profile));
      return;
    default:
      assertNever(choice);
  }
}
