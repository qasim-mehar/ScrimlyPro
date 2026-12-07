/**
 * Review row edits (pure — no DB, env, Date, randomness, or localeCompare).
 *
 * The review screen can repair a bad read in place instead of forcing a
 * re-parse: delete a ghost row, or merge two rows that are really one squad
 * read twice. These helpers are the single implementation of those edits;
 * `components/matches/ReviewForm.tsx` dispatches into them and the confirm
 * gate (`validateMapping` in ./mapping) re-checks whatever shape results —
 * a merged row with >4 distinct players, for example, is left for that
 * gate to block rather than being silently truncated here.
 *
 * Rows are the form's keyed row shape: `SquadRowDraft` plus the stable
 * per-row `key` the form already carries (additional form-only fields on
 * the row or its players are preserved untouched via the generic).
 *
 * Pinned semantics (tests/row-edits.test.ts):
 *   - Order is the input array's order; renumbering only rewrites
 *     `placement` to 1..N along that order.
 *   - Invalid edits (missing key, same key twice, fewer than two rows to
 *     merge) return the input array UNCHANGED (same reference) — pinned,
 *     so callers can dispatch blindly and React bails out.
 *   - Merge placement is the lower of the two placements; the merged row
 *     takes that row's position in the order. Argument order never
 *     matters: mergeRows(rows, a, b) === mergeRows(rows, b, a) — tied
 *     placements break toward the earlier row in input order, not toward
 *     the first argument.
 *   - Merge suggestion evidence (suggestedTeamId/tier, when the rows
 *     carry it) is inherited from the row that contributed the retained
 *     teamId (lower row on a tie or when no team is retained) — a merged
 *     row never shows another row's suggestion as its own.
 *   - Merge squadTag is the first non-empty tag in placement order
 *     (lower-placement row first; whitespace-only counts as empty).
 *   - Merge never crosses the guest boundary: rows whose `isGuest` flags
 *     differ (only literal `true` counts) return the input UNCHANGED. The
 *     flag is row-level — a merged row cannot mark some players guest and
 *     others competitive, so inheriting either row's flag would silently
 *     score guest players or exclude competitive ones. Unticking guest on
 *     one row first is the explicit escape hatch.
 *   - Merge teamId is the single mapped team when exactly one DISTINCT
 *     team is mapped across the two rows (one mapped, or both mapped to
 *     the same team); two different mapped teams merge to null — the
 *     organizer must map the merged row by hand.
 *   - Merge players are the union by normalized name
 *     (lib/matching/normalizeName), lower-placement row's players first,
 *     keeping the HIGHER kills for a shared normalized name (never the
 *     sum — a duplicated read must not double-count). The kept player's
 *     spelling/confidence come from the higher-kills occurrence; ties
 *     keep the first occurrence. Players whose names normalize to empty
 *     are never unioned (each occurrence is kept) — collapsing manual
 *     blank placeholders would silently drop rows the organizer is
 *     still typing.
 *   - Inputs are never mutated.
 */

import { normalizeName } from "@/lib/matching/normalize";

import type { SuggestionTier } from "@/lib/matching/suggest";

import type { SquadRowDraft } from "./mapping";

/**
 * A review row: the draft shape plus the form's stable row key.
 * The suggestion fields are optional form-carried evidence (the server
 * suggestion FOR this row); when present, a merge inherits them from
 * the row that contributed the retained team — never from a row whose
 * suggestion pointed at a different team.
 */
export type RowEditRow = SquadRowDraft & {
  key: string;
  suggestedTeamId?: string | null;
  tier?: SuggestionTier;
};

/** Renumber placements 1..N along the input order. Always returns new rows. */
export function renumberRows<T extends RowEditRow>(rows: readonly T[]): T[] {
  return rows.map((row, i) => ({ ...row, placement: i + 1 }));
}

/**
 * Remove the row with `key` and renumber the rest 1..N. A missing key
 * returns the input unchanged (same reference).
 */
export function deleteRow<T extends RowEditRow>(
  rows: readonly T[],
  key: string,
): T[] {
  const index = rows.findIndex((row) => row.key === key);
  if (index === -1) return rows as T[];
  return renumberRows(rows.filter((_, i) => i !== index));
}

/** Union two player lists by normalized name, keeping the higher kills. */
function unionPlayers<P extends { name: string; kills: number }>(
  lower: readonly P[],
  other: readonly P[],
): P[] {
  const merged: P[] = [];
  const indexByNorm = new Map<string, number>();
  for (const player of [...lower, ...other]) {
    const norm = normalizeName(player.name);
    if (norm === "") {
      // Blank placeholders are mid-typing manual rows, not evidence of
      // the same player — never collapse them.
      merged.push(player);
      continue;
    }
    const existingIndex = indexByNorm.get(norm);
    if (existingIndex === undefined) {
      indexByNorm.set(norm, merged.length);
      merged.push(player);
      continue;
    }
    const existing = merged[existingIndex]!;
    if (player.kills > existing.kills) {
      merged[existingIndex] = player;
    }
  }
  return merged;
}

/**
 * Merge the rows `aKey`/`bKey` into one (see the file header for the
 * pinned rules), then renumber 1..N. Invalid selections — same key,
 * either key missing, fewer than two rows, or one guest + one
 * competitive row — return the input unchanged (same reference).
 */
export function mergeRows<T extends RowEditRow>(
  rows: readonly T[],
  aKey: string,
  bKey: string,
): T[] {
  if (aKey === bKey || rows.length < 2) return rows as T[];
  const aIndex = rows.findIndex((row) => row.key === aKey);
  const bIndex = rows.findIndex((row) => row.key === bKey);
  if (aIndex === -1 || bIndex === -1) return rows as T[];

  const a = rows[aIndex]!;
  const b = rows[bIndex]!;
  // Guest boundary (see header): mixed guest/competitive merges have no
  // lossless outcome — refuse like every other invalid selection.
  if ((a.isGuest === true) !== (b.isGuest === true)) return rows as T[];
  // Lower placement wins position/tag/player order; a placement tie
  // breaks toward the earlier row in INPUT order (never argument order,
  // so mergeRows(rows,a,b) === mergeRows(rows,b,a) even then).
  const lowerIndex =
    a.placement < b.placement
      ? aIndex
      : b.placement < a.placement
        ? bIndex
        : Math.min(aIndex, bIndex);
  const lower = rows[lowerIndex]!;
  const other = lowerIndex === aIndex ? b : a;

  const squadTag = lower.squadTag.trim() !== "" ? lower.squadTag : other.squadTag;

  const mappedTeams = new Set<string>();
  if (lower.teamId !== null) mappedTeams.add(lower.teamId);
  if (other.teamId !== null) mappedTeams.add(other.teamId);
  const teamId = mappedTeams.size === 1 ? [...mappedTeams][0]! : null;

  const mergedRow: T = {
    ...lower,
    placement: lower.placement,
    squadTag,
    teamId,
    players: unionPlayers(lower.players, other.players) as T["players"],
  };
  // Suggestion evidence follows the row that contributed the retained
  // team (the lower row when no team survives the merge).
  const suggestionSource =
    teamId !== null && lower.teamId !== teamId ? other : lower;
  if (suggestionSource.suggestedTeamId !== undefined) {
    mergedRow.suggestedTeamId = suggestionSource.suggestedTeamId;
  }
  if (suggestionSource.tier !== undefined) {
    mergedRow.tier = suggestionSource.tier;
  }

  // The merged row lands where the lower row sat among the survivors.
  const survivorsBeforeLower = rows
    .slice(0, lowerIndex)
    .filter((_, i) => i !== aIndex && i !== bIndex).length;
  const withoutEither = rows.filter((_, i) => i !== bIndex && i !== aIndex);
  withoutEither.splice(survivorsBeforeLower, 0, mergedRow);
  return renumberRows(withoutEither);
}

/**
 * Merge-selection toggle for the review form: selecting a third row is a
 * no-op (returns the selection unchanged) rather than evicting an earlier
 * pick — the organizer always sees exactly what is selected. Toggling a
 * selected row deselects it. Pure; never mutates the input list.
 */
export function toggleMergeSelection(
  selected: readonly string[],
  key: string,
): string[] {
  if (selected.includes(key)) {
    return selected.filter((k) => k !== key);
  }
  if (selected.length >= 2) return selected as string[];
  return [...selected, key];
}

/** Merge is offered only at exactly two selected rows. */
export function canMerge(selected: readonly string[]): boolean {
  return selected.length === 2;
}
