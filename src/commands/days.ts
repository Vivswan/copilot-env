// The day counts the cooldown flags carry, validated once after the parse.

/** The post-parse guard for the cooldown knobs; cli.ts validates the raw flag string at Commander
 *  coercion. */
export function assertNonNegativeDays(days: number | null, flag = "--cooldown"): void {
  if (days !== null && (!Number.isInteger(days) || days < 0)) {
    throw new Error(`${flag} expects a non-negative whole number of days (got '${days}')`);
  }
}
