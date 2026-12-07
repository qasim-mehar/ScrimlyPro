/**
 * Review-form state validation (PRD §F3 — confirm gating).
 * Pure: no DB, no env. The form calls this live to enable/disable Confirm;
 * confirmMatch re-runs it server-side before writing anything (PRD R1).
 */

import type { RawSquad } from "@/lib/db/schema";
import { normalizeName } from "@/lib/matching/normalize";

export type SquadRowDraft = {
  placement: number;
  squadTag: string;
  /** Dropdown selection — null until the organizer picks a team. */
  teamId: string | null;
  players: Array<{ name: string; kills: number }>;
};

export type MappingIssueCode =
  | "UNMAPPED"
  | "MISSING_ROWS"
  | "DUPLICATE_TEAM"
  | "DUPLICATE_PLAYER"
  | "BAD_PLACEMENTS"
  | "BAD_SQUAD_SIZE";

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
};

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
 * to one of those teams). Deterministic: conflicts sorted by playerNorm,
 * placements ascending.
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
};

/**
 * Boundary between untrusted OCR JSON and the form: sort placement ASC and
 * coerce the fields Gemini may omit (live reads drop squadTag/confidence,
 * which otherwise crash tag affinity with normalize(undefined)).
 */
export function sanitizeSquads(squads: RawSquad[]): CleanSquad[] {
  return [...squads]
    .sort((a, b) => a.placement - b.placement)
    .map((squad) => ({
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
    }));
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
  if (rows.length < teamCount) {
    issues.push({
      code: "MISSING_ROWS",
      message: `Match covers ${rows.length} of ${teamCount} teams — add the missing squads (add-row) before confirming.`,
    });
  } else if (rows.length > teamCount) {
    issues.push({
      code: "MISSING_ROWS",
      message: `Match has ${rows.length} squads for ${teamCount} teams — there are more squads than registered teams. Fix the session team count or remove the extra rows before confirming.`,
    });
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
