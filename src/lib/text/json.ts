import jsonStableStringify from "json-stable-stringify";
import * as v from "valibot";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** For a parsed document whose table shape is already expected, so a miss is a defect, never a branch. */
export function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError("expected an object");
  return value;
}

/** A parsed JSON or TOML document edited in place: keys unknown, each value judged where read. */
export type Doc = Record<string, unknown>;

/** A clock, a count, or a limit as a parsed document carries it: a writer stamps 0 when its clock fails, so only a positive, finite number is one. */
export const POSITIVE_NUMBER_SCHEMA = v.pipe(v.number(), v.finite(), v.gtValue(0));

/** `value` when POSITIVE_NUMBER_SCHEMA admits it, else null. */
export function positiveNumber(value: unknown): number | null {
  return v.is(POSITIVE_NUMBER_SCHEMA, value) ? value : null;
}

/** `actual` is a parsed document's field, so a non-array is a plain false, never a throw. */
export function sameStrings(actual: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((v, i) => actual[i] === v)
  );
}

/** Sorted-key JSON, two-space indented, no trailing newline: the one form the config store,
 *  the usage goldens and the cost-metrics comparison are written in, so a mismatch diffs line
 *  by line. `collapseEmpty` keeps `[]` and `{}` on one line, as JSON.stringify lays them out. */
export function stableStringify(value: unknown): string {
  const text = jsonStableStringify(value, { space: 2, collapseEmpty: true });
  if (text === undefined) throw new TypeError("stableStringify: the value has no JSON form");
  return text;
}

export function parseJsonRecord(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(parsed) ? parsed : null;
}

/** The dotted leaf key of a JSON or TOML document path. A segment carrying a dot or a space is
 *  quoted, so a dotted key never reads as two levels. */
export function dottedKey(path: readonly string[]): string {
  return path.map((s) => (s.includes(".") || s.includes(" ") ? JSON.stringify(s) : s)).join(".");
}

/** A list with at least one member: what a reader keeps once an empty list has been read as absent. */
export type NonEmpty<T> = [T, ...T[]];

/** `list` as a NonEmpty, or null for an empty one. */
export function nonEmpty<T>(list: readonly T[]): NonEmpty<T> | null {
  const [first, ...rest] = list;
  return first === undefined ? null : [first, ...rest];
}
