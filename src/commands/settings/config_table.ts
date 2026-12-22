// The listing a keyless `get` prints, in the view of the face that asked: the machine's keys and
// the shared defaults (`agent config`, whose `--help` prints the same listing), or one profile's
// keys with their overrides. One line per key in four aligned columns (key, value, type,
// description) and a rare note after them, never wrapped: the scoping rules are `--help`'s
// (config.ts) and a key's long form is `get <key>`'s. The verbs are config.ts's; the key registry
// is src/store/config_registry.ts.
import cliTruncate from "cli-truncate";
import { colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import { formatTable, type TableRow } from "../../lib/terminal/table.ts";
import { terminalWidth } from "../../lib/terminal/wrap.ts";
import { anyTrackedDaemonAlive, trackedDaemonAlive } from "../../proxy/daemon.ts";
import {
  CONFIG_REGISTRY,
  type ConfigKeyDef,
  type ConfigScope,
  type ConfigValue,
  type ConfigValueTypes,
  configDefaultValue,
  daemonReadsAtLaunch,
} from "../../store/config_registry.ts";
import {
  CopilotEnvConfig,
  type CopilotEnvConfigData,
  formatConfigValue,
  isStoredSource,
  isStoredValueInert,
  type ResolvedSetting,
  resolveSettingIn,
} from "../../store/env_config.ts";
import { type Profile, profileKey } from "../../store/profile.ts";

/** Which face called: `agent config` (the machine's keys and the shared default of every
 *  profile-default key) or `agent profile [<name>]` (that profile's keys, its overrides included).
 *  With no name, the profile face and the config face write and read the same store bytes for a
 *  profile-default key: the default profile never carries its own override. */
export type ConfigView = { kind: "config" } | { kind: "profile"; profile: Profile };

/** The profile a view resolves for: the config face reads the shared layer, which is the default
 *  profile's own resolution. */
export function viewProfile(view: ConfigView): Profile {
  return view.kind === "config" ? null : view.profile;
}

/** For a key that is unset AND has no built-in default. */
const UNSET_VALUE = "<unset>";

/** A value wider than this (a URL, a path) shows its ends around the ellipsis; `get <key>` prints it whole. */
const VALUE_COLUMNS = 32;

/** Between a wide value's ends. */
const ELLIPSIS = "...";

/** After the description of a stored key a live daemon read at launch; the daemonUp flags say which daemon counts. */
const RESTART_NOTE = "restart the proxy to apply";

/** After the description of a stored POSIX-only value on Windows. */
const INERT_NOTE = "inert on this platform";

/** Beside the value of a shared key's row under a profile, when it follows the stored shared default. */
const SHARED_NOTE = "(shared)";

/** The profile-default keys: the config view's first section, a profile's second, as it resolves them. */
const SHARED_TITLE = "Shared defaults";

/** The global keys: the config view's second section. */
const GLOBAL_TITLE = "Global";

type Paint = ReturnType<typeof paintFor>;

/** A key as the listing reads it for the view: its resolution, whether it is stored, and its
 *  built-in default. */
interface ConfigRow {
  def: ConfigKeyDef;
  resolved: ResolvedSetting<ConfigValue>;
  stored: boolean;
  fallback: ConfigValue | undefined;
}

interface ConfigTableOptions {
  /** The inert note's test seam: a POSIX-only key's stored value is inert on win32. */
  platform: NodeJS.Platform;

  /** Columns to cut every line at; infinite off a TTY, so nothing is cut. */
  width: number;

  /** Which face is listing: the config view (the shared defaults, then the machine's keys) or one profile's. */
  view: ConfigView;

  /** Any tracked daemon is alive: a stored value from the global map earns the restart note. */
  daemonUp: boolean;

  /** The viewed profile's own daemon is alive: a stored value from its section earns the restart note. */
  profileDaemonUp: boolean;

  /** colorEnabled() at the command edge; plain off a TTY. */
  color: boolean;
}

/** What every row shares: the view and the daemons (`opts`), the palette, and the shared layer a
 *  profile override hides (the global map's value, else the built-in default). */
interface TableContext {
  opts: ConfigTableOptions;
  paint: Paint;
  globalLayer: Partial<ConfigValueTypes>;
}

interface Section {
  title: string;
  rows: ConfigRow[];
}

function configRows(data: CopilotEnvConfigData, opts: ConfigTableOptions): ConfigRow[] {
  const profile = viewProfile(opts.view);
  const excludedScope: ConfigScope = opts.view.kind === "config" ? "profile" : "global";
  return CONFIG_REGISTRY.filter((def) => def.scope !== excludedScope).map((def) => {
    const resolved = resolveSettingIn(data, def.key, { profile });
    return {
      def,
      resolved,
      stored: isStoredSource(resolved.source),
      fallback: configDefaultValue(def),
    };
  });
}

/** `value` within VALUE_COLUMNS: its head and tail around the ellipsis, measured in terminal
 *  columns, so a URL keeps its host and its file. A wide character astride an edge is left out,
 *  so the result may be narrower than the budget, never wider. */
function elided(value: string): string {
  return cliTruncate(value, VALUE_COLUMNS, { position: "middle", truncationCharacter: ELLIPSIS });
}

/** `line` cut at `width` columns with its paint kept balanced; a null width cuts nothing. Here
 *  and not in wrap.ts: that module is in the daemon's import closure, and the daemon ships
 *  without this package. */
function cut(line: string, width: number | null): string {
  if (width === null) return line;
  return cliTruncate(line, width, { truncationCharacter: "" });
}

/** The layer a stored row hides, named beside its value: the built-in default under `agent config`
 *  and for a profile's own key. Under a profile a shared key's row says `(shared)` when it follows
 *  the stored shared default; an override names the shared default when one is stored, else the
 *  built-in default. Null when nothing is hidden. */
function layerNote(row: ConfigRow, ctx: TableContext): string | null {
  if (!row.stored) return null;
  const inherits = row.def.scope === "profile-default" && ctx.opts.view.kind === "profile";
  if (inherits && row.resolved.source === "global") return SHARED_NOTE;
  const hidden = inherits ? (ctx.globalLayer[row.def.key] ?? row.fallback) : row.fallback;
  return hidden === undefined ? null : `(default ${elided(formatConfigValue(hidden))})`;
}

/** The value as shown: dim when unset, bold green when stored, green when a default. */
function shownValue(row: ConfigRow, paint: Paint): string {
  if (row.resolved.value === undefined) return paint.dim(UNSET_VALUE);
  const value = elided(formatConfigValue(row.resolved.value));
  return row.stored ? paint.bold(paint.green(value)) : paint.green(value);
}

/** The value cell: the value as shown, the layer note dim beside it. */
function valueCell(row: ConfigRow, ctx: TableContext): string {
  const shown = shownValue(row, ctx.paint);
  const note = layerNote(row, ctx);
  return note === null ? shown : `${shown} ${ctx.paint.dim(note)}`;
}

/** The rare notes after the description: inert here, or read by a live daemon at its launch. */
function notesCell(row: ConfigRow, ctx: TableContext): string {
  const { opts, paint } = ctx;
  const notes: string[] = [];
  if (isStoredValueInert(row.def, row.resolved, opts.platform)) notes.push(INERT_NOTE);
  const up = row.resolved.source === "profile" ? opts.profileDaemonUp : opts.daemonUp;
  if (row.stored && up && daemonReadsAtLaunch(row.def)) notes.push(RESTART_NOTE);
  return notes.length === 0 ? "" : paint.dim(notes.join("; "));
}

/** The five cells: the starred key, the value with its layer note, the type, the description, the notes. */
function rowCells(row: ConfigRow, ctx: TableContext): string[] {
  const { paint } = ctx;
  const star = row.stored ? paint.green("*") : " ";
  return [
    `${star} ${paint.cyan(row.def.key)}`,
    valueCell(row, ctx),
    paint.dim(row.def.type),
    row.def.describe,
    notesCell(row, ctx),
  ];
}

/** The sections in listing order, each title over its keys in registry order. */
function sections(rows: readonly ConfigRow[], view: ConfigView): Section[] {
  const ofScope = (scope: ConfigScope): ConfigRow[] =>
    rows.filter((row) => row.def.scope === scope);
  if (view.kind === "config") {
    return [
      { title: SHARED_TITLE, rows: ofScope("profile-default") },
      { title: GLOBAL_TITLE, rows: ofScope("global") },
    ];
  }
  return [
    { title: `Profile ${profileKey(view.profile)}`, rows: ofScope("profile") },
    { title: SHARED_TITLE, rows: ofScope("profile-default") },
  ];
}

/** The count of set keys, then where the verbs and the scoping rules are said. */
function header(rows: readonly ConfigRow[], ctx: TableContext): string {
  const storedCount = rows.filter((row) => row.stored).length;
  const rules =
    ctx.opts.view.kind === "config"
      ? "Verbs and rules: agent config --help"
      : "Rules: agent config --help";
  return ctx.paint.dim(`${storedCount} of ${rows.length} keys set (*).  ${rules}`);
}

/** The listing a keyless `get` prints, and `agent config --help` in the config view: the header,
 *  then each section's bold title over one line per key. The cells arrive painted, so the grid
 *  lays them out plain; a line wider than `width` is cut, never wrapped. */
export function configTable(data: CopilotEnvConfigData, opts: ConfigTableOptions): string {
  const rows = configRows(data, opts);
  const ctx: TableContext = { opts, paint: paintFor(opts.color), globalLayer: data.global };
  const body: TableRow[] = sections(rows, opts.view).flatMap((section) => [
    { heading: ctx.paint.bold(section.title) },
    ...section.rows.map((row) => rowCells(row, ctx)),
  ]);

  // Unbounded, the grid is one line per body row, so a title's line is found by its index.
  const lines: string[] = [header(rows, ctx), ""];
  formatTable(body, { indent: "", width: null, color: false }).forEach((line, i) => {
    if (i > 0 && !Array.isArray(body[i])) lines.push("");
    lines.push(line);
  });

  const width = Number.isFinite(opts.width) ? opts.width : null;
  return lines.map((line) => cut(line, width).trimEnd()).join("\n");
}

/** The one string a keyless `agent config get` and `agent config --help` both print, so their
 *  outputs are byte-identical. `platform` is the inert note's test seam. */
export function configTableOutput(
  platform: NodeJS.Platform = process.platform,
  view: ConfigView = { kind: "config" },
): string {
  return configTable(new CopilotEnvConfig().read(), {
    platform,
    width: terminalWidth() ?? Number.POSITIVE_INFINITY,
    view,
    daemonUp: anyTrackedDaemonAlive(),
    profileDaemonUp: trackedDaemonAlive(viewProfile(view)),
    color: colorEnabled(),
  });
}
