/**
 * Team-count mismatch diagnosis (pure — no DB, env, Date, or randomness).
 *
 * The session's team count is an expectation checked against screenshot
 * evidence, never a target the reader must hit. When a saved draft's squad
 * count disagrees with the registered teams, this function classifies what
 * most likely happened from evidence alone so the review screen can offer
 * ONE primary next step instead of a generic failure:
 *
 *   - placements run exactly 1..N for the EXTRACTED count, or not;
 *   - the same normalized player (`lib/matching/normalizeName`) appears in
 *     two different squads (a duplicated read);
 *   - how many squads suggest-match a registered team, and which registered
 *     teams / read squads are left unmatched.
 *
 * Suggestion-tier counting rule (pinned by tests/team-count-mismatch.test.ts):
 * BOTH tiers count as known-matched evidence for this diagnosis — a
 * "strong" suggestion is roster-overlap-backed, a "weak" one is at least a
 * tag-affinity (0.3) hit. Weak must count: on match 1 there are no learned
 * rosters yet, so tag affinity is the ONLY signal and its maximum score is
 * 0.3 (weak) — strong-only counting would label every first-match read of a
 * larger lobby "wrong pictures". This never confirms a mapping (the human
 * still confirms every squad, PRD R2); it only ranks the next action.
 *
 * Recommendation rules, in priority order:
 *   1. Structural damage (placements not exactly 1..extracted, a
 *      normalized player duplicated across squads, or a probable
 *      duplicate-squad pair — including all-players-drift evidence, see
 *      lib/matches/duplicate-squads) → `fix-read`, whatever the counts.
 *      A duplicated/gapped read must be repaired or re-read, never used
 *      to grow the session.
 *   2. Counts equal → `none`.
 *   3. Fewer extracted than expected: most read squads matching known
 *      teams (`knownMatchCount * 2 ≥ extracted`, an empty read included)
 *      → `add-rows-or-screenshots` — this lobby, tail missing. Few or no
 *      read squads matching → `replace-pictures` — the pictures are more
 *      likely a different match than a missing tail.
 *   4. More extracted than expected:
 *        - extracted > 25 (the app's team ceiling, lib/sessions/input.ts)
 *          can never be fixed by growing the session → `replace-pictures`;
 *        - knownMatchCount ≥ half of expected (integer rule:
 *          `knownMatchCount * 2 ≥ expected`, and knownMatchCount > 0) →
 *          `fix-session` — at least half the registered teams are visibly
 *          present in the read, so the extra squads are most likely
 *          genuinely unregistered teams;
 *        - otherwise → `replace-pictures` (most of the lobby in the
 *          pictures does not match this session).
 *   An empty read against a non-empty session falls under rule 3.
 *
 * `unknownPlacements` are the placements (ascending) of squads with no
 * known-team suggestion; `missingTeamIds` are registered teams (in the
 * order given) that no squad suggested to. When every expected team is
 * matched, unknownPlacements.length === extracted - expected — exactly the
 * squads a "fix this session to N" action asks the organizer to name.
 */

import { normalizeName } from "@/lib/matching/normalize";
import type { SuggestionTier } from "@/lib/matching/suggest";

import {
  findDuplicateSquads,
  type DuplicateSquadPair,
} from "./duplicate-squads";

/** Minimal suggestion shape — the review form carries only teamId + tier. */
export type DiagnosisSuggestion = { teamId: string | null; tier: SuggestionTier };

export type TeamCountDirection = "more" | "fewer" | "equal";

export type TeamCountRecommendation =
  | "fix-session"
  | "replace-pictures"
  | "fix-read"
  | "add-rows-or-screenshots"
  | "none";

export type TeamCountDiagnosis = {
  expected: number;
  extracted: number;
  direction: TeamCountDirection;
  placementsContinuous: boolean;
  /** Normalized player names appearing in more than one squad, ascending. */
  duplicatePlayers: string[];
  /**
   * Probable duplicate-squad pairs (lib/matches/duplicate-squads) — exact
   * shared players AND all-players-drift pairs, with evidence. Any pair
   * here keeps the recommendation at fix-read.
   */
  duplicateSquads: DuplicateSquadPair[];
  /** Placements (ascending) of squads with no known-team suggestion. */
  unknownPlacements: number[];
  /** Registered team ids no squad suggested to, in input order. */
  missingTeamIds: string[];
  /**
   * DISTINCT registered teams with a strong or weak suggestion from some
   * read squad. (suggestMappings is one-to-one, so on the page this equals
   * the matched-squad count; counting distinct teams keeps the pure
   * contract honest for any caller.)
   */
  knownMatchCount: number;
  recommendation: TeamCountRecommendation;
};

export type DiagnoseTeamCountInput = {
  squads: ReadonlyArray<{
    placement: number;
    squadTag?: string;
    /** Kills feed duplicate-squad evidence — part of the declared contract. */
    players: ReadonlyArray<{ name: string; kills?: number }>;
  }>;
  teams: ReadonlyArray<{ id: string }>;
  /** Aligned with `squads` by index (suggestMappings output). */
  suggestions: ReadonlyArray<DiagnosisSuggestion>;
  /** Defaults to the registered team count (`teams.length`). */
  expected?: number;
};

/** Mirror of the 4–25 session bound in lib/sessions/input.ts. */
const MAX_SESSION_TEAMS = 25;

function isKnownSuggestion(
  suggestion: DiagnosisSuggestion | undefined,
): suggestion is DiagnosisSuggestion & { teamId: string } {
  return (
    suggestion !== undefined &&
    suggestion.teamId !== null &&
    suggestion.tier !== "none"
  );
}

export function diagnoseTeamCount(
  input: DiagnoseTeamCountInput,
): TeamCountDiagnosis {
  const { squads, teams, suggestions } = input;
  const expected = input.expected ?? teams.length;
  const extracted = squads.length;

  const direction: TeamCountDirection =
    extracted > expected ? "more" : extracted < expected ? "fewer" : "equal";

  // Placements must be exactly 1..extracted (unique, no gaps). The empty
  // read is vacuously continuous (1..0) and resolves via the fewer rule.
  const placementSet = new Set<number>();
  let placementsContinuous = true;
  for (const squad of squads) {
    if (placementSet.has(squad.placement)) placementsContinuous = false;
    placementSet.add(squad.placement);
  }
  if (placementsContinuous) {
    for (let placement = 1; placement <= extracted; placement++) {
      if (!placementSet.has(placement)) {
        placementsContinuous = false;
        break;
      }
    }
  }

  // Duplicate normalized players across DIFFERENT squads.
  const placementsByPlayer = new Map<string, Set<number>>();
  for (const squad of squads) {
    for (const player of squad.players) {
      const norm = normalizeName(player.name);
      if (norm === "") continue;
      let seen = placementsByPlayer.get(norm);
      if (!seen) {
        seen = new Set<number>();
        placementsByPlayer.set(norm, seen);
      }
      seen.add(squad.placement);
    }
  }
  const duplicatePlayers = [...placementsByPlayer.entries()]
    .filter(([, placements]) => placements.size > 1)
    .map(([norm]) => norm)
    .sort();

  // Suggestion evidence, aligned by index as suggestMappings returns it.
  // Only suggestions to REGISTERED teams count, and only once per team.
  const registeredTeamIds = new Set(teams.map((team) => team.id));
  const matchedTeamIds = new Set<string>();
  const unknownPlacements: number[] = [];
  squads.forEach((squad, index) => {
    const suggestion = suggestions[index];
    if (isKnownSuggestion(suggestion) && registeredTeamIds.has(suggestion.teamId)) {
      matchedTeamIds.add(suggestion.teamId);
    } else {
      unknownPlacements.push(squad.placement);
    }
  });
  unknownPlacements.sort((a, b) => a - b);
  const knownMatchCount = matchedTeamIds.size;

  const missingTeamIds = teams
    .filter((team) => !matchedTeamIds.has(team.id))
    .map((team) => team.id);

  const duplicateSquads = findDuplicateSquads(squads, suggestions);

  let recommendation: TeamCountRecommendation;
  if (
    !placementsContinuous ||
    duplicatePlayers.length > 0 ||
    duplicateSquads.length > 0
  ) {
    recommendation = "fix-read";
  } else if (direction === "equal") {
    recommendation = "none";
  } else if (direction === "fewer") {
    recommendation =
      extracted === 0 || (knownMatchCount > 0 && knownMatchCount * 2 >= extracted)
        ? "add-rows-or-screenshots"
        : "replace-pictures";
  } else if (extracted > MAX_SESSION_TEAMS) {
    recommendation = "replace-pictures";
  } else if (knownMatchCount > 0 && knownMatchCount * 2 >= expected) {
    recommendation = "fix-session";
  } else {
    recommendation = "replace-pictures";
  }

  return {
    expected,
    extracted,
    direction,
    placementsContinuous,
    duplicatePlayers,
    duplicateSquads,
    unknownPlacements,
    missingTeamIds,
    knownMatchCount,
    recommendation,
  };
}

/** Alias kept for call-site readability. */
export const diagnoseTeamCountMismatch = diagnoseTeamCount;
