/**
 * Single age policy for per-room (AC unit) temperature readings, shared by the
 * heating room limits and the cooling path.
 *
 * `hvacOptions.sensorStalenessMs` is the only setting:
 * - `> 0`: a reading not re-reported for that long is expired. Needed when the
 *   source freezes at an old value while the unit is idle (cloud push).
 * - `0`: readings never expire by age. Correct when the source polls the unit
 *   continuously and turns `unavailable` on failure: an unchanged value then
 *   simply means an unchanged temperature.
 *
 * Availability is separate: an unavailable/non-numeric reading is never usable,
 * whatever its age.
 */

/** Maximum reading age in ms, or undefined when readings never expire by age. */
export function roomReadingMaxAgeMs(
  sensorStalenessMs: number | undefined,
): number | undefined {
  return sensorStalenessMs !== undefined && sensorStalenessMs > 0
    ? sensorStalenessMs
    : undefined;
}

/** True when a reading is too old to use. An unknown report time is expired. */
export function isRoomReadingExpired(
  reportedAt: number | undefined,
  maxAgeMs: number | undefined,
  now: number,
): boolean {
  if (maxAgeMs === undefined) return false;
  if (reportedAt === undefined) return true;
  return now - reportedAt >= maxAgeMs;
}
