/**
 * Consensus double-read comparison (opt-in, Phase 2 remainder) — PURE.
 *
 * When the organizer opts in, the ingest runs a second independent read of
 * the same screenshots. This module only COMPARES the two normalized
 * structures and builds the persisted warning; it never merges, repairs, or
 * picks between reads — the FIRST read is always the draft, and a
 * disagreement is surfaced to the human in review, never silently resolved.
 *
 * Compared (normalized structure only):
 * - placements (which placement numbers exist on each side),
 * - squad tags (via lib/matching/normalizeName),
 * - player names (normalized; order INSIDE a squad does not matter),
 * - kills (per-player by normalized name, plus the squad total).
 *
 * Deliberately NOT compared: model confidence and `sourceScreenshots`
 * attribution — neither changes what the numbers say, so a read pair that
 * agrees on structure but differs there still counts as agreement.
 *
 * Determinism: no DB/env/Date/randomness; every ordering is numeric or
 * codepoint — never localeCompare.
 */
import type {
  ConsensusDifference,
  RawSquad,
  ReadWarning,
} from "@/lib/db/schema";
import { normalizeName } from "@/lib/matching/normalize";

export type { ConsensusDifference };

export type ConsensusComparison = {
  agreed: boolean;
  /** Deterministic diff lines, placement-ascending. Empty iff agreed. */
  diffs: string[];
  /**
   * Structured parallel to `diffs` (same order, one entry per diff line)
   * for the first-vs-second table. Empty iff agreed.
   */
  differences: ConsensusDifference[];
};

/** Cap on diff lines folded into the persisted summary (the rest is counted). */
export const MAX_CONSENSUS_DIFF_SUMMARY = 5;

/**
 * Cap on structured differences persisted in the warning (the rest is
 * counted in `omitted`). Bounds stored JSON while keeping the table
 * useful for a normal disagreement.
 */
export const MAX_CONSENSUS_DIFFERENCES = 20;

function byPlacement(squads: readonly RawSquad[]): Map<number, RawSquad> {
  // Validated reads have unique placements 1..N; first occurrence wins so a
  // hand-fed duplicate can never make the comparison order-dependent.
  const map = new Map<number, RawSquad>();
  for (const squad of squads) {
    if (!map.has(squad.placement)) map.set(squad.placement, squad);
  }
  return map;
}

function squadKills(squad: RawSquad): number {
  return squad.players.reduce((sum, player) => sum + player.kills, 0);
}

/**
 * Comparison key for one player: the normalized name, EXCEPT when
 * normalization empties it (emoji-only names) — those distinct people must
 * never collapse into one bucket (the same unmergeable rule as
 * lib/mvp/aggregate), so their RAW name is the key. A swapped-kills pair
 * of emoji players (🔥3+💧2 vs 💧3+🔥2) therefore disagrees instead of
 * false-agreeing on a shared "" bucket.
 */
function playerKey(name: string): string {
  const norm = normalizeName(name);
  return norm === "" ? ` raw:${name}` : norm;
}

/** Sorted comparison keys (codepoints via `<`, duplicates kept). */
function normalizedPlayers(squad: RawSquad): string[] {
  return squad.players
    .map((player) => playerKey(player.name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Per-player kills keyed by playerKey. Two occurrences of the same key
 * inside one squad are summed (a duplicated line in one read is still
 * that player's kills in that read).
 */
function killsByNormalizedName(squad: RawSquad): Map<string, number> {
  const map = new Map<string, number>();
  for (const player of squad.players) {
    const key = playerKey(player.name);
    map.set(key, (map.get(key) ?? 0) + player.kills);
  }
  return map;
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function tagLabel(squadTag: string | undefined): string {
  const trimmed = typeof squadTag === "string" ? squadTag.trim() : "";
  return trimmed === "" ? "(no tag)" : trimmed;
}

/** Display list of a squad's raw player names, in read order. */
function playerNamesLabel(squad: RawSquad): string {
  if (squad.players.length === 0) return "(no players)";
  return squad.players
    .map((player) => {
      const name = typeof player.name === "string" ? player.name.trim() : "";
      return name === "" ? "(unnamed)" : name;
    })
    .join(", ");
}

/**
 * Compare two reads. `first` is the accepted read, `second` the double-check;
 * diff lines read "first vs second" (e.g. `placement 7 kills 8 vs 10`), and
 * each diff line has a parallel structured `differences` entry (same order)
 * for the side-by-side table: placement, what differed, first value,
 * second value. Ordering is deterministic: placement ascending, then
 * players count → tag → player names / per-player kills → squad kill total.
 */
export function compareSquads(
  first: readonly RawSquad[],
  second: readonly RawSquad[],
): ConsensusComparison {
  const firstByPlacement = byPlacement(first);
  const secondByPlacement = byPlacement(second);
  const placements = [
    ...new Set([...firstByPlacement.keys(), ...secondByPlacement.keys()]),
  ].sort((a, b) => a - b);

  const diffs: string[] = [];
  const differences: ConsensusDifference[] = [];
  for (const placement of placements) {
    const a = firstByPlacement.get(placement);
    const b = secondByPlacement.get(placement);
    if (!a) {
      diffs.push(`placement ${placement}: missing in first read`);
      differences.push({
        placement,
        what: "missing squad",
        first: "missing",
        second: "present",
      });
      continue;
    }
    if (!b) {
      diffs.push(`placement ${placement}: missing in second read`);
      differences.push({
        placement,
        what: "missing squad",
        first: "present",
        second: "missing",
      });
      continue;
    }

    if (a.players.length !== b.players.length) {
      diffs.push(
        `placement ${placement}: ${a.players.length} vs ${b.players.length} players`,
      );
      differences.push({
        placement,
        what: "players",
        first: String(a.players.length),
        second: String(b.players.length),
      });
    }

    const aTag = normalizeName(typeof a.squadTag === "string" ? a.squadTag : "");
    const bTag = normalizeName(typeof b.squadTag === "string" ? b.squadTag : "");
    if (aTag !== bTag) {
      diffs.push(
        `placement ${placement}: tag "${tagLabel(a.squadTag)}" vs "${tagLabel(b.squadTag)}"`,
      );
      differences.push({
        placement,
        what: "tag",
        first: tagLabel(a.squadTag),
        second: tagLabel(b.squadTag),
      });
    }

    if (!sameStrings(normalizedPlayers(a), normalizedPlayers(b))) {
      diffs.push(`placement ${placement}: player names differ`);
      differences.push({
        placement,
        what: "player names",
        first: playerNamesLabel(a),
        second: playerNamesLabel(b),
      });
    } else {
      // Same names on both sides: per-player kills are directly comparable.
      const aKills = killsByNormalizedName(a);
      const bKills = killsByNormalizedName(b);
      for (const key of [...aKills.keys()].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))) {
        const av = aKills.get(key) ?? 0;
        const bv = bKills.get(key) ?? 0;
        if (av !== bv) {
          const display = key.startsWith(" raw:") ? key.slice(5) : key;
          const label = display === "" ? "(unnamed)" : display;
          diffs.push(
            `placement ${placement}: ${label} kills ${av} vs ${bv}`,
          );
          differences.push({
            placement,
            what: `${label} kills`,
            first: String(av),
            second: String(bv),
          });
        }
      }
    }

    const aTotal = squadKills(a);
    const bTotal = squadKills(b);
    if (aTotal !== bTotal) {
      diffs.push(`placement ${placement} kills ${aTotal} vs ${bTotal}`);
      differences.push({
        placement,
        what: "squad kill total",
        first: String(aTotal),
        second: String(bTotal),
      });
    }
  }

  return { agreed: diffs.length === 0, diffs, differences };
}

/* ------------------------------------------------------------------ */
/* Warning constructors — the shapes persisted in matches.read_warnings. */
/* ------------------------------------------------------------------ */

export function consensusAgreedWarning(): ReadWarning {
  return { code: "CONSENSUS_AGREED" };
}

export function consensusUnavailableWarning(): ReadWarning {
  return { code: "CONSENSUS_UNAVAILABLE" };
}

/**
 * Fold comparator diffs into the persisted summary: first
 * MAX_CONSENSUS_DIFF_SUMMARY lines joined with "; ", plus a counted tail
 * when the reads differ in more places than that. An empty diff list is
 * agreement (the caller records CONSENSUS_AGREED instead); if this
 * constructor is ever handed one anyway, the summary still says the reads
 * differ rather than persisting an empty, meaningless warning.
 *
 * When structured `differences` are supplied (the comparator's parallel
 * entries), up to MAX_CONSENSUS_DIFFERENCES are persisted alongside the
 * summary, with `omitted` counting the rest — never image data, only the
 * compared strings/counts. Omitting the argument keeps the legacy
 * summary-only shape byte-identical for old callers.
 *
 * `diffs` is the source of truth for how many differences exist: kept
 * details are capped at BOTH MAX_CONSENSUS_DIFFERENCES and diffs.length,
 * and `omitted` is diffs.length − kept — so a caller handing mismatched
 * arrays can never persist a summary/details pair that disagrees about
 * the count (the sole prod caller passes the comparator's parallel pair).
 */
export function consensusDisagreementWarning(
  diffs: readonly string[],
  differences?: readonly ConsensusDifference[],
): ReadWarning {
  if (diffs.length === 0) {
    return { code: "CONSENSUS_DISAGREEMENT", summary: "the two reads differ" };
  }
  const shown = diffs.slice(0, MAX_CONSENSUS_DIFF_SUMMARY);
  const extra = diffs.length - shown.length;
  const summary =
    extra > 0
      ? `${shown.join("; ")}; +${extra} more difference${extra === 1 ? "" : "s"}`
      : shown.join("; ");
  if (!differences || differences.length === 0) {
    return { code: "CONSENSUS_DISAGREEMENT", summary };
  }
  const kept = differences
    .slice(0, MAX_CONSENSUS_DIFFERENCES)
    .slice(0, diffs.length);
  const omitted = diffs.length - kept.length;
  return omitted > 0
    ? { code: "CONSENSUS_DISAGREEMENT", summary, differences: kept, omitted }
    : { code: "CONSENSUS_DISAGREEMENT", summary, differences: kept };
}
