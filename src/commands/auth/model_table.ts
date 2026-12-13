// The model rows every listing of the identity verb shares: a heading per vendor, then one row
// per model. The view (identity_view.ts) puts a slot group per host between a row's name and its
// details; the two plain lists (identity.ts), one harness's and the proxy's, show the rows alone.

import type { ModelListEntry } from "../../copilot/models/model_list.ts";
import { colorEnabled, palette } from "../../lib/terminal/ansi.ts";
import { formatTable, type TableRow } from "../../lib/terminal/table.ts";
import { terminalWidth } from "../../lib/terminal/wrap.ts";

/** A catalog limit as "200K" or "1.1M"; one fraction digit keeps 1.1M apart from 1M. */
const TOKENS = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** A model count as a heading or a cell says it: "1 model", "12 models". */
export function modelCount(count: number): string {
  return `${count} ${count === 1 ? "model" : "models"}`;
}

/** The cells between a row's name and its details. */
interface ModelSlots<T> {
  /** One label per slot group, shown as the table's header once there are two. */
  header: string[];

  /** A row's groups, one per `header` label; an empty cell where a group has nothing to say. */
  cells: (entry: T) => string[];
}

export interface ModelTableOptions<T> {
  /** Absent on a plain list. */
  slots?: ModelSlots<T>;

  /** A row no harness can run: after its vendor's other rows, and dim under `color`. */
  unrunnable?: (entry: T) => boolean;

  /** Visible columns to fit; null never wraps. Defaults to the terminal's. */
  width?: number | null;

  /** colorEnabled() unless a test overrides. */
  color?: boolean;
}

function entryDetail(entry: ModelListEntry): string {
  const parts = [
    entry.contextWindow === null ? null : `${TOKENS.format(entry.contextWindow)} context`,
    entry.maxOutput === null ? null : `${TOKENS.format(entry.maxOutput)} out`,
    entry.type !== null && entry.type !== "chat" ? entry.type : null,
    entry.preview ? "preview" : null,
    entry.unlisted === true ? "unlisted" : null,
  ];
  return parts.filter((p) => p !== null).join(", ");
}

/** A painted "" would leave ANSI codes in an empty cell and defeat the trailing-space trim. */
function dimmed(text: string, color: boolean): string {
  return text === "" || !color ? text : palette.dim(text);
}

/** The vendor headings and their rows, "Other" for a vendor-less row and sorted last. */
function vendorGroups<T extends ModelListEntry>(models: T[]): [string, T[]][] {
  const byVendor = Map.groupBy(models, (model) => model.vendor ?? "Other");
  // Locale-aware on purpose: vendor names are mixed-case words a reader scans.
  return [...byVendor.entries()].sort(
    ([a], [b]) => Number(a === "Other") - Number(b === "Other") || a.localeCompare(b),
  );
}

/** A vendor's rows: the ones a harness can run first (chat before the rest, since chat is what
 *  the wired agents run), then the `unrunnable` ones, each run in id order. */
function orderWithinVendor<T extends ModelListEntry>(
  group: T[],
  unrunnable: (e: T) => boolean,
): T[] {
  const unrunnableLast = (e: T): number => (unrunnable(e) ? 1 : 0);
  const chatFirst = (e: T): number => (e.type === null || e.type === "chat" ? 0 : 1);
  // Locale-aware on purpose: the ids are read as names here, whatever case the catalog uses.
  return [...group].sort(
    (a, b) =>
      unrunnableLast(a) - unrunnableLast(b) ||
      chatFirst(a) - chatFirst(b) ||
      a.id.localeCompare(b.id),
  );
}

/** The table's lines: a heading per vendor, then each model's id, name, slot groups, and details. */
export function modelTableLines<T extends ModelListEntry>(
  models: T[],
  options: ModelTableOptions<T> = {},
): string[] {
  const {
    slots,
    unrunnable = () => false,
    width = terminalWidth(),
    color = colorEnabled(),
  } = options;
  const groups = slots?.header ?? [];

  const rows: TableRow[] = [];
  for (const [vendor, group] of vendorGroups(models)) {
    rows.push({ heading: vendor });
    for (const entry of orderWithinVendor(group, unrunnable)) {
      const faded = color && unrunnable(entry);
      rows.push([
        dimmed(entry.id, faded),
        dimmed(entry.name ?? "", faded),
        ...(slots?.cells(entry) ?? []),
        dimmed(entryDetail(entry), color),
      ]);
    }
  }

  // One group is the host in use and needs no label; a second one names every column.
  const header = groups.length > 1 ? ["model", "name", ...groups, "details"] : undefined;
  const wrap = [false, false, ...groups.map(() => false), true];
  // Flush like the key above it in the view; the rows nest under their vendor heading on their own.
  return formatTable(rows, { header, indent: "", wrap, width, color });
}
