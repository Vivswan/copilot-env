// The lines of `agent profile [<name>] identity` and its `models` alias: the key (one row per
// identity: its slot letter, a cell per harness, its verdict on each host, the hosts as its
// column headers), the notes, then the model rows with a slot group per host. The data is
// src/harness/identity_view.ts's; the rows are model_table.ts's.

import {
  COPILOT_CLI_INTEGRATION_ID,
  COPILOT_SANDBOX_INTEGRATION_ID,
  type IdentityVerdict,
  type SlotReading,
  type SurveyHostRole,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../copilot/integration_identity.ts";
import { HARNESS_IDS, type HarnessId } from "../../harness/harness.ts";
import type {
  IdentityView,
  Listing,
  ViewIdentity,
  ViewModel,
} from "../../harness/identity_view.ts";
import { MANAGED_MODE_DETAIL } from "../../harness/provider_mode.ts";
import { harnessFor } from "../../harness/registry.ts";
import { harnessIdentitySource } from "../../harness/wiring/direct_user_agent.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { paintFor, plainText } from "../../lib/terminal/ansi.ts";
import { formatTable } from "../../lib/terminal/table.ts";
import { terminalWidth, wrapLine } from "../../lib/terminal/wrap.ts";
import { CODEX_IDENTITY_NAME } from "../../store/config_registry.ts";
import type { ProfileMode, StoredDirectPair } from "../../store/env_state.ts";
import {
  agentAddCommand,
  agentStartCommand,
  agentStopCommand,
  type Profile,
} from "../../store/profile.ts";
import { modelCount, modelTableLines } from "./model_table.ts";

/** The slot letter of each known identity; an identity outside the table takes a CUSTOM_LETTERS one. */
const IDENTITY_LETTERS = new Map([
  [CODEX_IDENTITY_NAME, "c"],
  [COPILOT_CLI_INTEGRATION_ID, "d"],
  [COPILOT_SANDBOX_INTEGRATION_ID, "s"],
  [VSCODE_CHAT_INTEGRATION_ID, "v"],
]);

/** One slot letter per identity outside IDENTITY_LETTERS, in row order: five at most (the pin, the stored id, a pin per harness). */
const CUSTOM_LETTERS = "pqrtuwxyz";

/** A slot whose identity's catalog does not list the row. */
const ABSENT_SLOT = ".";

/** A slot whose identity's catalog never answered: unknown, not absent. */
const UNANSWERED_SLOT = "?";

/** Harness labels as one English list (`Claude, Codex, and Antigravity`), for a note. */
const LABEL_LIST = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/** The view's palette, `agent config`'s: bold header, cyan names, green for what is in use or
 *  accepted, yellow for a rejection or a host that differs, dim for the rest. Resolved once at
 *  the command edge (colorEnabled()), so a test can force it on. */
type ViewPaint = ReturnType<typeof paintFor>;

/** What a harness that resolves its identity under its own User-Agent sends on this credential
 *  (resolveHarnessDirectWiring, the writer's probe, on the host in use), as the view states it. */
export type OwnIdentity =
  /** A conclusive probe accepted `name`: the harness sits under it as `auto`. */
  | { kind: "accepted"; name: string }
  /** No candidate answered definitively: its rendering keeps an id the view cannot know, so the harness sits under none. */
  | { kind: "unverified" }
  /** Every candidate refused: the harness sends none; `reason` is the resolver's one line, the proxy as the route. */
  | { kind: "none"; reason: string };

/** Everything one view prints, resolved once where the survey is read. */
export interface IdentityViewPage {
  /** The identities, hosts, and models. */
  view: IdentityView;

  /** What each harness probing under its own User-Agent sends (OwnIdentity); absent while the slot is not in use, off Direct, or under its own pin. */
  own: Partial<Record<HarnessId, OwnIdentity>>;

  /** The profile's recorded mode: on the proxy every harness follows the profile (followsProfile); null while none is wired. */
  mode: ProfileMode | null;

  /** The `identity` key's literal, or null for `auto` (probing). */
  pinned: string | null;

  /** The `host` literal, or null for `auto`. */
  configuredHost: string | null;

  /** The slot's probed halves; a half undefined while never probed. */
  stored: StoredDirectPair;

  /** What the slot decides for this credential (readSlot). */
  slot: SlotReading;

  /** The account's host could not be looked up, so its column is missing, not "the same". */
  designatedUnknown: boolean;

  /** A running daemon keeps the identity and host it launched with. */
  daemonRunning: boolean;

  /** Named in the notes' start, stop, and landing commands; null is the default profile. */
  profile: Profile;

  /** colorEnabled() at the command edge; plain off a TTY. */
  color: boolean;
}

/** What a host's label says beyond its role: whether it is the host in use, and whether the `host`
 *  literal names it. A caller that drops `in use` (a reason line) still says `pinned`. */
interface HostMarks {
  inUse: boolean;
  pinned: boolean;
}

/** Why a host is surveyed. An unpinned host in the configured role is the slot's stored one. */
function hostTags(role: SurveyHostRole, marks: HostMarks): string[] {
  const tags: string[] = [];
  if (role === "designated") tags.push("account");
  if (role === "configured" && !marks.pinned) tags.push("stored");
  if (marks.pinned) tags.push("pinned");
  if (marks.inUse) tags.push("in use");
  return tags;
}

/** A host's name with its tags in `paint`. A reason line, dim as a whole, passes none, so dim
 *  never nests in dim. */
export function hostLabel(
  host: { apiBase: string; role: SurveyHostRole },
  marks: HostMarks,
  paint: (text: string) => string = plainText,
): string {
  const tags = hostTags(host.role, marks);
  const name = new URL(host.apiBase).host;
  return tags.length === 0 ? name : `${name} ${paint(`(${tags.join(", ")})`)}`;
}

/** A verdict as a cell: the catalog's size, or the verdict and a tag (status or "network error").
 *  The full reason follows the key, so a 160-char rejection body never widens it. */
export function verdictCell(verdict: IdentityVerdict | undefined, paint: ViewPaint): string {
  if (verdict === undefined) return paint.dim("-");
  const tag = (detail: string): string =>
    detail.startsWith("network error") ? "network error" : (detail.split(" ")[0] ?? "");
  switch (verdict.kind) {
    case "accepted": {
      const count = verdict.models?.length;
      if (count === undefined) return paint.green("accepted");
      return paint.green(modelCount(count));
    }
    case "rejected":
      return paint.yellow(`rejected (${tag(verdict.detail)})`);
    case "inconclusive":
      return paint.dim(`unclear (${tag(verdict.detail)})`);
    default:
      return assertNever(verdict);
  }
}

/** Whether two hosts disagree on one slot: both catalogs answered, and one alone lists the model.
 *  An unanswered catalog is no disagreement. */
function slotDiffers(here: Listing, there: Listing): boolean {
  return here !== "unknown" && there !== "unknown" && here !== there;
}

/** Whether a host and the host in use disagree on a row, in any slot. */
function differs(model: ViewModel, host: number): boolean {
  const there = model.listings[host] ?? [];
  return model.listings[0].some((here, identity) =>
    slotDiffers(here, there[identity] ?? "unknown"),
  );
}

/** The hosts whose slot group shows: the host in use, then each host some row differs on. */
function shownHosts(view: IdentityView): number[] {
  return view.hosts
    .map((_, host) => host)
    .filter((host) => host === 0 || view.models.some((model) => differs(model, host)));
}

function slotChar(listing: Listing, letter: string): string {
  if (listing === "listed") return letter;
  return listing === "absent" ? ABSENT_SLOT : UNANSWERED_SLOT;
}

/** What paints the slots: each identity's letter, and whether a harness sends it. */
interface SlotKey {
  /** One character per identity, in row order. */
  letters: string;

  /** Per identity; green marks a slot a harness can use. */
  sent: boolean[];

  /** The harnesses some identity's row names as a sender. */
  senders: ReadonlySet<HarnessId>;

  /** Every harness's identity is known (sent, or none): only then is an unsent slot dim, or a row unrunnable. */
  complete: boolean;
}

function slotKey(page: IdentityViewPage): SlotKey {
  const { view, own } = page;
  const sent = view.identities.map((identity) => identity.harnesses.length > 0);
  const senders = new Set(
    view.identities.flatMap((identity) => identity.harnesses.map((harness) => harness.id)),
  );
  const custom = view.identities
    .map((identity) => identity.name)
    .filter((name) => !IDENTITY_LETTERS.has(name));
  const customLetter = (name: string): string =>
    CUSTOM_LETTERS.charAt(custom.indexOf(name) % CUSTOM_LETTERS.length);
  return {
    letters: view.identities
      .map((identity) => IDENTITY_LETTERS.get(identity.name) ?? customLetter(identity.name))
      .join(""),
    sent,
    senders,
    complete: HARNESS_IDS.every((id) => senders.has(id) || own[id]?.kind === "none"),
  };
}

/** The host in use's group: one character per identity, its letter where its catalog lists the
 *  row. Green is an identity a harness sends; dim is one nobody sends, once every harness's
 *  identity is known. */
function inUseGroup(model: ViewModel, key: SlotKey, paint: ViewPaint): string {
  return model.listings[0]
    .map((listing, identity) => {
      const char = slotChar(listing, key.letters.charAt(identity));
      if (listing !== "listed") return paint.dim(char);
      if (key.sent[identity]) return paint.green(char);
      return key.complete ? paint.dim(char) : char;
    })
    .join("");
}

/** Another host's group, shown only on a row it differs on: yellow is the slot that differs. */
function otherGroup(model: ViewModel, host: number, key: SlotKey, paint: ViewPaint): string {
  if (!differs(model, host)) return "";
  const here = model.listings[0];
  return (model.listings[host] ?? [])
    .map((listing, identity) => {
      const char = slotChar(listing, key.letters.charAt(identity));
      const changed = slotDiffers(here[identity] ?? "unknown", listing);
      return changed ? paint.yellow(char) : paint.dim(char);
    })
    .join("");
}

/** The model rows under their count; nothing when no catalog answered. */
function modelLines(page: IdentityViewPage, paint: ViewPaint, width: number | null): string[] {
  const { view, color } = page;
  if (view.models.length === 0) return [];
  const key = slotKey(page);
  const hosts = shownHosts(view);
  // Known absence only: an identity a harness sends whose catalog gave no answer may list it, and
  // a harness whose identity is not known yet may send one that does.
  const unrunnable = (model: ViewModel): boolean =>
    key.complete && model.listings[0].every((listing, i) => !key.sent[i] || listing === "absent");

  return [
    ...wrapLine(`${modelCount(view.models.length)} via ${MANAGED_MODE_DETAIL.direct}:`, width),
    ...modelTableLines(view.models, {
      slots: {
        // The digits are the key's host columns.
        header: hosts.map((host) => String(host + 1)),
        cells: (model) =>
          hosts.map((host) =>
            host === 0 ? inUseGroup(model, key, paint) : otherGroup(model, host, key, paint),
          ),
      },
      unrunnable,
      width,
      color,
    }),
  ];
}

/** Whether `harness` follows the profile's identity (its pin, the landing's pick) in this view: a
 *  harness reading the slot always; one probing under its own User-Agent on the proxy alone,
 *  where the daemon sends one identity for every client. On Direct it sits where a conclusive
 *  probe put it or nowhere, and with no mode recorded nothing is claimed for it. */
function followsProfile(page: IdentityViewPage, harness: HarnessId): boolean {
  return harnessIdentitySource(harness) === "slot" || page.mode === "proxy";
}

/** A harness's cell on an identity's row: `pinned` when a pin puts it there (its own, or the
 *  profile's for a harness following the profile), `auto` when a probe did, `next` on the
 *  identity the next landing would select for a follower while nothing is stored (a harness some
 *  row already names takes no pick), `-` otherwise. */
function harnessCell(
  identity: ViewIdentity,
  harness: HarnessId,
  page: IdentityViewPage,
  key: SlotKey,
  paint: ViewPaint,
): string {
  const sender = identity.harnesses.find((sent) => sent.id === harness);
  const follows = followsProfile(page, harness);
  if (sender !== undefined) {
    if (sender.pinned || (follows && page.pinned === identity.name)) return paint.green("pinned");
    return paint.green("auto");
  }
  if (!follows) return paint.dim("-");
  // The profile's pin with no host stored yet: a harness following the profile will send it.
  if (page.pinned === identity.name && !key.senders.has(harness)) return paint.green("pinned");
  const { slot } = page;
  const picks = slot.kind === "empty" && slot.wouldPick === identity.name;
  return picks && !key.senders.has(harness) ? "next" : paint.dim("-");
}

/** One row per identity: its slot letter, its name, a cell per harness, and a verdict per host.
 *  A host column is headed by its name, with the number its slot group carries and its tags in
 *  brackets. */
function keyLines(page: IdentityViewPage, paint: ViewPaint, width: number | null): string[] {
  const { view, configuredHost, color } = page;
  const key = slotKey(page);
  const letterCell = (identity: number): string => {
    const letter = key.letters.charAt(identity);
    if (key.sent[identity]) return paint.green(letter);
    return key.complete ? paint.dim(letter) : letter;
  };

  const rows = view.identities.map((identity, i) => [
    letterCell(i),
    paint.cyan(identity.name),
    ...HARNESS_IDS.map((harness) => harnessCell(identity, harness, page, key, paint)),
    ...identity.verdicts.map((verdict) => verdictCell(verdict, paint)),
  ]);
  const hostHeader = (host: IdentityView["hosts"][number], i: number): string => {
    const marks = { inUse: i === 0, pinned: configuredHost !== null && i === 0 };
    const tags = [String(i + 1), ...hostTags(host.role, marks)];
    // No-break spaces inside the bracket, so a narrow header breaks between the name and it.
    return `${new URL(host.apiBase).host} (${tags.join(",\u00a0").replaceAll(" ", "\u00a0")})`;
  };
  return formatTable(rows, {
    header: [
      "",
      "identity",
      ...HARNESS_IDS.map((harness) => harnessFor(harness).label),
      ...view.hosts.map(hostHeader),
    ],
    // A host column wraps, so its header can break between the name and the bracket.
    wrap: [false, false, ...HARNESS_IDS.map(() => false), ...view.hosts.map(() => true)],
    indent: "",
    width,
    color,
  });
}

/** The slot's note: what the next landing stores while a half is missing, or the probed identity
 *  a pin overlays; null when the slot and the pin agree. */
function slotNote(page: IdentityViewPage): string | null {
  const { slot, pinned, stored, profile } = page;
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

/** Why no harness sends the profile's pin, as each harness stands: the harnesses carrying a pin
 *  of their own, grouped by it in the key's row order, then each harness probing under its own
 *  User-Agent by what its probe found. */
function unsentPinReasons(page: IdentityViewPage): string[] {
  const { view, own } = page;
  const pins = view.identities.flatMap((identity) => {
    const labels = identity.harnesses
      .filter((sender) => sender.pinned)
      .map((sender) => harnessFor(sender.id).label);
    if (labels.length === 0) return [];
    const verb = labels.length === 1 ? "is" : "are";
    return [`${LABEL_LIST.format(labels)} ${verb} pinned to ${identity.name}`];
  });
  const probes = HARNESS_IDS.flatMap((harness) => {
    const state = own[harness];
    if (state === undefined) return [];
    const label = harnessFor(harness).label;
    if (state.kind === "accepted") {
      return [`${label} resolved ${state.name} under its own User-Agent`];
    }
    return [state.kind === "none" ? `${label} sends none` : `${label}'s identity is not verified`];
  });
  return [...pins, ...probes];
}

/** The profile's `identity` pin when no cell can show it: every harness following the profile
 *  sends some identity, and no harness at all the pinned one, so each follower carries a pin of
 *  its own and a harness probing on its own stands elsewhere (unsentPinReasons names them). A
 *  harness whose own probe landed on the pinned row reads `auto` there, and the row is not empty,
 *  so nothing is said. */
function unsentProfilePin(page: IdentityViewPage): string | null {
  const { pinned, view } = page;
  if (pinned === null) return null;
  const { senders } = slotKey(page);
  const sent = view.identities.some(
    (identity) => identity.name === pinned && identity.harnesses.length > 0,
  );
  const followers = HARNESS_IDS.filter((id) => followsProfile(page, id));
  if (sent || !followers.every((id) => senders.has(id))) return null;
  const reasons = unsentPinReasons(page).join("; ");
  return `The profile's identity is pinned to ${pinned}, and no harness sends it: ${reasons}.`;
}

/** What a harness probing under its own User-Agent has to say when no cell can: that Copilot
 *  could not verify its id, which its rendering keeps (health's words), or that it sends none,
 *  the proxy named as the route (the resolver's one line). */
function ownIdentityNotes(page: IdentityViewPage): string[] {
  return HARNESS_IDS.flatMap((harness) => {
    const own = page.own[harness];
    if (own === undefined || own.kind === "accepted") return [];
    const label = harnessFor(harness).label;
    if (own.kind === "none") return [`${label} sends none: ${own.reason}.`];
    return [`${label}: not verified (Copilot unreachable); its rendering keeps the last id.`];
  });
}

/** The notes under the key: the account's host when its lookup failed, the slot's own, what a
 *  harness's own probe left to say, a profile pin no harness sends, and a daemon that still sends
 *  what it launched with. */
function notes(page: IdentityViewPage): string[] {
  const lines: string[] = [];
  if (page.designatedUnknown) {
    lines.push(
      "Host: the account's designated host could not be looked up (transient); only the hosts " +
        "above were surveyed.",
    );
  }
  const slot = slotNote(page);
  if (slot !== null) lines.push(slot);
  lines.push(...ownIdentityNotes(page));
  const unsent = unsentProfilePin(page);
  if (unsent !== null) lines.push(unsent);
  if (page.daemonRunning) {
    const start = agentStartCommand(page.profile);
    const restart = `\`${agentStopCommand(page.profile)}\`, then \`${start}\``;
    lines.push(
      "Proxy: a daemon is running and keeps the identity and host it launched with; restart it " +
        `to apply a change: ${restart}.`,
    );
  }
  return lines;
}

/** The reason behind every key cell that is not an acceptance (a rejection, an unclear answer),
 *  dim and wrapped, after the notes. */
function verdictReasonLines(
  page: IdentityViewPage,
  paint: ViewPaint,
  width: number | null,
): string[] {
  const literal = page.configuredHost !== null;
  return page.view.identities.flatMap((identity) =>
    page.view.hosts.flatMap((host, i) => {
      const verdict = identity.verdicts[i];
      if (verdict === undefined || verdict.kind === "accepted") return [];
      const marks = { inUse: false, pinned: literal && i === 0 };
      const reason = `${identity.name} on ${hostLabel(host, marks)}: ${verdict.detail}`;
      return wrapLine(paint.dim(reason), width, "  ", "    ");
    }),
  );
}

/** The pin's command under the key: what a reader does next with it. */
function switchHint(profile: Profile): string {
  const command = profile === null ? "agent identity" : `agent profile ${profile} identity`;
  return `To switch: ${command} --set <id>`;
}

/** The key with its hint and notes, then the model rows. A row's first slot group is the host in use; a
 *  later group shows only where its host differs. */
export function identityViewLines(page: IdentityViewPage): string[] {
  const width = terminalWidth();
  const paint = paintFor(page.color);
  const models = modelLines(page, paint, width);
  return [
    ...keyLines(page, paint, width),
    ...wrapLine(switchHint(page.profile), width, "", "  "),
    ...notes(page).flatMap((note) => wrapLine(paint.dim(note), width, "", "  ")),
    ...verdictReasonLines(page, paint, width),
    ...(models.length === 0 ? [] : ["", ...models]),
  ];
}

/** A verdict for `--json`: the catalog's size in place of its rows, null while not probed. */
function verdictJson(verdict: IdentityVerdict | undefined): unknown {
  if (verdict === undefined) return null;
  return verdict.kind === "accepted"
    ? { kind: "accepted", models: verdict.models?.length ?? null }
    : verdict;
}

/** The harnesses sending no identity on this credential, each with the resolver's reason. */
function sendsNoneJson(own: IdentityViewPage["own"]): Record<string, string> {
  return Object.fromEntries(
    HARNESS_IDS.flatMap((id) => {
      const probed = own[id];
      return probed?.kind === "none" ? [[id, probed.reason]] : [];
    }),
  );
}

/** The view for `--json`: each identity's harnesses and its verdict per host, the harnesses whose
 *  own probe verified no id and the ones sending none (with the reason), and each model's
 *  identities per host, all in `hosts` order; the first host is the host in use. */
export function identityViewJson(page: IdentityViewPage): unknown {
  const { view } = page;
  return {
    source: "direct",
    identity: page.pinned ?? "auto",
    host: page.configuredHost ?? "auto",
    hosts: view.hosts,
    designatedUnknown: page.designatedUnknown,
    identities: view.identities.map((identity) => ({
      identity: identity.name,
      harnesses: identity.harnesses,
      hosts: identity.verdicts.map(verdictJson),
    })),
    notVerified: HARNESS_IDS.filter((id) => page.own[id]?.kind === "unverified"),
    sendsNone: sendsNoneJson(page.own),
    models: view.models.map(({ listings, ...entry }) => ({
      ...entry,
      identities: listings.map((host) =>
        view.identities.filter((_, i) => host[i] === "listed").map((identity) => identity.name),
      ),
    })),
  };
}
