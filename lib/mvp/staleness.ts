/**
 * Stale-locked-MVP check — PURE.
 *
 * A locked Top-5 is a snapshot: it stays final until the organizer acts,
 * even if match results are later reclassified (e.g. a squad marked guest)
 * and reconfirmed. This helper only REPORTS whether confirmed results
 * changed after the lock, so the MVP page can warn; it never rebuilds or
 * mutates anything (rebuild is the explicit, confirmed Rebuild action).
 *
 * Boundary rules (pinned):
 * - null on either side → false (unknown lock or no confirmed result
 *   cannot be "stale" — nothing to compare against);
 * - latestConfirmedAt > lockedAt → true;
 * - equal (or older) → false.
 *
 * Deterministic: no DB/env/clock/randomness — the result depends only on
 * the two instants passed in. Instants are compared via Date.parse (a
 * pure function of the input strings, handling equivalent ISO forms),
 * falling back to codepoint comparison for unparseable values.
 */
export function isMvpStale(
  lockedAt: string | null,
  latestConfirmedAt: string | null,
): boolean {
  if (!lockedAt || !latestConfirmedAt) return false;
  const lockedMs = Date.parse(lockedAt);
  const latestMs = Date.parse(latestConfirmedAt);
  if (!Number.isNaN(lockedMs) && !Number.isNaN(latestMs)) {
    return latestMs > lockedMs;
  }
  return latestConfirmedAt > lockedAt;
}
