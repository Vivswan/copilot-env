// The calendar-day split every usage source buckets by, bound to one zone.

/** `ms -> "YYYY-MM-DD"`, bound to one timezone. */
export type DayKey = (ms: number) => string;

/** `ms` on the zone's wall clock. An unknown zone throws RangeError here. */
function wallClock(ms: number, timeZone: string): Temporal.ZonedDateTime {
  return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(timeZone);
}

/** Resolved per call, not once: the process zone follows `TZ`. */
function zoneOf(timeZone: string | undefined): string {
  return timeZone ?? Temporal.Now.timeZoneId();
}

/**
 * JS, never SQLite's `localtime`: the libc zone behind SQLite is cached at first use, while
 * Temporal honors `TZ`. Resolve once and pass the result down; resolved per row, an unknown zone
 * throws inside a reader's per-file catch and silently costs the report its per-day split.
 */
export function dayKeyIn(timeZone?: string): DayKey {
  if (timeZone !== undefined) wallClock(0, timeZone); // rejects an unknown zone now, not at the first row
  return (ms) => wallClock(ms, zoneOf(timeZone)).toPlainDate().toString();
}

export function localDayKey(ms: number, timeZone?: string): string {
  return dayKeyIn(timeZone)(ms);
}

/** The first instant of a calendar day, so a cutoff agrees with the per-day split dayKeyIn cuts in
 *  the same zone. A DST day is not 24 hours: the first of a repeated midnight, or where the clock
 *  landed when a change skipped it (Samoa's whole day, or a half-hour shift's 00:30). */
export function startOfLocalDay(ms: number, daysBack = 0, timeZone?: string): number {
  const zone = zoneOf(timeZone);
  return wallClock(ms, zone).toPlainDate().subtract({ days: daysBack }).toZonedDateTime(zone)
    .epochMilliseconds;
}
