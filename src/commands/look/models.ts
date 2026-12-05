// `agent models` and `agent profile [<name>] models`: the catalog a credential reaches, from the
// running proxy or from Direct (src/harness/direct_models.ts), as a table or JSON.

import type { Command } from "commander";
import { consola } from "consola";
import {
  COPILOT_CLI_INTEGRATION_ID,
  COPILOT_SANDBOX_INTEGRATION_ID,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../copilot/integration_identity.ts";
import {
  type DirectModelRow,
  type ModelListEntry,
  parseModelList,
} from "../../copilot/models/model_list.ts";
import {
  type DirectModelListing,
  directModels,
  type IdentityColumn,
} from "../../harness/direct_models.ts";
import {
  parseModeFlags,
  type RequestedMode,
  type ResolvedSource,
  resolveSource,
} from "../../harness/provider_mode.ts";
import { colorEnabled, palette } from "../../lib/terminal/ansi.ts";
import { rethrown } from "../../lib/terminal/message.ts";
import { formatTable, type TableRow } from "../../lib/terminal/table.ts";
import { terminalWidth } from "../../lib/terminal/wrap.ts";
import { fetchRawModels } from "../../proxy/catalog_source.ts";
import { CODEX_IDENTITY_NAME } from "../../store/config_registry.ts";
import { knownProfile } from "../../store/env_state.ts";
import {
  agentAuthCommand,
  agentProfileVerbCommand,
  agentStartCommand,
  type Profile,
} from "../../store/profile.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

/** The slot letter of each known identity; a pinned identity outside the table shows PINNED_LETTER. */
const IDENTITY_LETTERS = new Map([
  [CODEX_IDENTITY_NAME, "c"],
  [COPILOT_CLI_INTEGRATION_ID, "d"],
  [COPILOT_SANDBOX_INTEGRATION_ID, "s"],
  [VSCODE_CHAT_INTEGRATION_ID, "v"],
]);

/** The slot letter of a pinned identity outside IDENTITY_LETTERS. */
const PINNED_LETTER = "p";

/** A slot whose identity's catalog does not list the row. */
const ABSENT_SLOT = ".";

/** A slot whose identity's catalog never answered: unknown, not absent. */
const UNANSWERED_SLOT = "?";

interface ModelsArgs {
  mode: RequestedMode;
  json?: boolean;
  profile?: string;
}

/** 200000 -> "200k", 1048576 -> "1M". */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) {
    return String(tokens);
  }
  const thousands = Math.round(tokens / 1000);
  if (thousands < 1000) {
    return `${thousands}k`;
  }
  // Values that would round to "1000k" (e.g. 999500) promote to the M tier.
  const millions = tokens / 1_000_000;
  const rounded = millions >= 10 ? Math.round(millions) : Math.round(millions * 10) / 10;
  return `${rounded}M`;
}

function entryDetail(entry: ModelListEntry): string {
  const parts = [
    entry.contextWindow === null ? null : `${formatTokens(entry.contextWindow)} context`,
    entry.maxOutput === null ? null : `${formatTokens(entry.maxOutput)} out`,
    entry.type !== null && entry.type !== "chat" ? entry.type : null,
    entry.preview ? "preview" : null,
    entry.unlisted === true ? "unlisted" : null,
  ];
  return parts.filter((p) => p !== null).join(", ");
}

function identityLetter(identity: string): string {
  return IDENTITY_LETTERS.get(identity) ?? PINNED_LETTER;
}

/** One character per slot: the identity's letter when its catalog lists the row, else "." or "?". */
function identityMarker(entry: DirectModelRow, column: IdentityColumn): string {
  return column.slots
    .map((slot) => {
      if (entry.identities.includes(slot.identity)) return identityLetter(slot.identity);
      return slot.answered ? ABSENT_SLOT : UNANSWERED_SLOT;
    })
    .join("");
}

/** The line above the table: each slot's letter and identity, the one in force starred. */
export function identityLegend(column: IdentityColumn): string {
  const slots = column.slots.map((slot) => {
    const star = slot.identity === column.inForce ? "*" : "";
    const note = slot.answered ? "" : ` (${UNANSWERED_SLOT} no catalog answer)`;
    return `${identityLetter(slot.identity)} ${slot.identity}${star}${note}`;
  });
  return `identities: ${slots.join("  ")}  (* in force)`;
}

/** A row the identity in force cannot serve: Copilot refuses the id under it. */
function refusedInForce(entry: DirectModelRow, column: IdentityColumn): boolean {
  return !entry.identities.includes(column.inForce);
}

/** The vendor headings and their rows, "Other" for a vendor-less row and sorted last. */
function vendorGroups<T extends ModelListEntry>(models: T[]): [string, T[]][] {
  const byVendor = Map.groupBy(models, (model) => model.vendor ?? "Other");
  // Locale-aware on purpose: vendor names are mixed-case words a reader scans.
  return [...byVendor.entries()].sort(
    ([a], [b]) => Number(a === "Other") - Number(b === "Other") || a.localeCompare(b),
  );
}

/** A vendor's rows: the ones the identity in force serves first (chat before the rest, since chat
 *  is what the wired agents run), then the `refused` ones, each run in id order. */
function orderWithinVendor<T extends ModelListEntry>(group: T[], refused: (e: T) => boolean): T[] {
  const refusedLast = (e: T): number => (refused(e) ? 1 : 0);
  const chatFirst = (e: T): number => (e.type === null || e.type === "chat" ? 0 : 1);
  // Locale-aware on purpose: the ids are read as names here, whatever case the catalog uses.
  return [...group].sort(
    (a, b) =>
      refusedLast(a) - refusedLast(b) || chatFirst(a) - chatFirst(b) || a.id.localeCompare(b.id),
  );
}

function paintedDetail(entry: ModelListEntry, color: boolean): string {
  // A painted "" would leave ANSI codes in an empty cell and defeat the trailing-space trim.
  const detail = entryDetail(entry);
  return detail === "" || !color ? detail : palette.dim(detail);
}

/** The table's rows: a heading per vendor, then `cells` of each model in the vendor's order. */
function vendorRows<T extends ModelListEntry>(
  models: T[],
  refused: (e: T) => boolean,
  cells: (e: T) => string[],
): TableRow[] {
  const rows: TableRow[] = [];
  for (const [vendor, group] of vendorGroups(models)) {
    rows.push({ heading: vendor });
    for (const entry of orderWithinVendor(group, refused)) rows.push(cells(entry));
  }
  return rows;
}

/** A source's rows: the proxy sees one catalog and shows no slots; Direct reads every candidate
 *  identity's catalog and shows a slot per identity. */
export type Listing = { kind: "proxy"; models: ModelListEntry[] } | DirectModelListing;

export function renderModelTable(
  listing: Listing,
  width: number | null = terminalWidth(),
  color = colorEnabled(),
): string {
  if (listing.kind === "proxy") {
    const rows = vendorRows(
      listing.models,
      () => false,
      (e) => [e.id, e.name ?? "", paintedDetail(e, color)],
    );
    return formatTable(rows, { indent: "   ", wrap: [false, false, true], width, color }).join(
      "\n",
    );
  }

  const { column } = listing;
  const rows = vendorRows(
    listing.models,
    (e) => refusedInForce(e, column),
    (e) => [e.id, e.name ?? "", identityMarker(e, column), paintedDetail(e, color)],
  );
  const wrap = [false, false, false, true];
  return formatTable(rows, { indent: "   ", wrap, width, color }).join("\n");
}

function sourceLabel(resolved: ResolvedSource, profile: Profile): string {
  if (resolved.source === "direct") return "GitHub Copilot Direct";
  return profile === null
    ? `the local proxy (port ${resolved.port})`
    : `profile '${profile}' local proxy (port ${resolved.port})`;
}

async function listModels(resolved: ResolvedSource, profile: Profile): Promise<Listing> {
  if (resolved.source === "direct") return directModels(profile);
  const body = await fetchRawModels("proxy", { profile, port: resolved.port });
  return { kind: "proxy", models: parseModelList(body) };
}

/** What to check when the listing fails: the proxy's health, or the credential's. */
function listingFailureHint(resolved: ResolvedSource, profile: Profile): string {
  if (resolved.source === "direct") return `see \`${agentAuthCommand(profile)} --check\``;
  if (profile === null) return "check `agent health` (or use --direct)";
  return `check \`${agentStartCommand(profile)} --check\` (or use --direct)`;
}

/** The note under a Direct table: how many rows the identity in force refuses, and the way out. */
function narrateRefused(models: DirectModelRow[], column: IdentityColumn, profile: Profile): void {
  const refused = models.filter((m) => refusedInForce(m, column)).length;
  if (refused === 0) return;
  const identityCommand = agentProfileVerbCommand(profile, "identity");
  consola.info(
    `${refused} rows without ${identityLetter(column.inForce)} are refused under the identity in ` +
      `force (${column.inForce}); \`${identityCommand}\` shows the identities and ` +
      "`set identity <id>` switches.",
  );
}

export async function runModels(args: ModelsArgs): Promise<void> {
  // Before any probe or fetch: an unknown profile must error naming the known ones, never answer
  // from the default wiring.
  const profile: Profile = knownProfile(args.profile);
  const resolved = await resolveSource(args.mode, profile);
  const { source } = resolved;
  const label = sourceLabel(resolved, profile);
  let listing: Listing;
  try {
    listing = await listModels(resolved, profile);
  } catch (e) {
    const hint = listingFailureHint(resolved, profile);
    throw rethrown(e, (message) => `could not list models via ${label}: ${message}; ${hint}`);
  }
  const { models } = listing;
  if (args.json) {
    // A Direct listing names the identity in force and the slots, so `identities` can be read.
    const slots =
      listing.kind === "direct"
        ? { identity: listing.column.inForce, identities: listing.column.slots }
        : {};
    console.log(JSON.stringify({ source, ...slots, models }, null, 2));
    return;
  }
  if (models.length === 0) {
    consola.warn(`No models in the catalog via ${label}.`);
    return;
  }

  // One message, so consola stamps one prefix instead of one per row.
  const legend = listing.kind === "proxy" ? "" : `\n  ${identityLegend(listing.column)}`;
  consola.info(`${models.length} models via ${label}:${legend}\n${renderModelTable(listing)}`);
  if (listing.kind === "direct") narrateRefused(listing.models, listing.column, profile);
  if (source === "proxy") {
    // copilot-api's local list is its own view, trimmed from upstream's (Fable stays hidden even
    // when the identity it sends lists it); the proxy still serves what upstream serves.
    const directListing = `${agentProfileVerbCommand(profile, "models")} --direct`;
    consola.info(
      `The proxy lists its own catalog, a trimmed view of upstream's; \`${directListing}\` ` +
        "lists what Copilot serves this credential under its client identity.",
    );
  }
}

// --- the flags the alias and the verb share, in one wording ---------------------------------------

function addModelsOptions(cmd: Command): Command {
  return cmd
    .option("--proxy", "Read the running proxy's catalog.")
    .option("--direct", "Fetch from GitHub Copilot Direct.")
    .option("--json", "Print JSON instead of the table.");
}

function modelsAction(opts: Opts, profile: string | undefined): Promise<void> {
  return runModels({ mode: parseModeFlags(opts), json: Boolean(opts.json), profile });
}

export function registerModelsVerb({
  rawProfile,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  addModelsOptions(
    verb(
      HELP_GROUPS.look,
      "models",
      "List the models its credential can use",
      "List the models GitHub Copilot serves this profile's credential, from its running proxy " +
        "or from Direct.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "models");
    return modelsAction(opts, profile);
  });
}

export function registerModelsCommand(program: Command): void {
  addModelsOptions(
    program
      .command("models")
      .helpGroup(HELP_GROUPS.look)
      .summary("List the models the default profile can use")
      .description(
        "List the models GitHub Copilot serves the default profile's credential, from its " +
          "running proxy or from Direct. Named profile: `agent profile <name> models`.",
      ),
  ).action((opts: Opts) => modelsAction(opts, undefined));
}
