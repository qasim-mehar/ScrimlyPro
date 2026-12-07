/**
 * Review-form state validation (PRD §F3 — confirm gating).
 * Pure: no DB, no env. The form calls this live to enable/disable Confirm;
 * confirmMatch re-runs it server-side before writing anything (PRD R1).
 */

import type { RawSquad } from "@/lib/db/schema";
import { cleanSourceScreenshots } from "@/lib/gemini/validate";
import { normalizeName } from "@/lib/matching/normalize";
import { MAX_IMAGES } from "@/lib/ocr/form";

export type SquadRowDraft = {
  placement: number;
  squadTag: string;
  /** Dropdown selection — null until the organizer picks a team. */
  teamId: string | null;
  players: Array<{ name: string; kills: number }>;
  /**
   * Guest squad (Phase 2 remainder): the row still needs a team, a unique
   * placement and squad size like every row, and it produces a
   * `match_results` row for history — but with `is_guest = true`, so it
   * contributes nothing to standings, MVP or roster learning. Only the
   * literal `true` counts; anything else is a normal competitive row.
   */
  isGuest?: boolean;
};

export type MappingIssueCode =
  | "UNMAPPED"
  | "MISSING_ROWS"
  | "DUPLICATE_TEAM"
  | "DUPLICATE_PLAYER"
  | "BAD_PLACEMENTS"
  | "BAD_SQUAD_SIZE"
  | "ABSENT_CONFLICT"
  | "UNKNOWN_TEAM"
  | "NO_ROWS";

export type MappingIssue = {
  code: MappingIssueCode;
  message: string;
  /**
   * Only ever true for DUPLICATE_PLAYER when the caller acknowledged the
   * duplicate. Acknowledged issues are still reported (copy can say so)
   * but are NOT blocking: the form and confirmMatch gate on
   * `!issue.acknowledged`. Every other issue is always blocking.
   */
  acknowledged?: boolean;
};

export type ValidateMappingOptions = {
  /**
   * The organizer explicitly acknowledged that the same player appears on
   * more than one team (checkbox in the review form; re-derived and
   * re-enforced server-side in confirmMatch — never trusted blindly).
   */
  acknowledgeDuplicatePlayers?: boolean;
  /**
   * Teams marked "did not play" for this match. Coverage rule: every
   * registered team is either mapped to exactly one row or marked absent
   * (`rows.length + absentTeamIds.length === teamCount`), a team is never
   * both, absent ids belong to this session, and at least one row must
   * remain. Omitted/empty is the pre-existing behaviour (full-lobby rows
   * only). Session membership of absent (and mapped) ids is enforced
   * whenever the caller supplies the session's team roster via
   * `teamNames` — the form and confirmMatch both do.
   */
  absentTeamIds?: readonly string[];
};

/** Mark a team absent ("did not play"). Pure; de-duplicates. */
export function markTeamAbsent(
  absentTeamIds: readonly string[],
  teamId: string,
): string[] {
  return absentTeamIds.includes(teamId)
    ? [...absentTeamIds]
    : [...absentTeamIds, teamId];
}

/** Undo a "did not play" mark. Pure. */
export function unmarkTeamAbsent(
  absentTeamIds: readonly string[],
  teamId: string,
): string[] {
  return absentTeamIds.filter((id) => id !== teamId);
}

export type DuplicatePlayerConflict = {
  /** Normalized name (lib/matching/normalizeName). */
  playerNorm: string;
  /** First-seen raw spelling, for display. */
  displayName: string;
  placements: number[];
  teamIds: string[];
};

/**
 * The same normalized player mapped to two DIFFERENT teams. Same-team
 * repeats and unmapped occurrences don't count (the player may still map
 * to one of those teams). Guest rows are excluded: a guest appearance is
 * not competitive evidence, so it can neither block a real confirm as a
 * "duplicate" nor strip roster learning from the real squad below.
 * Deterministic: conflicts sorted by playerNorm, placements ascending.
 */
export function findDuplicatePlayerConflicts(
  rows: ReadonlyArray<SquadRowDraft>,
): DuplicatePlayerConflict[] {
  const byNorm = new Map<
    string,
    { displayName: string; placements: Set<number>; teamIds: Set<string> }
  >();
  for (const row of rows) {
    if (row.teamId === null) continue;
    if (row.isGuest === true) continue;
    for (const player of row.players) {
      const norm = normalizeName(player.name);
      if (norm === "") continue;
      let entry = byNorm.get(norm);
      if (!entry) {
        entry = {
          displayName: player.name.trim(),
          placements: new Set<number>(),
          teamIds: new Set<string>(),
        };
        byNorm.set(norm, entry);
      }
      entry.placements.add(row.placement);
      entry.teamIds.add(row.teamId);
    }
  }
  return [...byNorm.entries()]
    .filter(([, entry]) => entry.teamIds.size > 1)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([playerNorm, entry]) => ({
      playerNorm,
      displayName: entry.displayName,
      placements: [...entry.placements].sort((x, y) => x - y),
      teamIds: [...entry.teamIds].sort(),
    }));
}

/** Normalized duplicate-player names: the roster-learning skip set for confirmMatch. */
export function duplicatePlayerNorms(
  rows: ReadonlyArray<SquadRowDraft>,
): Set<string> {
  return new Set(findDuplicatePlayerConflicts(rows).map((c) => c.playerNorm));
}

/**
 * Stable key binding an acknowledgement to the EXACT conflict set shown:
 * one `norm@placement=teamId` entry per occurrence, sorted. Swapping which
 * team sits at which placement changes the key (the pairing is part of
 * what was acknowledged); deriving it from the rows on both sides (form
 * and server) means a stale/tampered acknowledgement cannot validate a
 * different conflict set than the one re-derived server-side.
 */
export function duplicatePlayerConflictsKey(
  rows: ReadonlyArray<SquadRowDraft>,
): string {
  const conflicts = findDuplicatePlayerConflicts(rows);
  const entries: string[] = [];
  for (const conflict of conflicts) {
    for (const row of rows) {
      if (row.teamId === null) continue;
      if (!conflict.teamIds.includes(row.teamId)) continue;
      if (!conflict.placements.includes(row.placement)) continue;
      if (
        !row.players.some(
          (player) => normalizeName(player.name) === conflict.playerNorm,
        )
      ) {
        continue;
      }
      entries.push(`${conflict.playerNorm}@${row.placement}=${row.teamId}`);
    }
  }
  return [...new Set(entries)].sort().join(";");
}

/** Sanitized squad: the exact shape the review form + suggestMappings take. */
export type CleanSquad = {
  placement: number;
  squadTag: string;
  confidence: "high" | "low";
  players: Array<{ name: string; kills: number; confidence?: "high" | "low" }>;
  /**
   * Best-effort screenshot attribution carried through for display in the
   * review form. Never blocks confirm and never feeds suggestions.
   */
  sourceScreenshots?: number[];
};

/**
 * Boundary between untrusted OCR JSON and the form: sort placement ASC and
 * coerce the fields Gemini may omit (live reads drop squadTag/confidence,
 * which otherwise crash tag affinity with normalize(undefined)).
 */
export function sanitizeSquads(squads: RawSquad[]): CleanSquad[] {
  return [...squads]
    .sort((a, b) => a.placement - b.placement)
    .map((squad) => {
      // Attribution pass-through (WS2): validateSquads already bounded the
      // indices at ingest against the actual upload; this re-clean bounds
      // by MAX_IMAGES (no upload can carry more screenshots than the form
      // cap), so a legacy or hand-edited draft can never render an
      // impossible "From screenshot 99" either.
      const sourceScreenshots = cleanSourceScreenshots(
        squad.sourceScreenshots,
        MAX_IMAGES,
      );
      return {
        placement: squad.placement,
        squadTag: typeof squad.squadTag === "string" ? squad.squadTag : "",
        confidence: squad.confidence === "low" ? "low" : "high",
        players: squad.players.map((player) => ({
          name: player.name,
          kills: player.kills,
          ...(player.confidence === "low"
            ? { confidence: "low" as const }
            : {}),
        })),
        ...(sourceScreenshots === undefined ? {} : { sourceScreenshots }),
      };
    });
}

/**
 * Issues: unmapped squads (with placements), duplicate teamIds (with the
 * team name + both placements), placement gaps/duplicates after manual
 * edits, squad >4 or <1 players after manual edits, and a mapping that
 * does not cover the full lobby (C7.1 confirm gating — 15 mapped rows on a
 * 16-team session leaves one team with no result row; the add-row flow is
 * the way back to a complete lobby). More rows than teams is the opposite
 * shape — the read outran the setup — and the message says so instead of
 * telling the organizer to add squads that are already there.
 *
 * Absent coverage (`options.absentTeamIds`, "did not play"): rows plus
 * absent teams must cover the lobby exactly, a team is never both mapped
 * and absent, absent ids (and mapped ids, when the roster is supplied)
 * must belong to this session, and at least one row must remain. Absent
 * teams are NOT squads: placements still run 1..rows.length.
 *
 * teamNames is optional (spec signature is rows + teamCount); duplicate
 * messages fall back to the raw teamId when a name is unavailable.
 *
 * Duplicate-player rule: the same normalized player on two different teams
 * is a DUPLICATE_PLAYER issue — blocking unless the caller passes
 * `acknowledgeDuplicatePlayers` (then the issue is still reported, marked
 * acknowledged, and callers must not block on it). The flag is an explicit
 * organizer decision, re-derived from the rows on every call: renaming,
 * remapping, or adding a row re-runs this check against the new shape.
 */
export function validateMapping(
  rows: SquadRowDraft[],
  teamCount: number,
  teamNames?: ReadonlyMap<string, string>,
  options?: ValidateMappingOptions,
): MappingIssue[] {
  const issues: MappingIssue[] = [];

  for (const row of rows) {
    if (row.teamId === null) {
      issues.push({
        code: "UNMAPPED",
        message: `Placement ${row.placement}: no team selected.`,
      });
    }
  }

  // Full-lobby gate (C7.1 Pass 3): fewer rows than teams can never confirm —
  // more rows with all-distinct teams is impossible (only teamCount teams).
  // The gate is identical in strength; only the more-rows copy changed (it
  // previously told organizers to add squads that were already present).
  // Absent teams ("did not play") count toward coverage alongside rows;
  // with no absent list the copy and behaviour are exactly as before.
  const absentTeamIds = options?.absentTeamIds ?? [];
  const coveredCount = rows.length + absentTeamIds.length;
  if (coveredCount < teamCount) {
    issues.push({
      code: "MISSING_ROWS",
      message:
        absentTeamIds.length > 0
          ? `Match covers ${rows.length} squads + ${absentTeamIds.length} absent teams = ${coveredCount} of ${teamCount} teams — add the missing squads or mark the remaining teams absent ("did not play") before confirming.`
          : `Match covers ${rows.length} of ${teamCount} teams — add the missing squads (add-row) before confirming.`,
    });
  } else if (coveredCount > teamCount) {
    issues.push({
      code: "MISSING_ROWS",
      message:
        absentTeamIds.length > 0
          ? `Match has ${rows.length} squads and ${absentTeamIds.length} absent teams for ${teamCount} teams — together they exceed the registered teams. Remove the extra rows or un-mark absent teams before confirming.`
          : `Match has ${rows.length} squads for ${teamCount} teams — there are more squads than registered teams. Fix the session team count or remove the extra rows before confirming.`,
    });
  }

  if (rows.length === 0) {
    issues.push({
      code: "NO_ROWS",
      message:
        "At least one squad row must remain — a match cannot be confirmed with every team absent.",
    });
  }

  // Absent integrity: no id twice, never both mapped and absent, and —
  // when the session roster is supplied — every absent (and mapped) id
  // belongs to this session. confirmMatch always supplies the roster
  // re-derived from the DB, so a hand-crafted foreign id cannot pass.
  const absentCounts = new Map<string, number>();
  for (const teamId of absentTeamIds) {
    absentCounts.set(teamId, (absentCounts.get(teamId) ?? 0) + 1);
  }
  const mappedTeamIds = new Set<string>();
  for (const row of rows) {
    if (row.teamId !== null) mappedTeamIds.add(row.teamId);
  }
  // Guest/absent exclusion (Phase 2 remainder): a squad cannot be both a
  // guest row (played, but doesn't count) and an absent team (did not play).
  // Reported with its own message here; the generic both-mapped-and-absent
  // branch below skips these teams so the organizer sees one clear reason.
  const guestAbsentTeamIds = new Set<string>();
  for (const row of rows) {
    if (row.isGuest !== true || row.teamId === null) continue;
    if (!absentCounts.has(row.teamId)) continue;
    guestAbsentTeamIds.add(row.teamId);
    const name = teamNames?.get(row.teamId) ?? row.teamId;
    issues.push({
      code: "ABSENT_CONFLICT",
      message: `Team "${name}" is both a guest squad (placement ${row.placement}) and marked absent ("did not play") — a guest squad played, so undo the absent mark or untick Guest squad.`,
    });
  }
  for (const [teamId, count] of absentCounts) {
    const name = teamNames?.get(teamId) ?? teamId;
    if (count > 1) {
      issues.push({
        code: "ABSENT_CONFLICT",
        message: `Team "${name}" is marked absent ("did not play") more than once.`,
      });
    }
    if (mappedTeamIds.has(teamId) && !guestAbsentTeamIds.has(teamId)) {
      issues.push({
        code: "ABSENT_CONFLICT",
        message: `Team "${name}" is both mapped to a squad and marked absent ("did not play") — a team cannot be both.`,
      });
    }
    if (teamId === "" || (teamNames !== undefined && !teamNames.has(teamId))) {
      issues.push({
        code: "UNKNOWN_TEAM",
        message: `Absent team "${teamId}" is not a team in this session.`,
      });
    }
  }
  if (teamNames !== undefined) {
    const placementsByUnknownTeam = new Map<string, number[]>();
    for (const row of rows) {
      if (row.teamId !== null && !teamNames.has(row.teamId)) {
        const list = placementsByUnknownTeam.get(row.teamId);
        if (list) list.push(row.placement);
        else placementsByUnknownTeam.set(row.teamId, [row.placement]);
      }
    }
    for (const [teamId, placements] of placementsByUnknownTeam) {
      const sorted = [...placements].sort((a, b) => a - b);
      issues.push({
        code: "UNKNOWN_TEAM",
        message: `Placement ${sorted.join(" and ")}: team "${teamId}" is not a team in this session.`,
      });
    }
  }

  const placementsByTeam = new Map<string, number[]>();
  for (const row of rows) {
    if (row.teamId === null) continue;
    const list = placementsByTeam.get(row.teamId);
    if (list) list.push(row.placement);
    else placementsByTeam.set(row.teamId, [row.placement]);
  }
  for (const [teamId, placements] of placementsByTeam) {
    if (placements.length > 1) {
      const name = teamNames?.get(teamId) ?? teamId;
      const sorted = [...placements].sort((a, b) => a - b);
      issues.push({
        code: "DUPLICATE_TEAM",
        message: `Team "${name}" is mapped to placements ${sorted.join(" and ")} — each team exactly once.`,
      });
    }
  }

  const seen = new Set<number>();
  for (const row of rows) {
    if (seen.has(row.placement)) {
      issues.push({
        code: "BAD_PLACEMENTS",
        message: `Duplicate placement ${row.placement}.`,
      });
    }
    seen.add(row.placement);
  }
  if (issues.every((issue) => issue.code !== "BAD_PLACEMENTS")) {
    for (let placement = 1; placement <= rows.length; placement++) {
      if (!seen.has(placement)) {
        issues.push({
          code: "BAD_PLACEMENTS",
          message: `Placements must be 1..${rows.length} with no gaps (missing ${placement}).`,
        });
        break;
      }
    }
  }

  const acknowledged = options?.acknowledgeDuplicatePlayers === true;
  for (const conflict of findDuplicatePlayerConflicts(rows)) {
    const teamsList = conflict.teamIds
      .map((teamId) => {
        const name = teamNames?.get(teamId) ?? teamId;
        const placements = conflict.placements
          .filter((placement) =>
            rows.some(
              (row) => row.placement === placement && row.teamId === teamId,
            ),
          )
          .join(" and ");
        return placements
          ? `${name} (placement ${placements})`
          : name;
      })
      .join(" and ");
    issues.push({
      code: "DUPLICATE_PLAYER",
      acknowledged,
      message:
        `Player "${conflict.displayName}" appears on more than one team — ${teamsList}.` +
        (acknowledged
          ? " (acknowledged)"
          : " Acknowledge this if it is correct before confirming."),
    });
  }

  for (const row of rows) {
    if (row.players.length < 1 || row.players.length > 4) {
      issues.push({
        code: "BAD_SQUAD_SIZE",
        message: `Placement ${row.placement}: ${row.players.length} players (expected 1–4).`,
      });
    }
  }

  return issues;
}
