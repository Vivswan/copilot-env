// The lines of `agent profile [<name>] identity` and its `models` alias: the model rows with a
// slot group per host, then the key (one row per identity: its slot letter, the harnesses sending
// it, its verdict on each host; one row per host: its digit), the identity and host settings, and
// the notes. The data is src/harness/identity_view.ts's; the rows are
// model_table.ts's.

import {
  COPILOT_CLI_INTEGRATION_ID,
  COPILOT_SANDBOX_INTEGRATION_ID,
  type IdentityVerdict,
  type SlotReading,
  type SurveyHostRole,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../copilot/integration_identity.ts";
import { HARNESS_IDS } from "../../harness/harness.ts";
import type {
  IdentityView,
  Listing,
  ViewIdentity,
  ViewModel,
} from "../../harness/identity_view.ts";
import { MANAGED_MODE_DETAIL } from "../../harness/provider_mode.ts";
import { harnessFor } from "../../harness/registry.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { paintFor, plainText } from "../../lib/terminal/ansi.ts";
import { formatTable } from "../../lib/terminal/table.ts";
import { terminalWidth, wrapLine } from "../../lib/terminal/wrap.ts";
import { CODEX_IDENTITY_NAME } from "../../store/config_registry.ts";
import type { StoredDirectPair } from "../../store/env_state.ts";
import {
  agentAddCommand,
  agentStartCommand,
  agentStopCommand,
  type Profile,
} from "../../store/profile.ts";
import { modelTableLines } from "./model_table.ts";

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

/** The view's palette, `agent config`'s: bold header, cyan names, green for what is in use or
 *  accepted, yellow for a rejection or a host that differs, dim for the rest. Resolved once at
 *  the command edge (colorEnabled()), so a test can force it on. */
type ViewPaint = ReturnType<typeof paintFor>;

/** Everything one view prints, resolved once where the survey is read. */
export interface IdentityViewPage {
  /** The identities, hosts, and models. */
  view: IdentityView;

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

/** Why a host is surveyed (and whether it is the host in use). The configured host is the `host`
 *  literal, or under `auto` the slot's stored host. */
function hostTags(role: SurveyHostRole, inUse: boolean, literal: boolean): string[] {
  const tags: string[] = [];
  if (role === "designated") tags.push("account");
  if (role === "configured") tags.push(literal ? "host" : "stored");
  if (inUse) tags.push("in use");
  return tags;
}

/** A host's name with its tags in `paint`. A reason line, dim as a whole, passes none, so dim
 *  never nests in dim. */
export function hostLabel(
  host: { apiBase: string; role: SurveyHostRole },
  inUse = false,
  literal = true,
  paint: (text: string) => string = plainText,
): string {
  const tags = hostTags(host.role, inUse, literal);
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
      return paint.green(`${count} ${count === 1 ? "model" : "models"}`);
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

  /** Every harness's identity is known: only then is an unsent slot dim, or a row unrunnable. */
  complete: boolean;
}

function slotKey(view: IdentityView): SlotKey {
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
    complete: HARNESS_IDS.every((id) => senders.has(id)),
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

/** The model rows under their count, then a blank line; nothing when no catalog answered. */
function modelLines(page: IdentityViewPage, paint: ViewPaint, width: number | null): string[] {
  const { view, color } = page;
  if (view.models.length === 0) return [];
  const key = slotKey(view);
  const hosts = shownHosts(view);
  // Known absence only: an identity a harness sends whose catalog gave no answer may list it, and
  // a harness whose identity is not known yet may send one that does.
  const unrunnable = (model: ViewModel): boolean =>
    key.complete && model.listings[0].every((listing, i) => !key.sent[i] || listing === "absent");

  return [
    ...wrapLine(`${view.models.length} models via ${MANAGED_MODE_DETAIL.direct}:`, width),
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
    "",
  ];
}

/** The harnesses sending an identity, its own pin marked; while nothing is stored, the identity
 *  the next landing would select says so. */
function usedBy(identity: ViewIdentity, slot: SlotReading): string {
  if (identity.harnesses.length > 0) {
    return identity.harnesses
      .map((harness) => `${harnessFor(harness.id).label}${harness.pinned ? " (pinned)" : ""}`)
      .join(", ");
  }
  return slot.kind === "empty" && slot.wouldPick === identity.name
    ? "(the next landing's pick)"
    : "";
}

/** One row per identity: its slot letter, its name, the harnesses sending it, and a verdict per
 *  host. A host column is headed by its digit, the one its slot group carries, and the hosts are
 *  named under the rows, so the key stays narrow whatever the host names are. */
function keyLines(page: IdentityViewPage, paint: ViewPaint, width: number | null): string[] {
  const { view, configuredHost, slot, color } = page;
  const key = slotKey(view);
  const letterCell = (identity: number): string => {
    const letter = key.letters.charAt(identity);
    if (key.sent[identity]) return paint.green(letter);
    return key.complete ? paint.dim(letter) : letter;
  };

  const rows = view.identities.map((identity, i) => [
    letterCell(i),
    paint.cyan(identity.name),
    usedBy(identity, slot),
    ...identity.verdicts.map((verdict) => verdictCell(verdict, paint)),
  ]);
  const hostRows = view.hosts.map((host, i) => [
    paint.bold(String(i + 1)),
    hostLabel(host, i === 0, configuredHost !== null, paint.dim),
  ]);
  return [
    ...formatTable(rows, {
      header: ["", "identity", "used by", ...view.hosts.map((_, i) => String(i + 1))],
      wrap: [false, false, true, ...view.hosts.map(() => false)],
      indent: "",
      width,
      color,
    }),
    // No `color`: the digit is painted above, and a host name is no key to tint.
    ...formatTable(hostRows, { wrap: [false, true], indent: "", width, color: false }),
  ];
}

function settingsLine(page: IdentityViewPage): string {
  const identity = page.pinned === null ? "identity: auto" : `identity: pinned to ${page.pinned}`;
  const host = page.configuredHost === null ? "host: auto" : `host: ${page.configuredHost}`;
  return `${identity}    ${host}`;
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

/** The notes under the key: the account's host when its lookup failed, the slot's own, and a
 *  daemon that still sends what it launched with. */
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
      const reason = `${identity.name} on ${hostLabel(host, false, literal)}: ${verdict.detail}`;
      return wrapLine(paint.dim(reason), width, "  ", "    ");
    }),
  );
}

/** The model rows first and the key last, so the key is what stays on screen under a long list.
 *  A row's first slot group is the host in use; a later group shows only where its host differs. */
export function identityViewLines(page: IdentityViewPage): string[] {
  const width = terminalWidth();
  const paint = paintFor(page.color);
  return [
    ...modelLines(page, paint, width),
    ...keyLines(page, paint, width),
    ...wrapLine(settingsLine(page), width, "", "  "),
    ...notes(page).flatMap((note) => wrapLine(paint.dim(note), width, "", "  ")),
    ...verdictReasonLines(page, paint, width),
  ];
}

/** A verdict for `--json`: the catalog's size in place of its rows, null while not probed. */
function verdictJson(verdict: IdentityVerdict | undefined): unknown {
  if (verdict === undefined) return null;
  return verdict.kind === "accepted"
    ? { kind: "accepted", models: verdict.models?.length ?? null }
    : verdict;
}

/** The view for `--json`: each identity's harnesses and its verdict per host, and each model's
 *  identities per host, both in `hosts` order; the first host is the host in use. */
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
    models: view.models.map(({ listings, ...entry }) => ({
      ...entry,
      identities: listings.map((host) =>
        view.identities.filter((_, i) => host[i] === "listed").map((identity) => identity.name),
      ),
    })),
  };
}
