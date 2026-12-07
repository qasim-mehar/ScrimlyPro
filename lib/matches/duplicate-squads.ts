/**
 * Duplicate-squad evidence (pure — no DB, env, Date, or randomness).
 *
 * Overlapping end-of-match screenshots can make the reader emit the SAME
 * real squad twice. Exact normalized player overlap catches the easy case,
 * but OCR can drift every name in the repeated copy. This function compares
 * every pair of extracted squads and scores the evidence that they are one
 * real squad read twice. It only FLAGS pairs for a human — it never merges,
 * deletes, or renames anything (never-auto-destroy law).
 *
 * Signals (per pair), with scores pinned by tests/matches-duplicate-squads.test.ts:
 *   - shared normalized players: ≥2 shared → +4; exactly 1 shared → +3
 *     (in-game names are unique per account, so even one exact shared name
 *     across two squads is real evidence — corroboration raises it further);
 *   - similar (drifted) players: ≥2 matched pairs at edit distance ≤2 with
 *     normalized length ≥4 (the MVP merge law) → +3; exactly 1 → +2;
 *   - same suggested team (both suggestions non-null, tier ≠ "none", same
 *     teamId): +1 — suggestMappings is one-to-one, so this only fires for
 *     hand-built/other suggestion sources;
 *   - same non-empty normalized squad tag: +1 — a tag ALONE never flags
 *     (the matching law: two teams may legitimately share a tag);
 *   - same kills multiset (sorted per-player kills equal, total > 0): +1
 *     (an all-zero multiset is too common to count).
 * Player count is recorded as evidence but NOT scored: 4v4 is the modal
 * shape and proves nothing. Placement adjacency likewise unscored and not
 * reported as evidence.
 * Confidence: score ≥ 4 → "high"; score ≥ 3 → "medium" (possible duplicate);
 * below 3 the pair is not returned at all.
 *
 * Hard gate: a pair with NO exact-shared and NO similar player names is
 * never returned, whatever tag/kills/suggestion signals say. Tag + count +
 * colliding low-information kills (e.g. 3,1,0,0) between two genuinely
 * different teams with unrelated names is the modal lobby shape and must
 * stay silent — "drift" by definition means the names are still similar
 * strings, and that similarity is the evidence all-drift detection uses.
 *
 * Consequences of the table, by design:
 *   - 3-of-4 names shared → high (4) even if tag/kills drifted;
 *   - ALL names drifted (≤2 edits each) → medium/high via similarity even
 *     if the tag was lost or a kills digit drifted;
 *   - shared tag alone between different teams → silent;
 *   - identical kills with different tags and disjoint names → silent.
 *
 * Pairs are returned sorted by (a, b) placement ascending; `a`/`b` are
 * placements. Deterministic under input permutation (suggestions permuted
 * with their squads): pair identity is placement-based. Pairs whose two
 * squads carry the SAME placement are skipped (structural damage already
 * has its own gate; a pair cannot be labelled a !== b).
 */

import { normalizeName } from "@/lib/matching/normalize";
import type { SuggestionTier } from "@/lib/matching/suggest";

export type DuplicateSquadConfidence = "high" | "medium";

export type DuplicateSquadPair = {
  /** Lower placement of the pair. */
  a: number;
  /** Higher placement of the pair. */
  b: number;
  confidence: DuplicateSquadConfidence;
  /** Stable evidence strings, e.g. "shared-players:alphaone,bravo". */
  evidence: string[];
};

export type DuplicateSquadInput = {
  placement: number;
  squadTag?: string;
  players: ReadonlyArray<{ name: string; kills?: number }>;
};

export type DuplicateSquadSuggestion = {
  teamId: string | null;
  tier: SuggestionTier;
};

const HIGH_MIN_SCORE = 4;
const MEDIUM_MIN_SCORE = 3;
/** MVP merge law (lib/mvp/aggregate): ≤2 edits on length ≥4 = same player. */
const SIMILAR_MAX_EDITS = 2;
const SIMILAR_MIN_LENGTH = 4;

function uniqueNormPlayers(
  players: ReadonlyArray<{ name: string }>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const player of players) {
    const norm = normalizeName(player.name);
    if (norm === "" || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function killsMultisetKey(
  players: ReadonlyArray<{ kills?: number }>,
): string {
  return players
    .map((player) => player.kills ?? 0)
    .sort((x, y) => y - x)
    .join(",");
}

/** Levenshtein distance over codepoints. Inputs are short IGNs. */
function editDistance(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  let previous = Array.from({ length: right.length + 1 }, (_, j) => j);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current.push(
        Math.min(
          (previous[j] ?? 0) + 1,
          (current[j - 1] ?? 0) + 1,
          (previous[j - 1] ?? 0) + cost,
        ),
      );
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

/**
 * Greedy 1-to-1 matching of similar (non-exact) player pairs, best matches
 * first. Returns the matched normalized names from the left squad.
 */
function similarMatches(left: string[], right: string[]): string[] {
  const candidates: Array<{ l: string; r: string; d: number }> = [];
  for (const l of left) {
    for (const r of right) {
      if (l === r) continue; // exact matches are scored as shared players
      if (
        Math.min(Array.from(l).length, Array.from(r).length) <
        SIMILAR_MIN_LENGTH
      ) {
        continue;
      }
      const d = editDistance(l, r);
      if (d <= SIMILAR_MAX_EDITS) candidates.push({ l, r, d });
    }
  }
  candidates.sort(
    (x, y) =>
      x.d - y.d ||
      (x.l < y.l ? -1 : x.l > y.l ? 1 : 0) ||
      (x.r < y.r ? -1 : x.r > y.r ? 1 : 0),
  );
  const usedLeft = new Set<string>();
  const usedRight = new Set<string>();
  const matched: string[] = [];
  for (const candidate of candidates) {
    if (usedLeft.has(candidate.l) || usedRight.has(candidate.r)) continue;
    usedLeft.add(candidate.l);
    usedRight.add(candidate.r);
    matched.push(candidate.l);
  }
  return matched.sort();
}

export function findDuplicateSquads(
  squads: ReadonlyArray<DuplicateSquadInput>,
  suggestions?: ReadonlyArray<DuplicateSquadSuggestion>,
): DuplicateSquadPair[] {
  const pairs: DuplicateSquadPair[] = [];

  for (let i = 0; i < squads.length; i++) {
    for (let j = i + 1; j < squads.length; j++) {
      const left = squads[i]!;
      const right = squads[j]!;
      if (left.placement === right.placement) continue;

      // Canonical orientation (lower placement first) so evidence strings
      // are identical under input permutation.
      const canonLeft = left.placement <= right.placement ? left : right;
      const canonRight = left.placement <= right.placement ? right : left;
      const leftNorms = uniqueNormPlayers(canonLeft.players);
      const rightNorms = uniqueNormPlayers(canonRight.players);
      const rightNormSet = new Set(rightNorms);
      const shared = leftNorms.filter((norm) => rightNormSet.has(norm)).sort();
      const similar =
        shared.length > 0
          ? similarMatches(
              leftNorms.filter((norm) => !rightNormSet.has(norm)),
              rightNorms.filter(
                (norm) => !leftNorms.includes(norm),
              ),
            )
          : similarMatches(leftNorms, rightNorms);

      // Hard gate: no identity evidence in the names → never flagged,
      // however tag/kills/suggestions align (modal different-team shape).
      if (shared.length === 0 && similar.length === 0) continue;

      const leftTag = normalizeName(left.squadTag ?? "");
      const rightTag = normalizeName(right.squadTag ?? "");
      const sameTag = leftTag !== "" && leftTag === rightTag;

      const leftSuggestion = suggestions?.[i];
      const rightSuggestion = suggestions?.[j];
      const sameSuggestedTeam =
        leftSuggestion !== undefined &&
        rightSuggestion !== undefined &&
        leftSuggestion.teamId !== null &&
        rightSuggestion.teamId !== null &&
        leftSuggestion.teamId === rightSuggestion.teamId &&
        leftSuggestion.tier !== "none" &&
        rightSuggestion.tier !== "none";

      const totalKills = (squad: DuplicateSquadInput) =>
        squad.players.reduce((sum, player) => sum + (player.kills ?? 0), 0);
      const sameKillsMultiset =
        totalKills(left) > 0 &&
        killsMultisetKey(left.players) === killsMultisetKey(right.players);

      const samePlayerCount =
        left.players.length > 0 && left.players.length === right.players.length;

      let score = 0;
      if (shared.length >= 2) score += 4;
      else if (shared.length === 1) score += 3;
      if (similar.length >= 2) score += 3;
      else if (similar.length === 1) score += 2;
      if (sameSuggestedTeam) score += 1;
      if (sameTag) score += 1;
      if (sameKillsMultiset) score += 1;

      if (score < MEDIUM_MIN_SCORE) continue;

      const evidence: string[] = [];
      if (shared.length > 0) evidence.push(`shared-players:${shared.join(",")}`);
      if (similar.length > 0) evidence.push(`similar-players:${similar.join(",")}`);
      if (sameSuggestedTeam) evidence.push("same-suggested-team");
      if (sameTag) evidence.push("same-squad-tag");
      if (sameKillsMultiset) evidence.push("same-kills-multiset");
      if (samePlayerCount) evidence.push("same-player-count");

      pairs.push({
        a: Math.min(left.placement, right.placement),
        b: Math.max(left.placement, right.placement),
        confidence: score >= HIGH_MIN_SCORE ? "high" : "medium",
        evidence,
      });
    }
  }

  pairs.sort((x, y) => x.a - y.a || x.b - y.b);
  return pairs;
}
