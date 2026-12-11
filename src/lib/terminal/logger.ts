// No wall-clock timestamp (noise on short-lived CLI output that wraps awkwardly), stderr for the
// per-module loggers so the eval'd `agent profile env` stdout is never polluted, and every message wrapped
// to the terminal it lands on.

import { format } from "node:util";
import {
  type ConsolaInstance,
  type ConsolaReporter,
  consola,
  createConsola,
  LogLevels,
  type LogObject,
} from "consola";
import { colorEnabled, colorRefused, palette, plainText, type Tone } from "./ansi.ts";
import { ScannableMessage } from "./message.ts";
import { terminalWidth, wrapMessage } from "./wrap.ts";

const NO_DATE = { date: false } as const;

/** createConsola's node build takes `fancy`, which its published option type omits. */
export type ConsolaCreateOptions = NonNullable<Parameters<typeof createConsola>[0]> & {
  fancy?: boolean;
};

/** consola picks its reporter from CI and TEST alone, never from the stream, so a pipe
 *  (`agent start 2>&1 | tee`, an editor's task runner) keeps the icons and badges. Where color is
 *  refused the basic reporter takes over: a badge is a colored block, and uncolored ` ERROR ` is
 *  only spaces around a word. */
function reporterChoice(): ConsolaCreateOptions {
  return colorRefused() ? { fancy: false } : {};
}
const REPORTER = reporterChoice();
consola.options.reporters = createConsola(REPORTER).options.reporters;

/** Every logger made here, so withNarrationMuted can silence them all, late-made ones included. */
const INSTANCES: ConsolaInstance[] = [consola];

/** The active mute: each silenced logger's level from before it. */
let muted: Map<ConsolaInstance, number> | null = null;

/** `level` is what the logger returns to after the mute: its own, or for a tagged child made
 *  inside the scope its parent's, since the child copied the parent's muted level. */
function register(logger: ConsolaInstance, level = logger.level): ConsolaInstance {
  INSTANCES.push(logger);
  if (muted !== null) silence(logger, muted, level);
  return logger;
}

function silence(
  logger: ConsolaInstance,
  mute: Map<ConsolaInstance, number>,
  level = logger.level,
): void {
  mute.set(logger, level);
  logger.level = LogLevels.silent;
}

/** True inside withNarrationMuted: a line said now is not said, so a site that says a line once
 *  per process must not record it. */
export function narrationMuted(): boolean {
  return muted !== null;
}

type ReporterContext = Parameters<ConsolaReporter["log"]>[1];
type WidthOf = (stream: NodeJS.WriteStream) => number | null;

/** The fancy reporter's icon and space before a first line; `log` has no icon. */
const ICON_LEAD = 2;

/** The basic reporter's ` > ` on every box line. */
const BASIC_BOX_LEAD = 3;

/** A fancy box line is margin + border + padding + text + padding + border. */
const BOX_FRAME = 7;

/** The width of a `[text] ` affix: the badge, the basic reporter's `[type] `, a `[tag] `. */
const bracketed = (text: string): number => (text === "" ? 0 : text.length + 3);

/** consola's fancy reporter decorates a message's first line with an icon and a space, or with
 *  the ` TYPE ` badge and a space when the level is below 2 (error, fatal, warn) or `badge` is set;
 *  `log` has no icon. Its basic reporter (a `fancy: false` instance) prefixes `[type] ` instead,
 *  and ` > ` on every box line. A tag adds `[tag] ` to either. */
function firstLineLead(logObj: LogObject, fancy: boolean): number {
  const tag = bracketed(logObj.tag);
  if (!fancy) return bracketed(logObj.type) + tag;
  const badge = logObj.badge === true || (logObj.badge === undefined && logObj.level < 2);
  if (badge) return bracketed(logObj.type) + tag;
  if (logObj.type === "log") return tag;
  return ICON_LEAD + tag;
}

/** Lays a message out for the width of the stream consola will write it to (stderr below level
 *  2, stdout otherwise) before the inner reporters decorate and print it, and paints the message
 *  by level (warn yellow, error red, success green) when `color` is on; off a TTY (width null)
 *  the text is untouched, so captured output never wraps. */
export class WrappingReporter implements ConsolaReporter {
  constructor(
    private readonly inner: ConsolaReporter[],
    private readonly fancy: boolean,
    private readonly widthOf: WidthOf,
    private readonly color: boolean,
  ) {}

  log(logObj: LogObject, ctx: ReporterContext): void {
    const stream = (logObj.level < 2 ? ctx.options.stderr : ctx.options.stdout) ?? process.stdout;
    const width = this.widthOf(stream as NodeJS.WriteStream);
    const tone = this.color ? LEVEL_TONES[logObj.type] : undefined;
    const laid = this.layOut(logObj, width, tone);
    if (laid === null) {
      for (const reporter of this.inner) reporter.log(logObj, ctx);
      return;
    }
    const painted = tone === undefined ? laid : perLine(laid, tone);
    const shaped = { ...logObj, args: [painted] };
    for (const reporter of this.inner) reporter.log(shaped, ctx);
  }

  /** The message fitted to what consola's decoration leaves of `width`, its backticks painted
   *  before the wrap when it has a `tone`, so the wrap measures what prints and re-opens a span it
   *  splits across lines; null for arguments consola formats itself (an object, an Error). A
   *  scannable lays itself out; the strings consola may append to it (its "(repeated N times)"
   *  note) follow as prose. */
  private layOut(logObj: LogObject, width: number | null, tone: Tone | undefined): string | null {
    const paint = tone === undefined ? plainText : paintBackticks;
    const budget = this.budget(logObj, width);
    const [only, ...rest] = logObj.args;
    const isString = (a: unknown): a is string => typeof a === "string";
    if (only instanceof ScannableMessage && rest.every(isString)) {
      const fitted = only.fit(budget.width, budget.lead, paint);
      if (rest.length === 0) return fitted;
      return `${fitted}\n${wrapMessage(paint(format(...rest)), budget.width)}`;
    }
    if (!logObj.args.every(isString)) return null;
    // One string as consola would make it (printf substitution included), formatted here so the
    // wrap sees the final text; a lone string is left for consola's own pass.
    const text = logObj.args.length === 1 ? (only ?? "") : format(...logObj.args);
    return wrapMessage(paint(text), budget.width, budget.lead);
  }

  /** A box frames every line, so its frame comes off every line; any other message loses only
   *  its first line's decoration. */
  private budget(logObj: LogObject, width: number | null): { width: number | null; lead: number } {
    if (width === null) return { width: null, lead: 0 };
    if (logObj.type === "box") {
      return { width: width - (this.fancy ? BOX_FRAME : BASIC_BOX_LEAD), lead: 0 };
    }
    return { width, lead: firstLineLead(logObj, this.fancy) };
  }
}

/** Before the wrap: the backticks consola would paint cyan are painted here, so consola's
 *  characterFormat finds none; wrap-ansi re-opens a span it splits across lines. */
function paintBackticks(text: string): string {
  return text.replace(/`([^`]+)`/g, (_, code: string) => palette.cyan(code));
}

/** After the wrap: every line in its own span, since consola appends a gray tag, closing the
 *  foreground, to the first line; the tone's paint re-opens it where text follows an inline close
 *  (a caller's own paint, a backtick's cyan). A caller's own span still open at a line's end
 *  (wrap-ansi closes the ones it splits, a raw newline does not) is re-opened on the next. */
function perLine(text: string, tone: Tone): string {
  let carried = "";
  return text
    .split("\n")
    .map((line) => {
      const body = `${carried}${line}`;
      carried = openForeground(body);
      return body === "" ? body : palette[tone](body);
    })
    .join("\n");
}

const SGR_CODE = new RegExp(`${String.fromCharCode(27)}\\[(\\d+)m`, "g");

/** The foreground open code still in force at the end of `line`, or "" when it was closed. */
function openForeground(line: string): string {
  let open = "";
  for (const match of line.matchAll(SGR_CODE)) {
    const code = Number(match[1]);
    if (code === 39) open = "";
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) open = match[0];
  }
  return open;
}

/** The message body's tone by type; every other type keeps the caller's own paint. */
const LEVEL_TONES: Partial<Record<LogObject["type"], Tone>> = {
  warn: "yellow",
  error: "red",
  fatal: "red",
  success: "green",
  ready: "green",
};

/** Puts the wrapping reporter in front of the instance's own, budgeting for the one consola chose
 *  (fancy by default, a pipe included; basic under CI or TEST, or for a `fancy: false` instance).
 *  `color` is the command edge's colorEnabled(); `widthOf` is the test seam. */
export function wrapToTerminal(
  instance: ConsolaInstance,
  color = colorEnabled(),
  widthOf: WidthOf = terminalWidth,
): ConsolaInstance {
  const inner = instance.options.reporters;
  const fancy = inner.some((reporter) => reporter.constructor.name === "FancyReporter");
  instance.options.reporters = [new WrappingReporter(inner, fancy, widthOf, color)];
  return instance;
}

/** The columns `logger.box` gives each line of a box on `stream`: the width the reporter wraps to,
 *  less the box frame; null where the reporter wraps nothing (no TTY and no COLUMNS). */
export function boxLineWidth(stream: NodeJS.WriteStream = process.stderr): number | null {
  const width = terminalWidth(stream);
  if (width === null) return null;
  const fancy = createConsola(REPORTER).options.reporters.some(
    (reporter) => reporter.constructor.name === "FancyReporter",
  );
  return width - (fancy ? BOX_FRAME : BASIC_BOX_LEAD);
}

/** Call once per entry point. A child made with `withTag` copies the reporters it finds at that
 *  moment, so a module-scope child comes from `taggedLogger`, not from `consola.withTag`. */
export function configureConsolaOutput(): void {
  consola.options.formatOptions = { ...consola.options.formatOptions, ...NO_DATE };
  wrapToTerminal(consola);
}

/** A module-scope child of the global consola, wrapped on its own since it is created before the
 *  entry point configures the parent. */
export function taggedLogger(tag: string): ConsolaInstance {
  const logger = consola.withTag(tag);
  logger.options.formatOptions = { ...logger.options.formatOptions, ...NO_DATE };
  return register(wrapToTerminal(logger), muted?.get(consola));
}

/** The MCP stdio server owns stdout as JSON-RPC and library code it calls logs through the global
 *  consola; one stray info line would corrupt the protocol. */
export function redirectConsolaToStderr(): void {
  consola.options.stdout = process.stderr;
}

/** For a scope whose narration must stay off the command's stdout, such as the self-update
 *  preflight inside `agent start`. */
export async function withConsolaOnStderr<T>(fn: () => Promise<T>): Promise<T> {
  const previous = consola.options.stdout;
  consola.options.stdout = process.stderr;
  try {
    return await fn();
  } finally {
    consola.options.stdout = previous;
  }
}

export function createStderrLogger(): ConsolaInstance {
  const options: ConsolaCreateOptions = {
    stdout: process.stderr,
    stderr: process.stderr,
    ...REPORTER,
    formatOptions: NO_DATE,
  };
  return register(wrapToTerminal(createConsola(options)));
}

/** For a body run only to learn what it would do (an import's apply on the fs overlay, whose
 *  changes the confirmation lists): its narration belongs to the real run that follows. */
export async function withNarrationMuted<T>(fn: () => Promise<T>): Promise<T> {
  if (muted !== null) return await fn();
  const mute = new Map<ConsolaInstance, number>();
  muted = mute;
  for (const logger of INSTANCES) silence(logger, mute);
  try {
    return await fn();
  } finally {
    muted = null;
    for (const [logger, level] of mute) logger.level = level;
  }
}
