// The day counts the cooldown flags carry: the raw flag text at Commander coercion, and the guard
// the commands run after the parse over a number (a config value, a direct caller's).

function daysRefusal(flag: string, got: string): string {
  return `${flag} expects a non-negative whole number of days (got '${got}')`;
}

/** The raw `--cooldown [days]` text at Commander coercion: digits alone. */
export function parseNonNegativeDays(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(daysRefusal(flag, raw));
  return Number.parseInt(raw, 10);
}

/** The post-parse guard for the cooldown knobs, in the coercion's wording. */
export function assertNonNegativeDays(days: number | null, flag = "--cooldown"): void {
  if (days !== null && (!Number.isInteger(days) || days < 0)) {
    throw new Error(daysRefusal(flag, String(days)));
  }
}
