// Synthetic Codex rollout and Claude transcript trees for the usage readers. A PROFILE holds
// distributions (quantile ladders, shares, schema words); a GENERATOR samples it into log-shaped
// files with a ledger of what it planted. Generation is deterministic per seed on every OS: one
// PRNG, no clock, no environment, UTC.
//
// The committed profile (test/usage/fixtures/profile.json) is HAND-AUTHORED: round numbers on
// simple ladders, invented for the generator, and never regenerated from real logs. The profiler
// (scripts/usage/profile.ts) writes the same schema from a machine's logs; its output is personal
// data, so run it only with `--out` pointing outside the repository.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import * as v from "valibot";
import { PROVIDER_ID } from "../../../src/harness/opencode/inspect.ts";
import { must } from "../../../src/lib/errors/assert.ts";
import { sha256Hex } from "../../../src/lib/text/digest.ts";
import { isRecord, parseJsonRecord } from "../../../src/lib/text/json.ts";
import { byCodeUnit } from "../../../src/lib/text/order.ts";
import { MILLISECONDS_PER_DAY } from "../../../src/lib/time/time.ts";
import type { UsageSource } from "../../../src/usage/contribution.ts";
import { canonicalModelName } from "../../../src/usage/pricing.ts";
import {
  perTranscriptSource,
  TRANSCRIPT_SOURCE_IDS,
  type TranscriptSourceId,
  USAGE_SOURCES,
} from "../../../src/usage/transcripts/sources.ts";
import {
  type ModelUsage,
  type ReadonlyUsageReport,
  type ReadonlyUsageTotals,
  usageReport,
} from "../../../src/usage/usage.ts";
import {
  dumpOpencodeDb,
  grokUsage,
  type OpencodeMessage,
  type OpencodeSession as OpencodeSessionRow,
  opencodeMessageId,
  opencodeUsage,
  writeOpencodeDb,
} from "../sessions/session_lines.ts";
import {
  type ModelProfile,
  type Profile,
  parseProfile,
  type Quantiles,
  RESUME_GAP_MS,
  type SourceProfile,
  sampleableSource,
} from "./profile_contract.ts";

/** test/usage/fixtures/: the committed profile, the templates, and the goldens with their sidecars. */
export const FIXTURES_DIR = fileURLToPath(new URL("../fixtures/", import.meta.url));

/** The HAND-AUTHORED profile the header describes; loadProfile's default. */
const PROFILE_PATH = path.join(FIXTURES_DIR, "profile.json");

/** One template file per source (codex.json, claude.json): the line shapes the generator fills. */
const TEMPLATES_DIR = path.join(FIXTURES_DIR, "templates");

/** The unit of `mb`, binary. */
const MEGABYTE = 1024 * 1024;

/** The window's end when a caller names none: a fixed instant, never the clock. */
export const DEFAULT_END = "2026-09-01T00:00:00.000Z";

/** The window's length when a caller names none; the goldens' sidecars record it. */
export const DEFAULT_DAYS = 40;

/** The floor of `mb`: room for one MIN_FILE_BYTES Codex session under the default shares, so a tree has a span. */
export const MIN_MB = 0.01;

/** The ceiling of `mb`; the goldens' sidecar schema enforces the same bounds. */
export const MAX_MB = 1024 * 1024;

/** The ceiling of `days`, a hundred years; the sidecar schema enforces it too. */
export const MAX_DAYS = 36_500;

/** The transcript sources the goldens were recorded over: they draw from the shared stream, so their bytes stay what the recording saw; a later source draws its own (sourceRng). */
export const RECORDED_TRANSCRIPTS: readonly TranscriptSourceId[] = ["claude"];

/** JSON text parsed with a fixed error: the runtime's own message quotes the input. */
function parseJsonQuietly(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} is not valid JSON`);
  }
}

function loadProfile(file: string = PROFILE_PATH): Profile {
  return parseProfile(parseJsonQuietly(readFileSync(file, "utf8"), "usage profile"));
}

type QuantilePoint = readonly [number, keyof Omit<Quantiles, "count">];
const QUANTILE_POINTS: readonly [QuantilePoint, ...QuantilePoint[]] = [
  [0.05, "p5"],
  [0.25, "p25"],
  [0.5, "p50"],
  [0.75, "p75"],
  [0.95, "p95"],
  [0.99, "p99"],
];

/** Piecewise-linear inverse CDF, clamped (never extrapolated) outside p5..p99. Linear
 *  arithmetic only, so every host computes the same double. */
function sampleQuantile(rng: Rng, q: Quantiles): number {
  const u = rng();
  let prev = QUANTILE_POINTS[0];
  if (u <= prev[0]) return q[prev[1]];
  for (const point of QUANTILE_POINTS.slice(1)) {
    if (u <= point[0]) {
      const lo = q[prev[1]];
      const hi = q[point[1]];
      return lo + (hi - lo) * ((u - prev[0]) / (point[0] - prev[0]));
    }
    prev = point;
  }
  return q[prev[1]];
}

function sampleCount(rng: Rng, q: Quantiles, min = 0): number {
  return Math.max(min, Math.round(sampleQuantile(rng, q)));
}

// ---------- seeded randomness ----------

export type Rng = () => number;

/** mulberry32: 32-bit state, integer arithmetic only, so every host agrees on the stream. */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  const item = items[Math.min(items.length - 1, Math.floor(rng() * items.length))];
  if (item === undefined) throw new Error("pick from an empty list");
  return item;
}

function chance(rng: Rng, probability: number): boolean {
  return rng() < probability;
}

/** Keys are visited sorted, so the draw does not depend on insertion order. */
function weightedKey(rng: Rng, table: Record<string, number>): string {
  const keys = Object.keys(table).sort();
  const lastKey = keys.at(-1);
  if (lastKey === undefined) throw new Error("weighted draw over an empty table");
  const total = keys.reduce((sum, key) => sum + (table[key] ?? 0), 0);
  let u = rng() * total;
  for (const key of keys) {
    u -= table[key] ?? 0;
    if (u < 0) return key;
  }
  return lastKey;
}

function modelOf(profile: { models: Record<string, ModelProfile> }, name: string): ModelProfile {
  return profile.models[name] ?? must(Object.values(profile.models)[0], "a profile has a model");
}

function modelShares(models: Record<string, ModelProfile>): Record<string, number> {
  return Object.fromEntries(Object.entries(models).map(([name, m]) => [name, m.share]));
}

const HEX = "0123456789abcdef";

function hex(rng: Rng, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function uuid(rng: Rng): string {
  return `${hex(rng, 8)}-${hex(rng, 4)}-4${hex(rng, 3)}-a${hex(rng, 3)}-${hex(rng, 12)}`;
}

const WORDS: readonly string[] = [
  "alpha",
  "bravo",
  "charlie",
  "delta",
  "echo",
  "foxtrot",
  "golf",
  "hotel",
  "india",
  "juliet",
];

const BRANCHES: readonly string[] = ["main", "feat/synthetic", "fix/parser", "wt/generator"];

// ---------- templates ----------

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

function isJsonObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface SourceTemplates {
  /** Whole-line templates keyed by line type (codexLineType / claudeLineType labels). */
  lines: Record<string, Json>;

  /** Content-block templates spliced into `@content` arrays. */
  blocks: Record<string, Json>;
}
type Templates = Record<UsageSource, SourceTemplates>;

const SourceTemplatesSchema = v.strictObject({
  lines: v.record(v.string(), v.unknown()),
  blocks: v.record(v.string(), v.unknown()),
});

function loadTemplates(dir: string = TEMPLATES_DIR): Templates {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const out: Partial<Templates> = {};
  for (const source of USAGE_SOURCES) {
    const file = `${source}.json`;
    if (!files.includes(file)) throw new Error(`missing usage template ${file} in ${dir}`);
    const parsed = v.safeParse(
      SourceTemplatesSchema,
      parseJsonQuietly(readFileSync(path.join(dir, file), "utf8"), `usage template ${file}`),
    );
    if (!parsed.success) {
      throw new Error(`usage template ${file} must hold lines and blocks records`);
    }
    out[source] = parsed.output as SourceTemplates;
  }
  return out as Templates;
}

export const templates: Templates = loadTemplates();

const PLACEHOLDER = /^@[a-zA-Z]+$/;

/** An unknown placeholder throws, so a template typo cannot ship as content. Values from
 *  `ctx` are inserted as they are, never walked again. */
export function render(template: Json, ctx: Record<string, Json>): Json {
  if (typeof template === "string") {
    if (!PLACEHOLDER.test(template)) return template;
    const value = ctx[template.slice(1)];
    if (value === undefined) throw new Error(`template placeholder ${template} has no value`);
    return value;
  }
  if (Array.isArray(template)) return template.map((item) => render(item, ctx));
  if (isJsonObject(template)) {
    const out: JsonObject = {};
    for (const [key, value] of Object.entries(template)) out[key] = render(value, ctx);
    return out;
  }
  return template;
}

/** `@fill` maps to itself: the one placeholder that survives the first render for sizing. */
const KEEP_FILL: Record<string, Json> = { fill: "@fill" };

// ---------- filler text ----------

type FillKind = "prose" | "opaque";

/** Code points no filler may carry: readline splits a line at the first two; NEL is kept out for uniformity only. */
export const LINE_SPLITTING_CODE_POINTS: readonly string[] = ["\u2028", "\u2029", "\u0085"];

/** Written in escapes so this file stays ASCII; the shapes pasted prose and tool output carry. */
const PROSE_TOKENS: readonly string[] = [
  "the",
  "index",
  "cache",
  "rollout",
  "token",
  "usage",
  "synthetic",
  "parser",
  "please",
  "refactor",
  "module",
  "deterministic",
  "quantile",
  "session",
  "profile",
  "caf\u00e9",
  "na\u00efve",
  "\u00fcber",
  "stra\u00dfe",
  "\u65e5\u672c\u8a9e",
  "\u4e2d\u6587",
  "\u0645\u0631\u062d\u0628\u0627",
  "\u05e9\u05dc\u05d5\u05dd",
  "\u{1F600}",
  "\u{1F680}",
  "\u{1F4A1}",
  "\u2705",
  '"quoted"',
  "back\\slash",
  "C:\\Users\\dev\\proj",
  "line\nbreak",
  "tab\tstop",
  "<tag>",
  "a=b&c=d",
  "`code`",
  '{"k":1}',
];

/** Base64's alphabet: the shape of an opaque filler (a blob, a hash), drawn one character at a time. */
const OPAQUE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// node:readline, the pre-index reader, split lines at U+2028 and U+2029, so a filler holding one
// would vanish from the goldens recorded with it; a U+0085 (NEL) line survives in both readers
// and is kept out for uniformity only. Every other non-ASCII code point is welcome.
for (const token of [...PROSE_TOKENS, OPAQUE_ALPHABET]) {
  for (const cp of LINE_SPLITTING_CODE_POINTS) {
    if (token.includes(cp)) throw new Error("filler alphabet carries a line-splitting code point");
  }
}

function escapedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

const PROSE_COSTS: readonly number[] = PROSE_TOKENS.map((token) => escapedBytes(token) + 1);

/** Text whose JSON-escaped UTF-8 form is exactly `bytes` long. */
function filler(rng: Rng, bytes: number, kind: FillKind): string {
  if (bytes <= 0) return "";
  if (kind === "opaque") {
    let out = "";
    for (let i = 0; i < bytes; i++) out += OPAQUE_ALPHABET[Math.floor(rng() * 64)];
    return out;
  }
  let text = "";
  let remaining = bytes;
  for (let tries = 0; remaining > 0 && tries < bytes; tries++) {
    const i = Math.floor(rng() * PROSE_TOKENS.length);
    const cost = must(PROSE_COSTS[i], "PROSE_COSTS is indexed like PROSE_TOKENS");
    if (cost > remaining) continue;
    text += `${PROSE_TOKENS[i]} `;
    remaining -= cost;
  }
  // Spaces close the gap left when no token fits; a period replaces the last
  // one so the text never ends mid-whitespace.
  text += " ".repeat(remaining);
  return text.endsWith(" ") ? `${text.slice(0, -1)}.` : text;
}

// ---------- line rendering ----------

/** `targetBytes` excludes the trailing LF; a line already longer is left unpadded. */
function serializeSized(
  rng: Rng,
  line: Json,
  targetBytes: number,
  kind: FillKind,
  prefix: string,
): string {
  const base = JSON.stringify(render(line, { fill: prefix }));
  const pad = Math.round(targetBytes) - Buffer.byteLength(base);
  if (pad <= 0) return base;
  const lead = prefix === "" ? "" : `${prefix} `;
  const padding = pad - (escapedBytes(lead) - escapedBytes(prefix));
  return JSON.stringify(render(line, { fill: lead + filler(rng, padding, kind) }));
}

function isoTimestamp(ms: number): string {
  return new Date(Math.round(ms)).toISOString();
}

/** The UTC calendar day of an instant: the synthetic user's local day. */
function utcDay(ms: number): string {
  return isoTimestamp(ms).slice(0, 10);
}

function utcParts(ms: number): { date: string; time: string; y: string; m: string; d: string } {
  const iso = isoTimestamp(ms);
  const date = iso.slice(0, 10);
  return {
    date,
    time: iso.slice(11, 19).replaceAll(":", "-"),
    y: date.slice(0, 4),
    m: date.slice(5, 7),
    d: date.slice(8, 10),
  };
}

// ---------- the generator ----------

interface GenerateOptions {
  /** Where the tree lands: `.codex`, `.claude`, `.gemini`, and `.grok` under it. */
  root: string;

  /** The tree's byte budget in MEGABYTE units, MIN_MB to MAX_MB. */
  mb: number;

  /** The PRNG's seed: the same seed gives the same tree on every OS. */
  seed: number;

  /** The window's length, ending at `end`; DEFAULT_DAYS when omitted. */
  days?: number;

  /** The distributions to sample; the committed profile when omitted. */
  profile?: Profile;

  /** Plant the scripted edge-case sessions, forks, repeats, and needles too; on when omitted. */
  adversarial?: boolean;

  /** RFC 3339 instant with a zone (`Z` or an offset) the window ends at; DEFAULT_END, never the clock, when omitted. */
  end?: string;
}

interface GeneratedFile {
  path: string;
  source: UsageSource;
  bytes: number;
}

/**
 * Models are keyed by the RAW id the lines spell (canonicalize before comparing with a
 * reader) and days are cut in UTC. Every planted count is booked once: copies add nothing.
 */
export interface ExpectedReport {
  byModel: Map<string, ModelUsage>;
  perDay: Map<string, Map<string, ModelUsage>>;
}

type ExpectedUsage = { codex: Map<string, ExpectedReport> } & Record<
  TranscriptSourceId,
  ExpectedReport
>;

/** A structural check that the ledger's shape is a reader report's read-only roll-up. */
const _ledgerIsReport: (r: ExpectedReport) => ReadonlyUsageTotals = (r) => r;

function emptyReport(): ExpectedReport {
  return { byModel: new Map(), perDay: new Map() };
}

function addBuckets(into: Map<string, ModelUsage>, model: string, u: ModelUsage): void {
  const prev = into.get(model);
  into.set(
    model,
    prev === undefined
      ? { ...u }
      : {
          input: prev.input + u.input,
          output: prev.output + u.output,
          cacheRead: prev.cacheRead + u.cacheRead,
          cacheCreation: prev.cacheCreation + u.cacheCreation,
          events: prev.events + u.events,
        },
  );
}

/** Book one increment into the roll-up and the day's row, the way the readers' fold does. */
export function book(report: ExpectedReport, day: string, model: string, u: ModelUsage): void {
  addBuckets(report.byModel, model, u);
  let row = report.perDay.get(day);
  if (row === undefined) {
    row = new Map();
    report.perDay.set(day, row);
  }
  addBuckets(row, model, u);
}

/** The ledger with its raw model ids folded onto the readers' canonical spelling. */
export function canonicalLedger(report: ExpectedReport): ReadonlyUsageReport {
  const fold = (row: Map<string, ModelUsage>): Map<string, ModelUsage> => {
    const out = new Map<string, ModelUsage>();
    for (const [model, u] of row) addBuckets(out, canonicalModelName(model), u);
    return out;
  };
  const out = usageReport();
  out.byModel = fold(report.byModel);
  out.perDay = new Map([...report.perDay].map(([day, row]) => [day, fold(row)]));
  return out;
}

function copyReport(report: ExpectedReport): ExpectedReport {
  return {
    byModel: new Map([...report.byModel].map(([m, u]) => [m, { ...u }])),
    perDay: new Map(
      [...report.perDay].map(([d, row]) => [d, new Map([...row].map(([m, u]) => [m, { ...u }]))]),
    ),
  };
}

export interface GeneratedTree {
  /** The HOME the readers are pointed at (usageTreeEnv in goldens.ts). */
  root: string;

  /** `<root>/.codex`, the CODEX_HOME the rollouts sit under. */
  codexRoot: string;

  /** `<root>/.claude`, the CLAUDE_CONFIG_DIR the transcripts sit under. */
  claudeRoot: string;

  /** Each transcript source's reader roots that exist under the tree (TRANSCRIPT_SOURCES[id].read takes them). */
  readerRoots: Record<TranscriptSourceId, string[]>;

  /** Every file written, with its on-disk byte count. */
  files: GeneratedFile[];

  /** Distinctive strings planted inside prompt text, for the content tests. */
  markers: string[];

  /** The ledger: what was planted, as the readers should report it. */
  expected: ExpectedUsage;

  /** The earliest timestamp any line in the tree carries (unix ms, UTC). */
  firstEventMs: number;

  /** The latest timestamp any line in the tree carries (unix ms, UTC). */
  lastEventMs: number;
}

/** How many distinctive marker strings a tree can draw for prompts; a small tree uses fewer (GeneratedTree.markers). */
const MARKER_COUNT = 8;

/** A session's smallest target; MIN_MB leaves the Codex budget room for exactly one. */
const MIN_FILE_BYTES = 2_048;

/** A session's largest target, whatever the profile's ladder draws. */
const MAX_FILE_BYTES = 256 * MEGABYTE;

/** A hard stop on one turn's round trips, so a tiny line-size draw can never spin forever. */
const MAX_EVENTS_PER_TURN = 5_000;

/** The scripted edge-case sessions are the first few of each source (generateCodex); capped to fit a few-MB tree. */
const CODEX_SCRIPTED_SESSIONS = 5;

/** Claude's scripted sessions (generateClaude), under the same cap. */
const CLAUDE_SCRIPTED_SESSIONS = 3;

/** The per-session cap on a scripted session, so all of them fit a few-MB tree. */
const SCRIPTED_MAX_BYTES = 96 * 1024;

/** A single between-line gap is capped here; longer breaks are resumes, modelled apart. */
const MAX_LINE_GAP_MS = 10 * 60 * 1000;

/** A fork's copied prefix lands inside this, under READER_FORK_WINDOW_MS; its own first line waits past the window. */
const FORK_COPY_WINDOW_MS = 800;

/** The readers' orphan-fork fallback drops every token_count inside this of the session_meta. */
const READER_FORK_WINDOW_MS = 2_000;

/** The context window the turn_context and token_count lines claim for the model. */
const CODEX_MODEL_CONTEXT_WINDOW = 272_000;

/** Needles a user might paste: the readers' substring gates, inside content. */
const NEEDLES: readonly string[] = [
  '"token_count"',
  '"type":"assistant"',
  '"session_meta"',
  '"turn_context"',
  '"thread_settings_applied"',
  '"usage":{"input_tokens":999999}',
];

interface Generator {
  rng: Rng;
  profile: Profile;
  adversarial: boolean;
  markers: string[];
  markerCursor: number;
  needleCursor: number;
  files: GeneratedFile[];
  budgetUsed: number;
  startMs: number;
  dayWeights: Record<UsageSource, Record<string, number>>;
  expected: ExpectedUsage;
  firstEventMs: number;
  lastEventMs: number;
}

/** A session's file size and start instant, drawn before it is built. */
interface SessionDraw {
  bytes: number;
  start: number;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function sampleUsage(rng: Rng, model: ModelProfile): Usage {
  return {
    input: sampleCount(rng, model.input),
    output: sampleCount(rng, model.output, 1),
    cacheRead: sampleCount(rng, model.cacheRead),
    cacheWrite: sampleCount(rng, model.cacheWrite),
  };
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

/** The next planted marker, cycling, so every marker lands within the first sessions. */
function nextMarker(g: Generator): string {
  const marker = must(g.markers[g.markerCursor % g.markers.length], "the cursor wraps in range");
  g.markerCursor++;
  return marker;
}

function promptText(g: Generator): string {
  const marker = nextMarker(g);
  if (!g.adversarial || !chance(g.rng, 0.5)) return marker;
  const needle = must(NEEDLES[g.needleCursor % NEEDLES.length], "the cursor wraps in range");
  g.needleCursor++;
  return `${marker} pasted: ${needle}`;
}

function sessionStart(g: Generator, source: UsageSource): number {
  const day = Number(weightedKey(g.rng, g.dayWeights[source]));
  return g.startMs + day * MILLISECONDS_PER_DAY + g.rng() * MILLISECONDS_PER_DAY;
}

function nextFileBytes(g: Generator, source: UsageSource, budget: number): number {
  const remaining = budget - g.budgetUsed;
  const drawn = sampleQuantile(g.rng, g.profile[source].fileBytes);
  return Math.max(MIN_FILE_BYTES, Math.min(MAX_FILE_BYTES, drawn, remaining));
}

function lineGap(g: Generator, source: UsageSource): number {
  return Math.min(MAX_LINE_GAP_MS, sampleQuantile(g.rng, g.profile[source].gapMs));
}

/** `charged`: what the file costs the byte budget, its own bytes unless the caller says otherwise. */
function writeBytes(
  g: Generator,
  source: UsageSource,
  file: string,
  body: Uint8Array,
  charged: number = body.byteLength,
): GeneratedFile {
  mkdirSync(path.dirname(file), { recursive: true });
  // Exclusive: the root was empty when generation began, so an existing file is a bug.
  writeFileSync(file, body, { flag: "wx" });
  const entry = { path: file, source, bytes: body.byteLength };
  g.files.push(entry);
  g.budgetUsed += charged;
  return entry;
}

function writeText(g: Generator, source: UsageSource, file: string, body: string): GeneratedFile {
  return writeBytes(g, source, file, Buffer.from(body, "utf8"));
}

/** Every instant one line carries: its top-level `timestamp` and the nested numeric ones
 *  (`started_at`, `completed_at_ms`, ...), which a fork copy keeps from the parent. */
interface LineStamps {
  outer?: number;
  nested: number[];
}

function spanOf(stamps: Iterable<LineStamps>): { first: number; last: number } {
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const { outer, nested } of stamps) {
    for (const ms of outer === undefined ? nested : [outer, ...nested]) {
      first = Math.min(first, ms);
      last = Math.max(last, ms);
    }
  }
  return { first, last };
}

/**
 * The span a tree reports is folded from a buffer only when it is WRITTEN (noteSpan), so a
 * discarded session, a popped line, or an unemitted instant never moves it. Bytes count the LF.
 */
class LineBuffer {
  readonly lines: string[] = [];
  readonly stamps: LineStamps[] = [];
  bytes = 0;

  push(line: string, stamps: LineStamps): void {
    this.lines.push(line);
    this.stamps.push({
      outer: stamps.outer === undefined ? undefined : Math.round(stamps.outer),
      nested: stamps.nested.map((ms) => Math.round(ms)),
    });
    this.bytes += Buffer.byteLength(line) + 1;
  }

  pop(): string | undefined {
    const line = this.lines.pop();
    this.stamps.pop();
    if (line !== undefined) this.bytes -= Buffer.byteLength(line) + 1;
    return line;
  }

  body(): string {
    return this.lines.length === 0 ? "" : `${this.lines.join("\n")}\n`;
  }

  pairs(): (readonly [string, LineStamps])[] {
    return this.lines.map((line, i) => [
      line,
      must(this.stamps[i], "push() and pop() move a line and its stamps together"),
    ]);
  }

  noteSpan(g: Generator): void {
    const { first, last } = spanOf(this.stamps);
    g.firstEventMs = Math.min(g.firstEventMs, first);
    g.lastEventMs = Math.max(g.lastEventMs, last);
  }
}

/** Every placeholder a template fills with an instant; durations are not instants. */
const INSTANT_PLACEHOLDERS = ["ts", "startedMs", "nowMs"] as const;

type InstantPlaceholder = (typeof INSTANT_PLACEHOLDERS)[number];
const TEMPLATE_INSTANTS = new Map<Json, InstantPlaceholder[]>();

function templateInstants(template: Json): InstantPlaceholder[] {
  let found = TEMPLATE_INSTANTS.get(template);
  if (found === undefined) {
    const text = JSON.stringify(template);
    found = INSTANT_PLACEHOLDERS.filter((name) => text.includes(`"@${name}"`));
    TEMPLATE_INSTANTS.set(template, found);
  }
  return found;
}

function lineStamps(template: Json, ctx: Record<string, Json>): LineStamps {
  const instants = templateInstants(template);
  const nested: number[] = [];
  for (const name of instants) {
    if (name !== "ts") nested.push(ctx[name] as number);
  }
  return { outer: instants.includes("ts") ? Date.parse(ctx.ts as string) : undefined, nested };
}

interface LineOptions {
  /** The line's target size; sampled from the profile's bytesPerLine for its type when omitted. */
  bytes?: number;

  /** Prose or opaque filler; prose when omitted. */
  kind?: FillKind;

  /** The clock advance before this line, instead of a sampled gap. */
  gapMs?: number;

  /** Context keys rendered into the template over the generated defaults. */
  extra?: Record<string, Json>;

  /** Leads the filled text: a marker or needle inside a prompt. */
  prefix?: string;

  /** Insert or reorder top-level keys after rendering (a fork's parent id, a subagent's id). */
  reshape?: (line: JsonObject) => JsonObject;
}

/** A line's size: the caller's, else drawn from the ladder for its type (the file's, for a type
 *  without one). */
function lineBytes(
  g: Generator,
  profile: SourceProfile,
  type: string,
  bytes: number | undefined,
): number {
  if (bytes !== undefined) return bytes;
  return sampleQuantile(g.rng, profile.bytesPerLine[type] ?? profile.fileBytes);
}

/** How one turn is sized: the last turn fills the session to its sampled file size. */
interface TurnPlan {
  first: boolean;
  last: boolean;
  targetBytes: number;
}

// ----- Codex -----

interface CodexSession {
  id: string;
  metaMs: number;
  provider: string;
  buffer: LineBuffer;
  forkedFrom?: string;
}

interface CodexState {
  /** The running line number, advanced per line and written only when withOrdinal. */
  ordinal: number;

  /** The session clock, advanced by a sampled or a given gap before each line. */
  nowMs: number;

  /** The cumulative usage a token_count snapshot reports for the thread. */
  totals: Usage;

  /** The current turn's id, shared by every line of the turn. */
  turnId: string;

  /** The RAW model id the lines spell (canonicalize before comparing with a reader). */
  model: string;

  /** The working directory the session_meta and turn_context lines name. */
  cwd: string;

  /** The `git` block the templates render where a line carries one, fixed per session. */
  git: Json;

  /** `ordinal` and `item_completed` arrived with newer Codex releases; older rollouts lack them. */
  withOrdinal: boolean;

  /** `token_usage_record` is newer still; the profile's share decides how often it appears. */
  withUsageRecord: boolean;

  /** The floor on token_count repeats (2 for the scripted re-emitting session). */
  minCountRepeats: number;
}

function codexUsageJson(u: Usage): Json {
  return {
    input_tokens: u.input,
    cached_input_tokens: u.cacheRead,
    cache_write_input_tokens: u.cacheWrite,
    output_tokens: u.output,
    reasoning_output_tokens: Math.floor(u.output * 0.4),
    total_tokens: u.input + u.output,
  };
}

function codexLine(
  g: Generator,
  session: CodexSession,
  state: CodexState,
  type: string,
  opts: LineOptions = {},
): void {
  const template = templates.codex.lines[type];
  if (template === undefined) throw new Error(`no codex template for ${type}`);
  const profile = g.profile.codex;
  state.nowMs += opts.gapMs ?? lineGap(g, "codex");
  state.ordinal++;
  const ctx: Record<string, Json> = {
    ...KEEP_FILL,
    ts: isoTimestamp(state.nowMs),
    ordinal: state.ordinal,
    sessionId: session.id,
    turnId: state.turnId,
    id: `rs_${hex(g.rng, 48)}`,
    callId: `call_${hex(g.rng, 24)}`,
    compHash: hex(g.rng, 16),
    model: state.model,
    cwd: state.cwd,
    date: utcParts(state.nowMs).date,
    startedMs: Math.round(state.nowMs - 1_000),
    nowMs: Math.round(state.nowMs),
    contextWindow: CODEX_MODEL_CONTEXT_WINDOW,
    provider: session.provider,
    git: state.git,
    ...opts.extra,
  };
  let rendered = render(template, ctx);
  if (isJsonObject(rendered)) {
    if (!state.withOrdinal) delete rendered.ordinal;
    if (opts.reshape !== undefined) rendered = opts.reshape(rendered);
  }
  const target = lineBytes(g, profile, type, opts.bytes);
  session.buffer.push(
    serializeSized(g.rng, rendered, target, opts.kind ?? "prose", opts.prefix ?? ""),
    lineStamps(template, ctx),
  );
}

function codexMessage(
  g: Generator,
  session: CodexSession,
  state: CodexState,
  role: string,
  prefix = "",
): void {
  const block = role === "assistant" ? "output_text" : "input_text";
  codexLine(g, session, state, `response_item/message/${role}`, {
    prefix,
    extra: { content: [templates.codex.blocks[block] ?? null] },
  });
}

function codexItemCompleted(
  g: Generator,
  session: CodexSession,
  state: CodexState,
  item: Json,
): void {
  if (!state.withOrdinal) return;
  codexLine(g, session, state, "event_msg/item_completed", { extra: { item } });
}

/** The session's own session_meta line; a resume re-emits it with the same ids. The first
 *  one stamps the session start itself, which is also the rollout filename's timestamp. */
function codexSessionMeta(
  g: Generator,
  session: CodexSession,
  state: CodexState,
  first: boolean,
): void {
  const forkedFrom = session.forkedFrom;
  codexLine(g, session, state, "session_meta", {
    gapMs: first ? 0 : undefined,
    reshape:
      forkedFrom === undefined
        ? undefined
        : (line) => {
            const payload = line.payload;
            if (isJsonObject(payload)) {
              // forked_from_id sits before model_provider in the writer's key order.
              const provider = payload.model_provider ?? null;
              delete payload.model_provider;
              line.payload = {
                ...payload,
                forked_from_id: forkedFrom,
                model_provider: provider,
              };
            }
            return line;
          },
  });
}

/** Book one Codex round trip's usage the way readCodexSessions prices it. */
function expectCodex(
  g: Generator,
  session: CodexSession,
  ms: number,
  model: string,
  last: Usage,
): void {
  let report = g.expected.codex.get(session.provider);
  if (report === undefined) {
    report = emptyReport();
    g.expected.codex.set(session.provider, report);
  }
  book(report, utcDay(ms), model, {
    input: last.input - last.cacheRead,
    output: last.output,
    cacheRead: last.cacheRead,
    cacheCreation: 0,
    events: 1,
  });
}

/** The token_count is what the readers price, so it alone is booked into the expected report. */
function codexRoundTrip(
  g: Generator,
  session: CodexSession,
  state: CodexState,
  model: ModelProfile,
  final: boolean,
): void {
  const share = g.profile.codex.lineTypeShare;
  const last = sampleUsage(g.rng, model);
  last.cacheRead = Math.min(last.cacheRead, last.input);
  state.totals = addUsage(state.totals, last);
  const usageRecord = (): void => {
    if (!state.withUsageRecord) return;
    codexLine(g, session, state, "token_usage_record", {
      extra: {
        usage: codexUsageJson(last),
        turnUsage: codexUsageJson(last),
        threadUsage: codexUsageJson(state.totals),
        responseId: `resp_${hex(g.rng, 32)}`,
      },
    });
  };

  codexLine(g, session, state, "response_item/reasoning", { kind: "opaque" });
  codexItemCompleted(g, session, state, {
    type: "reasoning",
    id: `item_${hex(g.rng, 12)}`,
    summary_text: [],
    raw_content: [],
  });
  if (chance(g.rng, 0.5)) codexLine(g, session, state, "event_msg/agent_reasoning");
  if (final) {
    codexMessage(g, session, state, "assistant");
    codexLine(g, session, state, "event_msg/agent_message");
    codexItemCompleted(g, session, state, {
      type: "agent_message",
      id: `item_${hex(g.rng, 12)}`,
      content: [],
      phase: "final_answer",
    });
    usageRecord();
  } else {
    const tool = weightedKey(g.rng, {
      custom: share["response_item/custom_tool_call"] ?? 1,
      function: share["response_item/function_call"] ?? 0.05,
      mcp: share["event_msg/mcp_tool_call_end"] ?? 0.05,
    });
    if (tool === "custom") {
      codexLine(g, session, state, "response_item/custom_tool_call");
      usageRecord();
      codexItemCompleted(g, session, state, {
        type: "command_execution",
        id: `item_${hex(g.rng, 12)}`,
        process_id: String(1000 + Math.floor(g.rng() * 60000)),
        command: ["bash", "-lc", "@fill"],
        cwd: state.cwd,
        parsed_cmd: [],
        source: "agent",
        status: "completed",
        stdout: "",
        stderr: "",
        aggregated_output: "",
        exit_code: 0,
        duration: { secs: 0, nanos: 120000000 },
        formatted_output: "",
      });
      codexLine(g, session, state, "response_item/custom_tool_call_output");
    } else if (tool === "function") {
      codexLine(g, session, state, "response_item/function_call");
      usageRecord();
      codexLine(g, session, state, "response_item/function_call_output");
    } else {
      usageRecord();
      codexLine(g, session, state, "event_msg/mcp_tool_call_end");
    }
  }
  const info: Json = {
    total_token_usage: codexUsageJson(state.totals),
    last_token_usage: codexUsageJson(last),
    model_context_window: CODEX_MODEL_CONTEXT_WINDOW,
  };
  // A resumed or re-emitted count repeats the exact info; the readers book it once.
  const repeats = g.adversarial
    ? sampleCount(g.rng, g.profile.codex.repeatsPerUsageKey, state.minCountRepeats)
    : 1;
  for (let i = 0; i < repeats; i++) {
    codexLine(g, session, state, "event_msg/token_count", { extra: { info } });
    if (i === 0) expectCodex(g, session, state.nowMs, state.model, last);
  }
}

/** File and line sizes both follow the profile and the event count per file emerges, as it
 *  does in a rollout: the LAST turn runs until the file reaches its sampled size, capped at
 *  MAX_EVENTS_PER_TURN round trips. */
function codexTurn(g: Generator, session: CodexSession, state: CodexState, plan: TurnPlan): void {
  const profile = g.profile.codex;
  state.turnId = uuid(g.rng);
  if (!plan.first) {
    codexLine(g, session, state, "event_msg/task_started");
    if (chance(g.rng, 0.15)) {
      state.model = weightedKey(g.rng, modelShares(profile.models));
      codexLine(g, session, state, "event_msg/thread_settings_applied", {
        extra: { threadSettings: { model: state.model, effort: "high" } },
      });
    }
    codexLine(g, session, state, "turn_context");
    codexMessage(g, session, state, "user", promptText(g));
    codexLine(g, session, state, "event_msg/user_message", { prefix: promptText(g) });
  }
  const model = modelOf(profile, state.model);
  const events = sampleCount(g.rng, profile.usageEventsPerTurn, 1);
  for (let i = 0; i < MAX_EVENTS_PER_TURN; i++) {
    const reached = session.buffer.bytes >= plan.targetBytes;
    const last = reached || (!plan.last && i === events - 1) || i === MAX_EVENTS_PER_TURN - 1;
    codexRoundTrip(g, session, state, model, last);
    if (last) break;
  }
  codexLine(g, session, state, "event_msg/task_complete", {
    extra: { durationMs: Math.round(state.nowMs - session.metaMs) },
  });
}

interface CodexSessionOptions {
  /** The parent whose items are copied first, the way a fork persists. */
  forkOf?: CodexSession;

  /** A break of this length before the second turn (a resume), forcing at least two turns. */
  spanMs?: number;

  /** Write every token_count at least twice (a re-emitted count the readers must book once). */
  repeatCounts?: boolean;

  /** Paste this needle into the opening prompt (the fork parent carries "session_meta"). */
  needle?: string;
}

/** The running totals a copied token_count carries, so the fork's own counts continue from them. */
function tokenCountTotals(parsed: JsonObject): Usage | undefined {
  const payload = parsed.payload;
  if (!isJsonObject(payload) || payload.type !== "token_count" || !isJsonObject(payload.info)) {
    return undefined;
  }
  const totals = payload.info.total_token_usage;
  if (!isJsonObject(totals)) return undefined;
  return {
    input: Number(totals.input_tokens ?? 0),
    output: Number(totals.output_tokens ?? 0),
    cacheRead: Number(totals.cached_input_tokens ?? 0),
    cacheWrite: Number(totals.cache_write_input_tokens ?? 0),
  };
}

/** A fork persists the parent's rollout ITEMS (never a session_meta; filtered on the parsed type,
 *  so a prompt that pasted the word is still an item) in one batch under fresh outer timestamps;
 *  nested instants stay the parent's. Its totals continue from the prefix. */
function codexCopyForkPrefix(
  g: Generator,
  session: CodexSession,
  state: CodexState,
  parent: CodexSession,
): void {
  const copied = parent.buffer
    .pairs()
    .map(([line, stamps]) => ({ parsed: JSON.parse(line) as JsonObject, nested: stamps.nested }))
    .filter(({ parsed }) => parsed.type !== "session_meta");
  let copyMs = state.nowMs;
  const step = FORK_COPY_WINDOW_MS / Math.max(1, copied.length);
  for (const { parsed, nested } of copied) {
    copyMs += step * g.rng();
    parsed.timestamp = isoTimestamp(copyMs);
    session.buffer.push(JSON.stringify(parsed), { outer: copyMs, nested });
    const totals = tokenCountTotals(parsed);
    if (totals !== undefined) state.totals = totals;
  }
  state.ordinal += copied.length;
  state.nowMs = state.nowMs + READER_FORK_WINDOW_MS + 1_000 + g.rng() * 5_000;
}

/** A fresh session's opening lines, through its first prompt. */
function codexOpening(
  g: Generator,
  session: CodexSession,
  state: CodexState,
  needle: string | undefined,
): void {
  codexLine(g, session, state, "event_msg/task_started");
  for (let i = 0; i < 3; i++) codexMessage(g, session, state, "developer");
  codexMessage(g, session, state, "user");
  codexLine(g, session, state, "world_state");
  codexLine(g, session, state, "turn_context");
  const prompt = needle === undefined ? promptText(g) : `${nextMarker(g)} pasted: ${needle}`;
  codexMessage(g, session, state, "user", prompt);
}

/** The break before a turn: the forced span before the second turn, else a sampled resume, else
 *  none. */
function codexResumeGapMs(
  g: Generator,
  opts: CodexSessionOptions,
  turn: number,
  turns: number,
): number {
  if (opts.spanMs !== undefined && turn === 1) return opts.spanMs;
  if (chance(g.rng, g.profile.codex.resumeShare / Math.max(1, turns - 1))) {
    return RESUME_GAP_MS + g.rng() * 6 * RESUME_GAP_MS;
  }
  return 0;
}

/** The turns, each sized so the last one fills the session to `targetBytes`. */
function codexTurns(
  g: Generator,
  session: CodexSession,
  state: CodexState,
  targetBytes: number,
  opts: CodexSessionOptions,
): void {
  const minTurns = opts.spanMs === undefined ? 1 : 2;
  const turns = sampleCount(g.rng, g.profile.codex.turnsPerSession, minTurns);
  const perTurn = targetBytes / turns;
  for (let turn = 0; turn < turns; turn++) {
    if (turn > 0) {
      const resumed = codexResumeGapMs(g, opts, turn, turns);
      if (resumed > 0) {
        // Codex appends a fresh session_meta when a session is resumed; the readers
        // honor only the first.
        state.nowMs += resumed;
        codexSessionMeta(g, session, state, false);
      }
    }
    const lastTurn = turn === turns - 1;
    codexTurn(g, session, state, {
      first: turn === 0 && opts.forkOf === undefined,
      last: lastTurn,
      targetBytes: lastTurn ? targetBytes : session.buffer.bytes + perTurn,
    });
    // A forced span still gets its second turn when the first already filled the file.
    const spanPending = opts.spanMs !== undefined && turn === 0;
    if (session.buffer.bytes >= targetBytes && !spanPending) break;
  }
}

/** Build one Codex session; `forkOf` copies the parent's items first, the way a fork persists. */
function codexSession(
  g: Generator,
  targetBytes: number,
  startMs: number,
  opts: CodexSessionOptions = {},
): CodexSession {
  const profile = g.profile.codex;
  const session: CodexSession = {
    id: uuid(g.rng),
    metaMs: startMs,
    provider: pick(g.rng, ["copilot-env", "openai", "copilot-env", "azure"]),
    buffer: new LineBuffer(),
    forkedFrom: opts.forkOf?.id,
  };
  const share = profile.lineTypeShare;
  const usageRecordShare =
    (share.token_usage_record ?? 0) / Math.max(share["event_msg/token_count"] ?? 1, Number.EPSILON);
  const state: CodexState = {
    ordinal: 0,
    nowMs: startMs,
    totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    turnId: uuid(g.rng),
    model: weightedKey(g.rng, modelShares(profile.models)),
    cwd: `/home/user/projects/${pick(g.rng, WORDS)}-${pick(g.rng, WORDS)}`,
    git: {
      commit_hash: hex(g.rng, 40),
      branch: pick(g.rng, BRANCHES),
      repository_url: `https://example.invalid/${pick(g.rng, WORDS)}/${pick(g.rng, WORDS)}.git`,
    },
    withOrdinal: chance(g.rng, 0.5),
    withUsageRecord: chance(g.rng, Math.min(1, usageRecordShare)),
    minCountRepeats: opts.repeatCounts === true ? 2 : 1,
  };
  codexSessionMeta(g, session, state, true);
  if (opts.forkOf === undefined) {
    codexOpening(g, session, state, opts.needle);
  } else {
    codexCopyForkPrefix(g, session, state, opts.forkOf);
  }
  codexTurns(g, session, state, targetBytes, opts);
  return session;
}

function codexRolloutPath(codexHome: string, session: CodexSession, archived: boolean): string {
  const parts = utcParts(session.metaMs);
  const name = `rollout-${parts.date}T${parts.time}-${session.id}.jsonl`;
  return archived
    ? path.join(codexHome, "archived_sessions", `${name}.zst`)
    : path.join(codexHome, "sessions", parts.y, parts.m, parts.d, name);
}

function writeCodexSession(
  g: Generator,
  codexHome: string,
  session: CodexSession,
  opts: { torn?: boolean; archived?: boolean } = {},
): GeneratedFile {
  session.buffer.noteSpan(g);
  let body = session.buffer.body();
  if (opts.torn === true) {
    // A crash mid-write leaves the tail unterminated: half a token_count line and
    // no LF. Its gate word is present, its JSON is not.
    const lines = session.buffer.lines;
    const source = must(
      lines.findLast((line) => line.includes('"token_count"')) ?? lines.at(-1),
      "a torn session has at least one line",
    );
    body += source.slice(0, Math.max(8, Math.floor(source.length / 2)));
  }
  if (opts.archived === true) {
    // Charged to the budget inflated: zstd encoders differ per runtime (the digest inflates a
    // member for the same reason), and a charge that moved would shift every file after this one.
    const inflated = Buffer.from(body, "utf8");
    const file = codexRolloutPath(codexHome, session, true);
    return writeBytes(g, "codex", file, zstdCompressSync(inflated), inflated.byteLength);
  }
  return writeText(g, "codex", codexRolloutPath(codexHome, session, false), body);
}

/** A deep copy of the Codex expected reports, so a session can be built and then disowned. */
function snapshotCodexExpected(expected: Map<string, ExpectedReport>): Map<string, ExpectedReport> {
  return new Map([...expected].map(([provider, report]) => [provider, copyReport(report)]));
}

/** The first CODEX_SCRIPTED_SESSIONS sessions of an adversarial tree, one edge case each; returns
 *  the session later forks copy, when this is it. */
function writeScriptedCodexSession(
  g: Generator,
  codexHome: string,
  index: number,
  draw: SessionDraw,
  forkParent: CodexSession | undefined,
): CodexSession | undefined {
  const { bytes, start } = draw;
  switch (index) {
    case 0: {
      // Resumed 26 hours later, so it crosses local midnight in every zone, with every
      // count re-emitted. The torn tail lands here too, and an archived copy sits beside
      // the live file.
      const session = codexSession(g, bytes, start, {
        spanMs: 26 * 60 * 60 * 1000,
        repeatCounts: true,
      });
      writeCodexSession(g, codexHome, session, { torn: true });
      writeCodexSession(g, codexHome, session, { archived: true });
      return undefined;
    }
    case 1: {
      // The parent a fork will copy: its opening prompt pastes the word "session_meta", so
      // a copy that filtered items by substring instead of by type would lose it.
      const parent = codexSession(g, bytes, start, { needle: '"session_meta"' });
      writeCodexSession(g, codexHome, parent);
      return parent;
    }
    case 2: {
      const parent = must(forkParent, "the fork parent is scripted first");
      const fork = codexSession(g, bytes, parent.metaMs + 10 * 60 * 1000, { forkOf: parent });
      writeCodexSession(g, codexHome, fork);
      return undefined;
    }
    case 3: {
      // A fork whose parent was deleted: only the batch-write window tells the
      // copied prefix apart. The ghost's usage is booked nowhere, since no file
      // carries it as its own, so the bookings its build made are rolled back.
      const before = snapshotCodexExpected(g.expected.codex);
      // The ghost is resumed, so its re-emitted session_meta exercises the item filter.
      const ghost = codexSession(g, Math.min(bytes, 64 * 1024), start, {
        spanMs: 2 * RESUME_GAP_MS,
      });
      g.expected.codex = before;
      const fork = codexSession(g, bytes, ghost.metaMs + 30 * 60 * 1000, { forkOf: ghost });
      writeCodexSession(g, codexHome, fork);
      return undefined;
    }
    case 4: {
      // Archived only: the compressed copy is the sole record of this session.
      writeCodexSession(g, codexHome, codexSession(g, bytes, start), { archived: true });
      return undefined;
    }
  }
  throw new Error(`no scripted codex session ${index}`);
}

/** A plain session or, adversarially with a parent to copy, a fork of it an hour on. */
function writeCodexSessionOrFork(
  g: Generator,
  codexHome: string,
  draw: SessionDraw,
  forkParent: CodexSession | undefined,
): void {
  if (g.adversarial && forkParent !== undefined && chance(g.rng, g.profile.codex.forkShare)) {
    const fork = codexSession(g, draw.bytes, forkParent.metaMs + 60 * 60 * 1000, {
      forkOf: forkParent,
    });
    writeCodexSession(g, codexHome, fork);
    return;
  }
  writeCodexSession(g, codexHome, codexSession(g, draw.bytes, draw.start));
}

function generateCodex(g: Generator, codexHome: string, budget: number): void {
  let index = 0;
  let forkParent: CodexSession | undefined;
  while (g.budgetUsed < budget - MIN_FILE_BYTES) {
    const scripted = g.adversarial && index < CODEX_SCRIPTED_SESSIONS ? index : -1;
    const drawn = nextFileBytes(g, "codex", budget);
    const bytes = scripted >= 0 ? Math.min(drawn, SCRIPTED_MAX_BYTES) : drawn;
    const start = sessionStart(g, "codex");
    if (scripted >= 0) {
      const parent = writeScriptedCodexSession(
        g,
        codexHome,
        scripted,
        { bytes, start },
        forkParent,
      );
      if (parent !== undefined) forkParent = parent;
    } else {
      writeCodexSessionOrFork(g, codexHome, { bytes, start }, forkParent);
    }
    index++;
  }
}

// ----- Claude -----

interface ClaudeSession {
  /** The session UUID the session's own lines name as sessionId; a top-level file's basename. */
  id: string;

  /** The project slug directory the file sits under. */
  slug: string;

  /** The whole file as written so far, the header lines included. */
  buffer: LineBuffer;

  /** Conversation lines (everything but the file header), what a resume copies. */
  body: LineBuffer;

  /** The final streamed line a truncated original never wrote; the resume carries it. */
  pendingFinal?: PendingLine;

  /** The previous conversation line's uuid, the next line's parentUuid; "" before the first. */
  lastUuid: string;

  /** The clock at the first line; a resume's starts RESUME_GAP_MS or more past the original's endMs. */
  startMs: number;

  /** The clock after the last turn written. */
  endMs: number;
}

/** A line held back from its file, with the booking it will owe once written. */
interface PendingLine {
  text: string;
  ms: number;
  model: string;
  delta: Usage;
}

interface ClaudeState {
  nowMs: number;
  model: string;
  cwd: string;
  agentId?: string;
  version: string;
  branch: string;
  slugWord: string;
}

interface ClaudeLineOptions extends LineOptions {
  /** Header lines carry no timestamp and do not advance the clock. */
  header?: boolean;
}

/** A subagent line's `agentId` sits after parentUuid and isSidechain, in the writer's key order. */
function withAgentId(rendered: JsonObject, agentId: string): JsonObject {
  const { parentUuid, isSidechain, ...rest } = rendered;
  return { parentUuid: parentUuid ?? null, isSidechain: isSidechain ?? null, agentId, ...rest };
}

function claudeLine(
  g: Generator,
  session: ClaudeSession,
  state: ClaudeState,
  type: string,
  opts: ClaudeLineOptions = {},
): string {
  const template = templates.claude.lines[type];
  if (template === undefined) throw new Error(`no claude template for ${type}`);
  const profile = g.profile.claude;
  if (opts.header !== true) state.nowMs += lineGap(g, "claude");
  const lineUuid = uuid(g.rng);
  const ctx: Record<string, Json> = {
    ...KEEP_FILL,
    ts: isoTimestamp(state.nowMs),
    uuid: lineUuid,
    parentUuid: session.lastUuid === "" ? null : session.lastUuid,
    sessionId: session.id,
    model: state.model,
    cwd: state.cwd,
    slug: state.slugWord,
    version: state.version,
    branch: state.branch,
    isSidechain: state.agentId !== undefined,
    promptId: uuid(g.rng),
    toolUseId: `toolu_${hex(g.rng, 24)}`,
    messageId: `msg_${hex(g.rng, 24)}`,
    text: "",
    ...opts.extra,
  };
  let rendered = render(template, ctx);
  if (isJsonObject(rendered)) {
    const conversation = type === "assistant" || type.startsWith("user");
    if (state.agentId !== undefined && conversation) {
      rendered = withAgentId(rendered, state.agentId);
    }
    if (opts.reshape !== undefined) rendered = opts.reshape(rendered);
  }
  const target = lineBytes(g, profile, type, opts.bytes);
  const line = serializeSized(g.rng, rendered, target, opts.kind ?? "prose", opts.prefix ?? "");
  const stamps = lineStamps(template, ctx);
  session.buffer.push(line, stamps);
  if (opts.header !== true) {
    session.body.push(line, stamps);
    session.lastUuid = lineUuid;
  }
  return line;
}

function claudeUsageJson(u: Usage, output: number): Json {
  return {
    input_tokens: u.input,
    cache_creation_input_tokens: u.cacheWrite,
    cache_read_input_tokens: u.cacheRead,
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: Math.floor(output * 0.3) },
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: u.cacheWrite,
    },
    inference_geo: "us",
    iterations: [],
    speed: "standard",
  };
}

/** Book one Claude line's delta the way readClaudeSessions prices it (cache write is cacheCreation). */
function expectClaude(g: Generator, ms: number, model: string, delta: Usage, first: boolean): void {
  book(g.expected.claude, utcDay(ms), model, {
    input: delta.input,
    output: delta.output,
    cacheRead: delta.cacheRead,
    cacheCreation: delta.cacheWrite,
    events: first ? 1 : 0,
  });
}

/** The content block of a message's `i`th line: a thinking block opens a multi-line message, a
 *  final message ends in text, and otherwise a tool call four times in five. */
function claudeBlock(g: Generator, i: number, repeats: number, final: boolean): string {
  const isLast = i === repeats - 1;
  if (i === 0 && repeats > 1) return "thinking";
  if (isLast && final) return "text";
  if (chance(g.rng, 0.8)) return "tool_use";
  return "text";
}

/** One content block, rendered. */
function claudeContentBlock(g: Generator, block: string, toolUseId: string): Json {
  // An unescaped needle: a nested object whose key and value spell a reader gate.
  const needle = g.adversarial && chance(g.rng, 0.3);
  const ctx: Record<string, Json> = {
    ...KEEP_FILL,
    toolUseId,
    toolName: pick(g.rng, ["Bash", "Read", "Edit", "Grep", "Agent", "Write"]),
    toolInput: needle
      ? { command: "@fill", filter: { type: "assistant", token_count: 1 } }
      : { command: "@fill" },
    signature: hex(g.rng, 64),
  };
  return render(templates.claude.blocks[block] ?? null, ctx);
}

/** The tool's result line and, now and then, the hook attachment that follows it. */
function claudeToolResult(
  g: Generator,
  session: ClaudeSession,
  state: ClaudeState,
  toolUseId: string,
): void {
  claudeLine(g, session, state, "user/tool_result", { extra: { toolUseId } });
  if (!chance(g.rng, 0.3)) return;
  claudeLine(g, session, state, "attachment", {
    extra: {
      attachment: {
        type: "hook_success",
        hookName: "PostToolUse:Bash",
        toolUseID: toolUseId,
        hookEvent: "PostToolUse",
        content: "@fill",
        stdout: "",
        stderr: "",
        exitCode: 0,
        command: "deno lint",
        durationMs: 120,
      },
    },
  });
}

/** One assistant message as it streams: what its lines share, and what the stream has booked. */
interface ClaudeStream {
  /** Shared by every line of the message. */
  messageId: string;

  /** The message's usage; the output is what the snapshots climb to. */
  usage: Usage;

  /** How many lines the message streams. */
  repeats: number;

  /** Whether the output snapshot rises line by line, else every line carries the final count. */
  growing: boolean;

  /** A final message ends in text, not a tool call. */
  final: boolean;

  /** The id of the latest tool call, which its result line answers. */
  toolUseId: string;

  /** The highest output snapshot written so far, so a line's delta is its growth. */
  booked: number;
}

/** The `i`th streamed line of a message: its block, the line as written, and the usage it adds. */
function claudeStreamedLine(
  g: Generator,
  session: ClaudeSession,
  state: ClaudeState,
  stream: ClaudeStream,
  i: number,
): { block: string; line: string; delta: Usage } {
  const { usage, repeats } = stream;
  const isLast = i === repeats - 1;
  const block = claudeBlock(g, i, repeats, stream.final);
  const snapshot = stream.growing
    ? Math.max(1, Math.round(usage.output * ((i + 1) / repeats)))
    : usage.output;
  if (block === "tool_use") stream.toolUseId = `toolu_${hex(g.rng, 24)}`;
  const content = claudeContentBlock(g, block, stream.toolUseId);
  let stopReason: Json = null;
  if (isLast) stopReason = block === "tool_use" ? "tool_use" : "end_turn";
  const line = claudeLine(g, session, state, "assistant", {
    extra: {
      messageId: stream.messageId,
      content: [content],
      usage: claudeUsageJson(usage, snapshot),
      stopReason,
      apiBlockIndex: i,
    },
  });
  const delta: Usage =
    i === 0
      ? { ...usage, output: snapshot }
      : { input: 0, cacheRead: 0, cacheWrite: 0, output: Math.max(0, snapshot - stream.booked) };
  stream.booked = Math.max(stream.booked, snapshot);
  return { block, line, delta };
}

/**
 * Booked the way readClaudeSessions prices a message id: the first snapshot, then each
 * positive delta on its line's day. With `truncate` the last line is held in `pendingFinal`.
 */
function claudeMessage(
  g: Generator,
  session: ClaudeSession,
  state: ClaudeState,
  model: ModelProfile,
  final: boolean,
  truncate: boolean,
): void {
  const profile = g.profile.claude;
  const usage = sampleUsage(g.rng, model);
  // A truncated message needs a line to hold back, so it streams at least two.
  const repeats = sampleCount(g.rng, profile.repeatsPerUsageKey, truncate ? 2 : 1);
  const growing = chance(g.rng, profile.growingSnapshotShare);
  const messageId = `msg_${hex(g.rng, 24)}`;
  const stream: ClaudeStream = {
    messageId,
    usage,
    repeats,
    growing,
    final,
    toolUseId: "",
    booked: 0,
  };
  for (let i = 0; i < repeats; i++) {
    const { block, line, delta } = claudeStreamedLine(g, session, state, stream, i);
    if (truncate && i === repeats - 1) {
      session.buffer.pop();
      session.body.pop();
      session.pendingFinal = { text: line, ms: state.nowMs, model: state.model, delta };
      return;
    }
    // An exact repeat adds nothing and the readers skip it outright, touching no day.
    if (i === 0 || delta.output > 0) expectClaude(g, state.nowMs, state.model, delta, i === 0);
    if (block === "tool_use") claudeToolResult(g, session, state, stream.toolUseId);
  }
}

/** One turn; the last turn fills the session to its sampled file size (see codexTurn). */
function claudeTurn(
  g: Generator,
  session: ClaudeSession,
  state: ClaudeState,
  plan: TurnPlan,
  truncate: boolean,
): void {
  const profile = g.profile.claude;
  claudeLine(g, session, state, "user/prompt", { prefix: promptText(g) });
  claudeLine(g, session, state, "attachment", {
    extra: { attachment: { type: "total_tokens_reminder", text: "@fill" } },
  });
  if (plan.first) claudeLine(g, session, state, "ai-title", { header: true });
  if (chance(g.rng, 0.3)) claudeLine(g, session, state, "queue-operation", { header: true });
  if (chance(g.rng, 0.1)) state.model = weightedKey(g.rng, modelShares(profile.models));
  const model = modelOf(profile, state.model);
  const events = sampleCount(g.rng, profile.usageEventsPerTurn, 1);
  for (let i = 0; i < MAX_EVENTS_PER_TURN; i++) {
    const reached = session.buffer.bytes >= plan.targetBytes;
    const last = reached || (!plan.last && i === events - 1) || i === MAX_EVENTS_PER_TURN - 1;
    claudeMessage(g, session, state, model, last, truncate && last);
    if (session.pendingFinal !== undefined) return;
    if (last) break;
  }
  claudeLine(g, session, state, "system/turn_duration", {
    extra: { durationMs: Math.round(state.nowMs - session.startMs) },
  });
}

interface ClaudeSessionOptions {
  /** The original whose body is copied first, as a resume persists it. */
  resumeOf?: ClaudeSession;

  /** Write a subagent's file: an `agent-name` header instead of the session's. */
  agentId?: string;

  /** Cut the last message mid-stream, holding its final line for a resume. */
  truncate?: boolean;
}

/** A top-level transcript's header lines, or a subagent's one `agent-name` line. */
function claudeHeader(g: Generator, session: ClaudeSession, state: ClaudeState): void {
  if (state.agentId !== undefined) {
    claudeLine(g, session, state, "agent-name", { header: true });
    return;
  }
  claudeLine(g, session, state, "last-prompt", { header: true, extra: { text: promptText(g) } });
  claudeLine(g, session, state, "mode", { header: true });
  claudeLine(g, session, state, "permission-mode", { header: true });
  if (chance(g.rng, 0.7)) claudeLine(g, session, state, "atis-latch", { header: true });
  claudeLine(g, session, state, "attachment", {
    extra: {
      attachment: {
        type: "skill_listing",
        content: "@fill",
        skillCount: 12,
        isInitial: true,
        names: [],
      },
    },
  });
  claudeLine(g, session, state, "file-history-snapshot", { header: true });
}

/** A resume carries the earlier file's conversation over byte for byte (the same message ids and
 *  snapshots, which the readers book nothing new for), then the final line the original never got
 *  to write, then its own turns. */
function claudeCopyResumed(g: Generator, session: ClaudeSession, original: ClaudeSession): void {
  for (const [line, stamps] of original.body.pairs()) {
    session.buffer.push(line, stamps);
    session.body.push(line, stamps);
  }
  const pending = original.pendingFinal;
  if (pending !== undefined) {
    session.buffer.push(pending.text, { outer: pending.ms, nested: [] });
    session.body.push(pending.text, { outer: pending.ms, nested: [] });
    if (pending.delta.output > 0) {
      expectClaude(g, pending.ms, pending.model, pending.delta, false);
    }
    original.pendingFinal = undefined;
  }
  session.lastUuid = original.lastUuid;
}

function claudeSession(
  g: Generator,
  targetBytes: number,
  drawnStartMs: number,
  slug: string,
  opts: ClaudeSessionOptions = {},
): ClaudeSession {
  const profile = g.profile.claude;
  let startMs = drawnStartMs;
  // A resume opens an hour or more after the original went quiet, not at a fresh draw.
  if (opts.resumeOf !== undefined) {
    startMs = opts.resumeOf.endMs + RESUME_GAP_MS + g.rng() * 3 * RESUME_GAP_MS;
  }
  const session: ClaudeSession = {
    id: uuid(g.rng),
    slug,
    buffer: new LineBuffer(),
    body: new LineBuffer(),
    lastUuid: "",
    startMs,
    endMs: startMs,
  };
  const state: ClaudeState = {
    nowMs: startMs,
    model: weightedKey(g.rng, modelShares(profile.models)),
    cwd: `/${slug.replace(/^-/, "").replaceAll("-", "/")}`,
    agentId: opts.agentId,
    version: pick(g.rng, ["2.1.0", "2.1.4", "2.2.0"]),
    branch: pick(g.rng, BRANCHES),
    slugWord: `${pick(g.rng, WORDS)}-${pick(g.rng, WORDS)}`,
  };
  claudeHeader(g, session, state);
  if (opts.resumeOf !== undefined) claudeCopyResumed(g, session, opts.resumeOf);
  const turns = sampleCount(g.rng, profile.turnsPerSession, 1);
  const perTurn = targetBytes / turns;
  for (let turn = 0; turn < turns; turn++) {
    if (turn > 0 && chance(g.rng, profile.resumeShare / Math.max(1, turns - 1))) {
      state.nowMs += RESUME_GAP_MS + g.rng() * 6 * RESUME_GAP_MS;
    }
    const lastTurn = turn === turns - 1;
    const plan: TurnPlan = {
      first: turn === 0,
      last: lastTurn,
      targetBytes: lastTurn ? targetBytes : session.buffer.bytes + perTurn,
    };
    claudeTurn(g, session, state, plan, opts.truncate === true && lastTurn);
    session.endMs = state.nowMs;
    if (session.buffer.bytes >= targetBytes || session.pendingFinal !== undefined) break;
  }
  return session;
}

function claudeSlug(g: Generator, existing: string[]): string {
  if (existing.length > 0 && chance(g.rng, 0.7)) return pick(g.rng, existing);
  const segments = sampleCount(g.rng, g.profile.claude.slugSegments, 2);
  const parts = ["home", "user"];
  while (parts.length < segments) parts.push(pick(g.rng, WORDS));
  const slug = `-${parts.join("-")}`;
  existing.push(slug);
  return slug;
}

function writeClaudeFile(
  g: Generator,
  claudeHome: string,
  slug: string,
  relative: string[],
  buffer: LineBuffer,
): GeneratedFile {
  buffer.noteSpan(g);
  return writeText(
    g,
    "claude",
    path.join(claudeHome, "projects", slug, ...relative),
    buffer.body(),
  );
}

/** A subagent transcript under `parent`'s directory, at the sampled depth (4 or 6 segments). */
function writeClaudeSubagent(
  g: Generator,
  claudeHome: string,
  parent: ClaudeSession,
  draw: SessionDraw,
  deep: boolean,
): void {
  const agentId = `a${hex(g.rng, 15)}`;
  const agent = claudeSession(g, draw.bytes, draw.start, parent.slug, { agentId });
  const dir = deep
    ? [parent.id, "subagents", "workflows", `wf_${hex(g.rng, 8)}-${hex(g.rng, 3)}`]
    : [parent.id, "subagents"];
  writeClaudeFile(g, claudeHome, parent.slug, [...dir, `agent-${agentId}.jsonl`], agent.buffer);
  if (deep) {
    // The workflow journal is a .jsonl the readers must walk and skip harmlessly.
    const journal = new LineBuffer();
    journal.push(
      JSON.stringify({
        type: "workflow_started",
        workflowId: dir[3],
        timestamp: isoTimestamp(draw.start),
      }),
      { outer: draw.start, nested: [] },
    );
    journal.push(
      JSON.stringify({
        type: "step_completed",
        workflowId: dir[3],
        step: 1,
        timestamp: isoTimestamp(draw.start + 60_000),
      }),
      { outer: draw.start + 60_000, nested: [] },
    );
    writeClaudeFile(g, claudeHome, parent.slug, [...dir, "journal.jsonl"], journal);
  }
}

/** A Claude session's draw also names the project slug it files under. */
interface ClaudeDraw extends SessionDraw {
  slug: string;
}

/** A top-level transcript sits directly under its project slug. */
function writeClaudeTopLevel(g: Generator, claudeHome: string, session: ClaudeSession): void {
  writeClaudeFile(g, claudeHome, session.slug, [`${session.id}.jsonl`], session.buffer);
}

function writeClaudeResume(
  g: Generator,
  claudeHome: string,
  original: ClaudeSession,
  draw: SessionDraw,
): ClaudeSession {
  const resumed = claudeSession(g, draw.bytes, draw.start, original.slug, { resumeOf: original });
  writeClaudeTopLevel(g, claudeHome, resumed);
  return resumed;
}

/** The first CLAUDE_SCRIPTED_SESSIONS sessions of an adversarial tree, one edge case each; returns
 *  the new top-level session, when the case made one. */
function writeScriptedClaudeSession(
  g: Generator,
  claudeHome: string,
  index: number,
  draw: ClaudeDraw,
  lastTopLevel: ClaudeSession | undefined,
): ClaudeSession | undefined {
  switch (index) {
    case 0: {
      // The original of a resume pair, its last message cut mid-stream.
      const original = claudeSession(g, draw.bytes, draw.start, draw.slug, { truncate: true });
      writeClaudeTopLevel(g, claudeHome, original);
      return original;
    }
    case 1: {
      const original = must(lastTopLevel, "the original is scripted first");
      return writeClaudeResume(g, claudeHome, original, draw);
    }
    case 2: {
      const parent = must(lastTopLevel, "the original is scripted first");
      writeClaudeSubagent(g, claudeHome, parent, draw, true);
      return undefined;
    }
  }
  throw new Error(`no scripted claude session ${index}`);
}

/** An unscripted session: at a sampled depth of 4 or more a subagent of the last top-level
 *  session, adversarially now and then a resume of it, else a plain session; returns the new
 *  top-level session, when there is one. */
function writeUnscriptedClaudeSession(
  g: Generator,
  claudeHome: string,
  draw: ClaudeDraw,
  lastTopLevel: ClaudeSession | undefined,
): ClaudeSession | undefined {
  const profile = g.profile.claude;
  const depth = sampleCount(g.rng, profile.directoryDepth, 2);
  if (depth >= 4 && lastTopLevel !== undefined) {
    writeClaudeSubagent(g, claudeHome, lastTopLevel, draw, depth >= 6);
    return undefined;
  }
  if (g.adversarial && lastTopLevel !== undefined && chance(g.rng, profile.forkShare)) {
    return writeClaudeResume(g, claudeHome, lastTopLevel, draw);
  }
  const session = claudeSession(g, draw.bytes, draw.start, draw.slug);
  writeClaudeTopLevel(g, claudeHome, session);
  return session;
}

function generateClaude(g: Generator, claudeHome: string, budget: number): void {
  const slugs: string[] = [];
  let index = 0;
  let lastTopLevel: ClaudeSession | undefined;
  while (g.budgetUsed < budget - MIN_FILE_BYTES) {
    const scripted = g.adversarial && index < CLAUDE_SCRIPTED_SESSIONS ? index : -1;
    const drawn = nextFileBytes(g, "claude", budget);
    const bytes = scripted >= 0 ? Math.min(drawn, SCRIPTED_MAX_BYTES) : drawn;
    const start = sessionStart(g, "claude");
    const slug = claudeSlug(g, slugs);
    const draw: ClaudeDraw = { bytes, start, slug };
    const written =
      scripted >= 0
        ? writeScriptedClaudeSession(g, claudeHome, scripted, draw, lastTopLevel)
        : writeUnscriptedClaudeSession(g, claudeHome, draw, lastTopLevel);
    if (written !== undefined) lastTopLevel = written;
    index++;
  }
}

// ----- Antigravity -----

/** agy's brain under a HOME. */
const ANTIGRAVITY_BRAIN = [".gemini", "antigravity-cli", "brain"] as const;

/** The Antigravity IDE's brain, which the reader walks too. */
const ANTIGRAVITY_IDE_BRAIN = [".gemini", "antigravity", "brain"] as const;

/** The transcript's place inside a conversation directory (src/usage/transcripts/antigravity.ts). */
const ANTIGRAVITY_TRANSCRIPT = [".system_generated", "logs", "transcript.jsonl"] as const;

/** One conversation being written: its brain directory name, the steps so far, and its clock. */
interface AgyConversation {
  id: string;
  buffer: LineBuffer;
  step: number;
  nowMs: number;
  model: string;
}

/** One step line: the template for `type` rendered over the conversation's state, sized from the
 *  profile's ladder for its type, the clock advanced by a sampled gap first. */
function agyLine(
  g: Generator,
  rng: Rng,
  conv: AgyConversation,
  type: string,
  extra: Record<string, Json> = {},
): void {
  const template = templates.antigravity.lines[type];
  if (template === undefined) throw new Error(`no antigravity template for ${type}`);
  const profile = g.profile.antigravity;
  conv.nowMs += Math.min(MAX_LINE_GAP_MS, sampleQuantile(rng, profile.gapMs));
  const ctx: Record<string, Json> = {
    ...KEEP_FILL,
    ts: isoTimestamp(conv.nowMs),
    step: conv.step,
    model: conv.model,
    ...extra,
  };
  const rendered = render(template, ctx);
  const target = sampleQuantile(rng, profile.bytesPerLine[type] ?? profile.fileBytes);
  conv.buffer.push(serializeSized(rng, rendered, target, "prose", ""), lineStamps(template, ctx));
  conv.step++;
}

/** The user's turn, then the model's response with its counts, booked once by step; agy logs no
 *  cache writes and its input excludes the cache reads, so the ledger copies the counts as they are. */
function agyTurn(g: Generator, rng: Rng, conv: AgyConversation): void {
  const profile = g.profile.antigravity;
  agyLine(g, rng, conv, "USER_INPUT", { fill: nextMarker(g) });
  if (chance(rng, 0.1)) conv.model = weightedKey(rng, modelShares(profile.models));
  const responses = sampleCount(rng, profile.usageEventsPerTurn, 1);
  for (let i = 0; i < responses; i++) {
    const u = sampleUsage(rng, modelOf(profile, conv.model));
    agyLine(g, rng, conv, "PLANNER_RESPONSE", {
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
    });
    book(g.expected.antigravity, utcDay(conv.nowMs), conv.model, {
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
      cacheCreation: 0,
      events: 1,
    });
  }
}

/** A planner line the reader drops (no step index) and never books: planted adversarially. */
function agyStepWithoutIndex(g: Generator, rng: Rng, conv: AgyConversation): void {
  const template = templates.antigravity.lines.PLANNER_RESPONSE;
  if (template === undefined) throw new Error("no antigravity template for PLANNER_RESPONSE");
  const u = sampleUsage(rng, modelOf(g.profile.antigravity, conv.model));
  const ctx: Record<string, Json> = {
    ...KEEP_FILL,
    ts: isoTimestamp(conv.nowMs),
    step: 0,
    model: conv.model,
    input: u.input,
    output: u.output,
    cacheRead: u.cacheRead,
  };
  const rendered = render(template, ctx);
  if (!isJsonObject(rendered)) throw new Error("the planner template renders an object");
  const { step_index: _step, ...withoutIndex } = rendered;
  conv.buffer.push(serializeSized(rng, withoutIndex, 400, "prose", ""), lineStamps(template, ctx));
}

function agyConversation(
  g: Generator,
  rng: Rng,
  targetBytes: number,
  startMs: number,
): AgyConversation {
  const profile = g.profile.antigravity;
  const conv: AgyConversation = {
    id: uuid(rng),
    buffer: new LineBuffer(),
    step: 0,
    nowMs: startMs,
    model: weightedKey(rng, modelShares(profile.models)),
  };
  const turns = sampleCount(rng, profile.turnsPerSession, 1);
  for (let turn = 0; turn < turns && conv.buffer.bytes < targetBytes; turn++) {
    agyTurn(g, rng, conv);
  }
  return conv;
}

/** The transcript at its fixed place under `brain`. Only that file: every generated file is one a
 *  reader walks (the index tests count them), and agy's `transcript_full.jsonl` twin is a file the
 *  reader never lists, pinned by the reader's own test instead. */
function writeAgyConversation(g: Generator, brain: string, conv: AgyConversation): void {
  conv.buffer.noteSpan(g);
  writeText(
    g,
    "antigravity",
    path.join(brain, conv.id, ...ANTIGRAVITY_TRANSCRIPT),
    conv.buffer.body(),
  );
}

/** Conversations under the CLI's brain until `budget`; adversarially the first also lands as a
 *  copy under the IDE's brain (one step set, two files: counted once) with a planner line that
 *  has no step index (never counted). */
function generateAntigravity(g: Generator, root: string, budget: number, rng: Rng): void {
  const brain = path.join(root, ...ANTIGRAVITY_BRAIN);
  const profile = g.profile.antigravity;
  let first = true;
  while (g.budgetUsed < budget - MIN_FILE_BYTES) {
    const remaining = budget - g.budgetUsed;
    const bytes = Math.max(
      MIN_FILE_BYTES,
      Math.min(MAX_FILE_BYTES, sampleQuantile(rng, profile.fileBytes), remaining),
    );
    const day = Number(weightedKey(rng, g.dayWeights.antigravity));
    const start = g.startMs + day * MILLISECONDS_PER_DAY + rng() * MILLISECONDS_PER_DAY;
    const conv = agyConversation(g, rng, bytes, start);
    if (g.adversarial && first) agyStepWithoutIndex(g, rng, conv);
    writeAgyConversation(g, brain, conv);
    if (g.adversarial && first) {
      writeAgyConversation(g, path.join(root, ...ANTIGRAVITY_IDE_BRAIN), conv);
    }
    first = false;
  }
}

// ----- Grok -----

/** grok's sessions under a HOME: `<home>/.grok/sessions/<url-encoded cwd>/<session id>/`. */
const GROK_SESSIONS = [".grok", "sessions"] as const;

/** The updates log's place inside a session directory (src/usage/transcripts/grok.ts). */
const GROK_UPDATES = "updates.jsonl";

/** The calls the scripted session's first turn makes: one record standing for three requests. */
const GROK_SCRIPTED_CALLS = 3;

/** A `-YYYY-MM-DD` snapshot suffix: the id shape Copilot answers grok with. */
const DATED_MODEL_ID = /-\d{4}-\d{2}-\d{2}$/;

/** One session being written: its id (the directory name), the url-encoded cwd directory above it, the lines so far, its clock, the model its prompts run on, and the prompts closed so far. */
interface GrokSession {
  id: string;
  cwdDir: string;
  buffer: LineBuffer;
  nowMs: number;
  model: string;
  prompts: number;
}

/** What one turn departs from the sampled defaults: a fixed call count, a fixed model, a child to announce, or a turn the ledger must not book. */
interface GrokTurnOptions {
  calls?: number;
  model?: string;
  child?: string;
  booked?: boolean;
}

/** A working directory as grok names its directory: the URL-encoding of the path. */
function grokCwdDir(rng: Rng): string {
  return encodeURIComponent(`/home/user/projects/${pick(rng, WORDS)}`);
}

/** One line of the updates log: the template for `kind` over the session's state, the three clocks
 *  from `session.nowMs` (the turn's own in `_meta`, the envelope's microseconds and seconds), sized
 *  from the profile's ladder for its kind, the clock advanced by a sampled gap first. */
function grokLine(
  g: Generator,
  rng: Rng,
  session: GrokSession,
  kind: string,
  extra: Record<string, Json> = {},
): void {
  const template = templates.grok.lines[kind];
  if (template === undefined) throw new Error(`no grok template for ${kind}`);
  const profile = g.profile.grok;
  session.nowMs += Math.min(MAX_LINE_GAP_MS, sampleQuantile(rng, profile.gapMs));
  const nowMs = Math.round(session.nowMs);
  const ctx: Record<string, Json> = {
    ...KEEP_FILL,
    nowMs,
    seconds: Math.floor(nowMs / 1000),
    us: nowMs * 1000,
    sessionId: session.id,
    eventId: `${session.id}-${session.buffer.lines.length + 1}`,
    model: session.model,
    promptIndex: session.prompts,
    ...extra,
  };
  const rendered = render(template, ctx);
  const target = sampleQuantile(rng, profile.bytesPerLine[kind] ?? profile.fileBytes);
  session.buffer.push(
    serializeSized(rng, rendered, target, "prose", ""),
    lineStamps(template, ctx),
  );
}

/** The prompt, the agent loop (a tool call per request but the last, then the answer), and the
 *  turn_completed that carries the turn's counts under its model: booked once as that many events,
 *  the input bucket the prompt less the cache reads and writes, as the reader splits it. A child
 *  announced here is grok's own fold: its log counts for nothing. */
function grokTurn(g: Generator, rng: Rng, session: GrokSession, opts: GrokTurnOptions = {}): void {
  const profile = g.profile.grok;
  if (opts.model !== undefined) session.model = opts.model;
  else if (chance(rng, 0.1)) session.model = weightedKey(rng, modelShares(profile.models));
  const promptId = uuid(rng);
  const calls = opts.calls ?? sampleCount(rng, profile.usageEventsPerTurn, 1);
  grokLine(g, rng, session, "user_message_chunk", { fill: nextMarker(g) });
  if (opts.child !== undefined) {
    grokLine(g, rng, session, "subagent_spawned", { promptId, childSessionId: opts.child });
  }
  for (let call = 1; call < calls; call++) {
    grokLine(g, rng, session, "tool_call", { toolCallId: `call-${session.prompts}-${call}` });
  }
  grokLine(g, rng, session, "agent_message_chunk");
  const u = sampleUsage(rng, modelOf(profile, session.model));
  // The share as the wire carries it (session_lines.ts): the whole prompt in inputTokens.
  const share = grokUsage(u.input, u.output, u.cacheRead, u.cacheWrite, calls);
  grokLine(g, rng, session, "turn_completed", {
    promptId,
    usage: { ...share, modelUsage: { [session.model]: share } },
    elapsedMs: 1000 * calls,
  });
  session.prompts++;
  if (opts.booked === false) return;
  book(g.expected.grok, utcDay(session.nowMs), session.model, {
    input: u.input,
    output: u.output,
    cacheRead: u.cacheRead,
    cacheCreation: u.cacheWrite,
    events: calls,
  });
}

function grokSession(g: Generator, rng: Rng, startMs: number, cwdDir: string): GrokSession {
  return {
    id: uuid(rng),
    cwdDir,
    buffer: new LineBuffer(),
    nowMs: startMs,
    model: weightedKey(rng, modelShares(g.profile.grok.models)),
    prompts: 0,
  };
}

/** Sampled turns until the session reaches `targetBytes`. */
function grokSampledTurns(g: Generator, rng: Rng, session: GrokSession, targetBytes: number): void {
  const turns = sampleCount(rng, g.profile.grok.turnsPerSession, 1);
  for (let turn = 0; turn < turns && session.buffer.bytes < targetBytes; turn++) {
    grokTurn(g, rng, session);
  }
}

/** The updates log at its fixed place under `sessions`. Only that file: every generated file is one
 *  a reader walks (the index tests count them), and the summary and usage snapshot beside a real
 *  log are files the reader never lists, pinned by the reader's own test instead. */
function writeGrokSession(g: Generator, sessions: string, session: GrokSession): void {
  session.buffer.noteSpan(g);
  writeText(
    g,
    "grok",
    path.join(sessions, session.cwdDir, session.id, GROK_UPDATES),
    session.buffer.body(),
  );
}

/** The scripted first session: a GROK_SCRIPTED_CALLS-call turn that spawns a child (the child's own
 *  log is written and booked for nothing), a turn on the profile's dated id when it has one, then
 *  sampled turns to size. */
function writeScriptedGrokSession(
  g: Generator,
  rng: Rng,
  sessions: string,
  targetBytes: number,
  startMs: number,
): void {
  const cwdDir = grokCwdDir(rng);
  const parent = grokSession(g, rng, startMs, cwdDir);
  const child = grokSession(g, rng, startMs, cwdDir);
  grokTurn(g, rng, parent, { calls: GROK_SCRIPTED_CALLS, child: child.id });
  grokTurn(g, rng, child, { booked: false });
  const dated = Object.keys(g.profile.grok.models).find((id) => DATED_MODEL_ID.test(id));
  if (dated !== undefined) grokTurn(g, rng, parent, { model: dated });
  grokSampledTurns(g, rng, parent, targetBytes);
  writeGrokSession(g, sessions, child);
  writeGrokSession(g, sessions, parent);
}

/** Sessions under the home's sessions directory until `budget`; adversarially the first is the scripted one. */
function generateGrok(g: Generator, root: string, budget: number, rng: Rng): void {
  const sessions = path.join(root, ...GROK_SESSIONS);
  const profile = g.profile.grok;
  let first = true;
  while (g.budgetUsed < budget - MIN_FILE_BYTES) {
    const remaining = budget - g.budgetUsed;
    const bytes = Math.max(
      MIN_FILE_BYTES,
      Math.min(MAX_FILE_BYTES, sampleQuantile(rng, profile.fileBytes), remaining),
    );
    const day = Number(weightedKey(rng, g.dayWeights.grok));
    const start = g.startMs + day * MILLISECONDS_PER_DAY + rng() * MILLISECONDS_PER_DAY;
    if (g.adversarial && first) {
      writeScriptedGrokSession(g, rng, sessions, Math.min(bytes, SCRIPTED_MAX_BYTES), start);
    } else {
      const session = grokSession(g, rng, start, grokCwdDir(rng));
      grokSampledTurns(g, rng, session, bytes);
      writeGrokSession(g, sessions, session);
    }
    first = false;
  }
}

// ----- OpenCode -----

/** OpenCode's database under a HOME: `<home>/.local/share/opencode/opencode.db` (XDG_DATA_HOME is `<home>/.local/share`). */
const OPENCODE_DB = [".local", "share", "opencode", "opencode.db"] as const;

/** A provider OpenCode may answer with that is not ours: the scripted session's row the reader skips. */
const OPENCODE_OTHER_PROVIDER = "anthropic";

/** The reasoning count the scripted session's first response carries: folded into the output bucket by the reader. */
const OPENCODE_SCRIPTED_REASONING = 5;

/** The bytes a row costs beyond its data text (the key columns and the indexes), for the budget's sake. */
const OPENCODE_ROW_OVERHEAD = 96;

/** One session being written: its rows so far, its clock, the model its prompts run on, the next seq, and the bytes its rows add up to. */
interface OpencodeDraftSession {
  id: string;
  rows: OpencodeMessage[];
  nowMs: number;
  model: string;
  seq: number;
  bytes: number;
}

/** What one turn departs from the sampled defaults: a fixed call count, another provider (whose rows the ledger never books), or a reasoning count. */
interface OpencodeTurnOptions {
  calls?: number;
  provider?: string;
  reasoning?: number;
}

/** The one database's rows before they are written: every session row, then every message. */
interface OpencodeDbDraft {
  sessions: OpencodeSessionRow[];
  messages: OpencodeMessage[];
}

/** One row of `kind` (a template key) into `session`: the clock advanced by a sampled gap, the
 *  data rendered over the session's state and `extra`, sized from the profile's ladder for the row's
 *  type (the template key up to its first underscore), the tree's span noted. */
function opencodeRow(
  g: Generator,
  rng: Rng,
  session: OpencodeDraftSession,
  kind: string,
  extra: Record<string, Json> = {},
): void {
  const template = templates.opencode.lines[kind];
  if (template === undefined) throw new Error(`no opencode template for ${kind}`);
  const profile = g.profile.opencode;
  session.nowMs += Math.min(MAX_LINE_GAP_MS, sampleQuantile(rng, profile.gapMs));
  const nowMs = Math.round(session.nowMs);
  const type = must(
    kind.split("_")[0],
    "a template key has a first segment",
  ) as OpencodeMessage["type"];
  const ctx: Record<string, Json> = {
    ...KEEP_FILL,
    nowMs,
    completedMs: nowMs,
    model: session.model,
    provider: PROVIDER_ID,
    ...extra,
  };
  const target = sampleQuantile(rng, profile.bytesPerLine[type] ?? profile.fileBytes);
  const data = serializeSized(rng, render(template, ctx), target, "prose", "");
  session.rows.push({
    id: opencodeMessageId(session.id, session.seq),
    sessionId: session.id,
    type,
    seq: session.seq,
    timeCreated: nowMs,
    data,
  });
  session.seq++;
  session.bytes += Buffer.byteLength(data) + OPENCODE_ROW_OVERHEAD;
  g.firstEventMs = Math.min(g.firstEventMs, nowMs);
  g.lastEventMs = Math.max(g.lastEventMs, nowMs);
}

/** The prompt, then one assistant row per call (OpenCode writes a message per step), each with its
 *  own counts, booked once as one request with the reasoning count folded into the output, as the
 *  reader books it. */
function opencodeTurn(
  g: Generator,
  rng: Rng,
  session: OpencodeDraftSession,
  opts: OpencodeTurnOptions = {},
): void {
  const profile = g.profile.opencode;
  if (chance(rng, 0.1)) session.model = weightedKey(rng, modelShares(profile.models));
  const calls = opts.calls ?? sampleCount(rng, profile.usageEventsPerTurn, 1);
  const reasoning = opts.reasoning ?? 0;
  const provider = opts.provider ?? PROVIDER_ID;
  opencodeRow(g, rng, session, "user", { fill: nextMarker(g) });
  for (let call = 0; call < calls; call++) {
    const u = sampleUsage(rng, modelOf(profile, session.model));
    opencodeRow(g, rng, session, "assistant", {
      provider,
      tokens: opencodeUsage(u.input, u.output, u.cacheRead, u.cacheWrite, reasoning) as Json,
    });
    // Booked by the provider the row names: another provider's row is not Copilot traffic.
    if (provider !== PROVIDER_ID) continue;
    book(g.expected.opencode, utcDay(session.nowMs), session.model, {
      input: u.input,
      output: u.output + reasoning,
      cacheRead: u.cacheRead,
      cacheCreation: u.cacheWrite,
      events: 1,
    });
  }
}

/** A compaction on the session's model: completed, with its own counts, booked as one request;
 *  `running` writes the row before its counts land, booked for nothing. */
function opencodeCompaction(
  g: Generator,
  rng: Rng,
  session: OpencodeDraftSession,
  running = false,
): void {
  if (running) {
    opencodeRow(g, rng, session, "compaction_running");
    return;
  }
  const u = sampleUsage(rng, modelOf(g.profile.opencode, session.model));
  opencodeRow(g, rng, session, "compaction", {
    fill: nextMarker(g),
    tokens: opencodeUsage(u.input, u.output, u.cacheRead, u.cacheWrite) as Json,
  });
  book(g.expected.opencode, utcDay(session.nowMs), session.model, {
    input: u.input,
    output: u.output,
    cacheRead: u.cacheRead,
    cacheCreation: u.cacheWrite,
    events: 1,
  });
}

function opencodeSession(g: Generator, rng: Rng, startMs: number): OpencodeDraftSession {
  return {
    id: `ses_${hex(rng, 26)}`,
    rows: [],
    nowMs: startMs,
    model: weightedKey(rng, modelShares(g.profile.opencode.models)),
    seq: 1,
    bytes: 0,
  };
}

/** Sampled turns until the session reaches `targetBytes`. */
function opencodeSampledTurns(
  g: Generator,
  rng: Rng,
  session: OpencodeDraftSession,
  targetBytes: number,
): void {
  const turns = sampleCount(rng, g.profile.opencode.turnsPerSession, 1);
  for (let turn = 0; turn < turns && session.bytes < targetBytes; turn++) {
    opencodeTurn(g, rng, session);
  }
}

/** Whether a fork copies `row`: every row but a compaction still running. */
function settledOpencodeRow(row: OpencodeMessage): boolean {
  if (row.type !== "compaction") return true;
  const data = typeof row.data === "string" ? parseJsonRecord(row.data) : row.data;
  return data?.status === "completed";
}

/** The scripted first sessions, their bytes returned: a parent whose first response carries a
 *  reasoning count, a completed compaction and a running one, a response another provider answered,
 *  then its own turn; a fork of the session as it stands, whose copies count for nothing and whose
 *  own turn counts; a child session (counted like any other); and sampled turns to size. */
function writeScriptedOpencodeSessions(
  g: Generator,
  rng: Rng,
  draft: OpencodeDbDraft,
  targetBytes: number,
  startMs: number,
): number {
  const parent = opencodeSession(g, rng, startMs);
  opencodeTurn(g, rng, parent, { calls: 1, reasoning: OPENCODE_SCRIPTED_REASONING });
  opencodeCompaction(g, rng, parent);
  opencodeCompaction(g, rng, parent, true);
  opencodeTurn(g, rng, parent, { calls: 1, provider: OPENCODE_OTHER_PROVIDER });
  opencodeTurn(g, rng, parent, { calls: 1 });
  // The fork exists one tick after the last row it copies; its own rows come later still.
  const forkedAt = Math.round(parent.nowMs) + 1;
  const fork = opencodeSession(g, rng, forkedAt);
  // Settled rows only, their seq kept: the running compaction stays on the parent (projector.ts).
  fork.rows = parent.rows.filter(settledOpencodeRow).map((row) => ({
    ...row,
    id: opencodeMessageId(fork.id, row.seq),
    sessionId: fork.id,
  }));
  fork.seq = parent.seq;
  fork.bytes = parent.bytes;
  opencodeTurn(g, rng, fork, { calls: 1 });
  const child = opencodeSession(g, rng, parent.nowMs);
  opencodeTurn(g, rng, child, { calls: 1 });
  opencodeSampledTurns(g, rng, parent, targetBytes);
  draft.sessions.push(
    { id: parent.id },
    { id: fork.id, timeCreated: forkedAt, fork: { of: parent.id } },
    { id: child.id, parentId: parent.id },
  );
  draft.messages.push(...parent.rows, ...fork.rows, ...child.rows);
  return parent.bytes + fork.bytes + child.bytes;
}

/** The one database at its place under `root`, booked as the one file the reader walks, by its size on disk. */
function writeOpencodeDatabase(g: Generator, root: string, draft: OpencodeDbDraft): void {
  const file = writeOpencodeDb(path.join(root, ...OPENCODE_DB), draft.messages, draft.sessions);
  const entry = { path: file, source: "opencode" as const, bytes: statSync(file).size };
  g.files.push(entry);
  g.budgetUsed += entry.bytes;
}

/** Sessions into the home's one database until `budget`, their rows' bytes the measure while the
 *  file is unwritten; adversarially the first are the scripted ones. */
function generateOpencode(g: Generator, root: string, budget: number, rng: Rng): void {
  const profile = g.profile.opencode;
  const draft: OpencodeDbDraft = { sessions: [], messages: [] };
  let planned = 0;
  let first = true;
  while (g.budgetUsed + planned < budget - MIN_FILE_BYTES) {
    const remaining = budget - g.budgetUsed - planned;
    const bytes = Math.max(
      MIN_FILE_BYTES,
      Math.min(MAX_FILE_BYTES, sampleQuantile(rng, profile.fileBytes), remaining),
    );
    const day = Number(weightedKey(rng, g.dayWeights.opencode));
    const start = g.startMs + day * MILLISECONDS_PER_DAY + rng() * MILLISECONDS_PER_DAY;
    if (g.adversarial && first) {
      planned += writeScriptedOpencodeSessions(
        g,
        rng,
        draft,
        Math.min(bytes, SCRIPTED_MAX_BYTES),
        start,
      );
    } else {
      const session = opencodeSession(g, rng, start);
      opencodeSampledTurns(g, rng, session, bytes);
      draft.sessions.push({ id: session.id });
      draft.messages.push(...session.rows);
      planned += session.bytes;
    }
    first = false;
  }
  if (draft.messages.length > 0) writeOpencodeDatabase(g, root, draft);
}

/** What the digest reads of one file: a `.zst` member decompressed (zstd encoders differ per
 *  runtime), a `.db` as the rows the reader reads (SQLite builds differ in their bytes: macOS links
 *  the system one), anything else its bytes. */
function digestedContent(rel: string, file: string): Uint8Array | string {
  if (rel.endsWith(".zst")) return zstdDecompressSync(readFileSync(file));
  if (rel.endsWith(".db")) return dumpOpencodeDb(file);
  return readFileSync(file);
}

/** SHA-256 over a tree: sorted root-relative paths with forward slashes, each followed by the
 *  file's bytes, a `.zst` member's decompressed (zstd encoders differ per runtime; the readers see
 *  only the inflated content). The recipe the generator smoke pins its corpus with and the goldens' recordings carry. */
export function treeSha256(tree: GeneratedTree): string {
  const entries = tree.files
    .map((f) => ({ rel: path.relative(tree.root, f.path).replaceAll("\\", "/"), path: f.path }))
    .sort((a, b) => byCodeUnit(a.rel, b.rel));
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(`${entry.rel}\n`);
    hash.update(digestedContent(entry.rel, entry.path));
  }
  return hash.digest("hex");
}

/** The recorded transcript sources fill the tree to `total` as the goldens saw it; a later source
 *  lands on top, its share of `total`, and a source with no usage measured generates nothing. */
function generateTranscripts(
  g: Generator,
  root: string,
  total: number,
  rngs: Record<UsageSource, Rng>,
): void {
  let budget = total;
  for (const id of TRANSCRIPT_SOURCE_IDS) {
    if (!RECORDED_TRANSCRIPTS.includes(id)) budget += total * g.profile[id].bytesShare;
    if (sampleableSource(g.profile[id])) TRANSCRIPT_GENERATORS[id](g, root, budget, rngs[id]);
  }
}

// ----- entry -----

/** RFC 3339 with an explicit zone; a zone-less instant would parse in the host's zone. */
const ZONED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Only an absent or EMPTY real directory (normalized first: `link/` would make lstat follow the
 *  link): old logs beside the new ones would reach the readers while the ledger describes the new
 *  files alone, and a symlink would put the tree elsewhere. Only ENOENT means absent. */
function requireAbsentOrEmpty(root: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(root);
  } catch (e) {
    if (!(isRecord(e) && e.code === "ENOENT")) throw e;
    return;
  }
  const empty = stat.isDirectory() && readdirSync(root).length === 0;
  if (!empty) throw new Error("root must be an absent or empty directory");
}

/** One source's weight per day, drawn from `rng`. */
function sourceDayWeights(rng: Rng, profile: SourceProfile, days: number): Record<string, number> {
  const weights: Record<string, number> = {};
  for (let day = 0; day < days; day++) {
    weights[String(day)] = sampleCount(rng, profile.sessionsPerDay) + 0.01;
  }
  return weights;
}

/** Per source, the weight each day draws sessions with, from that source's PRNG (sourceRngs). */
function dayWeights(
  rngs: Record<UsageSource, Rng>,
  profile: Profile,
  days: number,
): Record<UsageSource, Record<string, number>> {
  const weights = {} as Record<UsageSource, Record<string, number>>;
  for (const source of USAGE_SOURCES) {
    weights[source] = sourceDayWeights(rngs[source], profile[source], days);
  }
  return weights;
}

/** Each source's PRNG: the recorded ones share `rng` (their bytes are the goldens'); a source that
 *  joined after the recording draws its own, seeded by its id, so the shared stream draws exactly
 *  what it drew before the source existed. */
function sourceRngs(seed: number, rng: Rng): Record<UsageSource, Rng> {
  const rngs = { codex: rng } as Record<UsageSource, Rng>;
  for (const id of TRANSCRIPT_SOURCE_IDS) {
    rngs[id] = RECORDED_TRANSCRIPTS.includes(id)
      ? rng
      : mulberry32(seed ^ Number.parseInt(sha256Hex(id).slice(0, 8), 16));
  }
  return rngs;
}

/** Each transcript source's generator, by id: its files under `root` up to the cumulative `budget`, drawing from `rng` (a recorded source's is `g.rng`). */
const TRANSCRIPT_GENERATORS: Record<
  TranscriptSourceId,
  (g: Generator, root: string, budget: number, rng: Rng) => void
> = {
  claude: (g, root, budget) => generateClaude(g, path.join(root, ".claude"), budget),
  antigravity: generateAntigravity,
  grok: generateGrok,
  opencode: generateOpencode,
};

/** Each transcript source's reader roots under a tree, whether or not generated. */
const TRANSCRIPT_ROOTS: Record<TranscriptSourceId, (root: string) => string[]> = {
  claude: (root) => [path.join(root, ".claude", "projects")],
  antigravity: (root) => [
    path.join(root, ...ANTIGRAVITY_BRAIN),
    path.join(root, ...ANTIGRAVITY_IDE_BRAIN),
  ],
  grok: (root) => [path.join(root, ...GROK_SESSIONS)],
  opencode: (root) => [path.join(root, ...OPENCODE_DB)],
};

/**
 * Generate `.codex/sessions` + `.claude/projects` under `root` (absent or an empty directory),
 * about `mb` MiB split by the profile's codex and claude byte shares, then the Antigravity brain
 * (`.gemini/antigravity-cli/brain`), grok's sessions (`.grok/sessions`), and OpenCode's database
 * (`.local/share/opencode/opencode.db`) on top, each its share of `mb`. Point the readers at it
 * with HOME=<root> CODEX_HOME=<root>/.codex CLAUDE_CONFIG_DIR=<root>/.claude GROK_HOME=<root>/.grok
 * OPENCODE_DB=<root>/.local/share/opencode/opencode.db COPILOT_API_HOME=<root>/.copilot-env.
 */
export async function generateUsageTree(opts: GenerateOptions): Promise<GeneratedTree> {
  const profile = opts.profile ?? loadProfile();
  const days = opts.days ?? DEFAULT_DAYS;
  if (!Number.isInteger(days) || days <= 0 || days > MAX_DAYS) {
    throw new Error(`days must be an integer from 1 to ${MAX_DAYS}, got ${opts.days}`);
  }
  // MIN_MB: under the default byte shares the floor leaves the Codex budget room for one
  // MIN_FILE_BYTES session, so a default tree always carries a timestamped line and its span is
  // defined; a Codex share near 0.1 at this size gets no session.
  if (!Number.isFinite(opts.mb) || opts.mb < MIN_MB || opts.mb > MAX_MB) {
    throw new Error(`mb must be a number from ${MIN_MB} to ${MAX_MB}, got ${opts.mb}`);
  }
  if (!Number.isInteger(opts.seed)) throw new Error(`seed must be an integer, got ${opts.seed}`);
  const end = opts.end ?? DEFAULT_END;
  const endMs = Date.parse(end);
  if (!ZONED_INSTANT.test(end) || !Number.isFinite(endMs)) {
    throw new Error(`end must be an RFC 3339 instant with a zone (Z or offset), got ${opts.end}`);
  }
  const root = path.resolve(opts.root);
  requireAbsentOrEmpty(root);
  const rng = mulberry32(opts.seed);
  const rngs = sourceRngs(opts.seed, rng);
  const g: Generator = {
    rng,
    profile,
    adversarial: opts.adversarial ?? true,
    markers: Array.from(
      { length: MARKER_COUNT },
      (_, i) => `synthetic-usage-marker-${opts.seed}-${i}`,
    ),
    markerCursor: 0,
    needleCursor: 0,
    files: [],
    budgetUsed: 0,
    startMs: endMs - days * MILLISECONDS_PER_DAY,
    dayWeights: dayWeights(rngs, profile, days),
    expected: { codex: new Map(), ...perTranscriptSource(() => emptyReport()) },
    firstEventMs: Number.POSITIVE_INFINITY,
    lastEventMs: Number.NEGATIVE_INFINITY,
  };
  const total = opts.mb * MEGABYTE;
  const shareSum = profile.codex.bytesShare + profile.claude.bytesShare;
  const codexBudget = shareSum > 0 ? total * (profile.codex.bytesShare / shareSum) : total / 2;
  const codexRoot = path.join(root, ".codex");
  const claudeRoot = path.join(root, ".claude");
  if (sampleableSource(profile.codex)) generateCodex(g, codexRoot, codexBudget);
  generateTranscripts(g, root, total, rngs);
  mkdirSync(path.join(root, ".copilot-env"), { recursive: true });
  return await Promise.resolve({
    root,
    codexRoot,
    claudeRoot,
    readerRoots: perTranscriptSource((id) =>
      TRANSCRIPT_ROOTS[id](root).filter((dir) => existsSync(dir)),
    ),
    files: g.files,
    markers: g.markers,
    expected: g.expected,
    firstEventMs: g.firstEventMs,
    lastEventMs: g.lastEventMs,
  });
}
