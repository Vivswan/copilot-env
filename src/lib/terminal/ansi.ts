import { styleText } from "node:util";

/** The styles this repository paints with, by the names styleText takes. */
const TONES = ["bold", "dim", "blue", "cyan", "green", "yellow", "red"] as const;

/** Keeps styleText's own detection (NO_COLOR, FORCE_COLOR, the stream's TTY) out of a paint. */
const UNGATED = { validateStream: false } as const;

let colorDecided: boolean | null = null;

/** A console that refuses color outright (NO_COLOR, TERM=dumb): the one read behind colorEnabled()
 *  and the logger's reporter choice (src/lib/terminal/logger.ts), which drops to consola's basic reporter
 *  there since a badge is a colored block. */
export function colorRefused(): boolean {
  const env = process.env;
  return env.NO_COLOR === "1" || env.TERM === "dumb";
}

/** Whether output is painted: read from the environment on the first call, never at import, so a
 *  process without env permission (the compile script's module graph) can load this module. For
 *  renderers that pad layouts and must know whether widths include escapes. */
export function colorEnabled(): boolean {
  if (colorDecided === null) {
    const env = process.env;
    colorDecided = !(colorRefused() || env.TEST || env.CI || !process.stdout.isTTY);
  }
  return colorDecided;
}

type Paint = (text: string) => string;

export type Tone = (typeof TONES)[number];

function paletteOf(paint: (tone: Tone) => Paint): Record<Tone, Paint> {
  return Object.fromEntries(TONES.map((tone) => [tone, paint(tone)])) as Record<Tone, Paint>;
}

/** The palette ungated, for a renderer that resolves colorEnabled() once at its edge (paintFor). */
export const palette = paletteOf((tone) => (text) => styleText(tone, text, UNGATED));

/** The identity paint: a header whose tags must not nest dim in dim, a cell with no tone of its own. */
export const plainText: Paint = (text) => text;

/** Every tone as identity: what a renderer paints with when `color` is off. */
const plainPalette = paletteOf(() => plainText);

/** The palette a renderer resolves once from its `color` argument (the command edge's
 *  colorEnabled(), or a test's override): never the gated helpers, which read the environment. The
 *  survey of `agent profile identity` is one such renderer, so a test can force color on and pin
 *  what the escapes wrap. */
export function paintFor(color: boolean): Record<Tone, Paint> {
  return color ? palette : plainPalette;
}

function gated(paint: Paint): Paint {
  return (text: string): string => (colorEnabled() ? paint(text) : text);
}

export const bold = gated(palette.bold);
export const dim = gated(palette.dim);
export const blue = gated(palette.blue);
export const cyan = gated(palette.cyan);
export const green = gated(palette.green);
export const red = gated(palette.red);

const STATUS_TONES: ReadonlyArray<readonly [RegExp, Tone]> = [
  // `registered (current)` ends in a non-word character, where `\b` cannot sit.
  [/^(ok|up|running|accepted|authenticated|wired|complete)\b|^registered \(current\)/i, "green"],
  [
    /^(warn|incomplete|no credential|not running|not authenticated|not registered|registered by|stale|partial)\b/i,
    "yellow",
  ],
  [/^(fail|failed|rejected|refused|error|broken|could not read)\b/i, "red"],
  [/^(down|stopped|-|none|unset|<unset>)$/i, "dim"],
];

/** The tone of a status word that is data, not a log level: what `agent health` rows, the profile
 *  table, and the start/stop lines say about a thing. Green is healthy, yellow needs a hand, red
 *  failed, dim is absent or idle; any other word keeps its color. `color` is the command edge's
 *  colorEnabled(): a renderer never reads the environment, and a test can force the escapes on. */
export function statusPaint(word: string, color: boolean): string {
  if (!color) return word;
  const tone = STATUS_TONES.find(([pattern]) => pattern.test(word))?.[1];
  return tone === undefined ? word : palette[tone](word);
}
