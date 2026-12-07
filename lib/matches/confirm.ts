import { eq } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import {
  matchResults,
  matches,
  rosters,
  sessions,
  teams,
} from "@/lib/db/schema";
import { learnRosterDelta } from "@/lib/matching";
import { pointsForMatch } from "@/lib/scoring";

import { normalizeName } from "@/lib/matching/normalize";

import {
  duplicatePlayerConflictsKey,
  duplicatePlayerNorms,
  findDuplicatePlayerConflicts,
  validateMapping,
  type SquadRowDraft,
} from "./mapping";

export type ConfirmMatchInput = {
  sessionId: string;
  matchId: string;
  /** Already fully mapped + valid (re-validated here before any write). */
  rows: SquadRowDraft[];
  /**
   * Organizer explicitly acknowledged the same player appearing on more
   * than one team. Re-derived server-side from the rows on every call —
   * the flag alone never suffices; validateMapping re-checks the actual
   * rows against it before anything is written.
   */
  acknowledgeDuplicatePlayers?: boolean;
  /**
   * The exact conflict-set key the organizer acknowledged (see
   * duplicatePlayerConflictsKey). When duplicates exist in the submitted
   * rows, acknowledgement is honoured ONLY if this key matches the key
   * re-derived server-side from those rows — a blanket `true` cannot
   * smuggle in new conflicts that were never shown.
   */
  duplicatePlayerKey?: string;
  /**
   * Teams marked "did not play" for this match. Re-validated server-side
   * against the session roster re-derived below (coverage, both-mapped,
   * foreign-id and at-least-one-row rules live in validateMapping) and
   * persisted on the match. Absent teams get no match_results row.
   * Omitted means the pre-existing full-lobby behaviour (and clears any
   * previously stored list on re-confirm).
   */
  absentTeamIds?: readonly string[];
};

export type ConfirmMatchResult = { ok: true } | { ok: false; message: string };

/**
 * Confirm pipeline (folded C5.4 — Phase B of C5.3): match_results + rosters
 * in ONE transaction, then redirect (caller) to the session page.
 *
 * points computed at confirm-time per ERD §3; standings never re-derive them
 * (computeStandings sums the stored placementPoints/kills).
 */
export async function confirmMatch(
  db: Db,
  input: ConfirmMatchInput,
): Promise<ConfirmMatchResult> {
  const { sessionId, matchId, rows } = input;
  const acknowledgeDuplicatePlayers =
    input.acknowledgeDuplicatePlayers === true;

  const matchRow =
    (
      await db
        .select({ id: matches.id, sessionId: matches.sessionId, status: matches.status })
        .from(matches)
        .where(eq(matches.id, matchId))
        .limit(1)
    )[0] ?? null;
  if (!matchRow || matchRow.sessionId !== sessionId) {
    return { ok: false, message: "Match not found in this session." };
  }
  if (matchRow.status === "confirmed") {
    return { ok: false, message: "Match is already confirmed. Unlock the match first." };
  }

  const sessionRow =
    (
      await db
        .select({ scoringRules: sessions.scoringRules })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1)
    )[0] ?? null;
  if (!sessionRow) {
    return { ok: false, message: "Session not found." };
  }

  const teamNames = new Map<string, string>();
  for (const team of await db
    .select({ id: teams.id, name: teams.name })
    .from(teams)
    .where(eq(teams.sessionId, sessionId))) {
    teamNames.set(team.id, team.name);
  }

  // Ack scope (server-enforced): if the submitted rows contain duplicate
  // players, the acknowledgement must name THIS conflict set. A blanket
  // true — or a key minted for different rows — does not validate
  // conflicts the organizer never saw.
  const derivedKey = duplicatePlayerConflictsKey(rows);
  const ackScopeValid =
    !acknowledgeDuplicatePlayers ||
    findDuplicatePlayerConflicts(rows).length === 0 ||
    input.duplicatePlayerKey === derivedKey;
  if (!ackScopeValid) {
    return {
      ok: false,
      message:
        "Cannot confirm: the duplicate-player acknowledgement does not match these rows. Review the duplicate players and acknowledge them again.",
    };
  }

  // Validate-before-trust (PRD R1): re-run the form validation; blocking
  // issues → no write. Acknowledged duplicate-player issues are reported
  // by validateMapping but do not block — ack scope was re-derived from
  // these exact rows just above, so a hand-crafted payload without a
  // matching acknowledgement is refused here even if a client UI let it
  // through.
  const absentTeamIds = input.absentTeamIds ?? [];
  const issues = validateMapping(rows, teamNames.size, teamNames, {
    acknowledgeDuplicatePlayers,
    absentTeamIds,
  });
  const blockingIssues = issues.filter((issue) => !issue.acknowledged);
  if (blockingIssues.length > 0) {
    const first = blockingIssues[0];
    return {
      ok: false,
      message: `Cannot confirm: ${first ? first.message : "invalid mapping."}`,
    };
  }
  // Roster-learning skip set: acknowledged duplicate names (below).
  const duplicateNorms = duplicatePlayerNorms(rows);

  // Narrowed by the UNMAPPED check above — every row has a team now.
  const mapped: Array<Omit<SquadRowDraft, "teamId"> & { teamId: string }> = [];
  for (const row of rows) {
    if (row.teamId === null) {
      return { ok: false, message: "Cannot confirm: a squad has no team." };
    }
    mapped.push({ ...row, teamId: row.teamId });
  }

  const confirmedAt = new Date().toISOString();

  await db.transaction(async (tx) => {
    // Idempotent re-confirm: replace this match's results cleanly.
    await tx.delete(matchResults).where(eq(matchResults.matchId, matchId));

    for (const row of mapped) {
      const kills = row.players.reduce((sum, player) => sum + player.kills, 0);
      const { placementPoints } = pointsForMatch(
        row.placement,
        kills,
        sessionRow.scoringRules,
      );
      await tx.insert(matchResults).values({
        id: crypto.randomUUID(),
        matchId,
        teamId: row.teamId,
        placement: row.placement,
        kills,
        placementPoints,
        // Guest rows are persisted for match history/audit exactly like
        // competitive rows; every consumer that ranks (standings, MVP,
        // rosters) skips `is_guest` — see standings.ts / aggregate.ts /
        // suggest.ts rebuildRosters. Only the literal true counts.
        isGuest: row.isGuest === true,
        players: row.players.map((player) => ({
          name: player.name,
          kills: player.kills,
        })),
      });

      // Roster learning: first-seen display names win (insert ignores
      // existing (teamId, playerNorm) pairs). Acknowledged duplicate
      // players are SKIPPED on every team: the name is ambiguous evidence
      // (it may be a stand-in, a misread, or the wrong squad), and
      // attaching it to both rosters would poison future suggestions —
      // the human acknowledged the RESULT row, not roster truth. Pinned
      // by tests/matches-confirm.test.ts. rebuildRosters applies the same
      // skip (a name under >1 team in one match is ambiguous there too),
      // so an unlock-triggered rebuild cannot relearn it either.
      // Guest rows teach NOTHING: a guest appearance is not evidence for
      // the mapped team's roster (and rebuildRosters skips them too).
      if (row.isGuest !== true) {
        const learnablePlayers = row.players.filter(
          (player) => !duplicateNorms.has(normalizeName(player.name)),
        );
        for (const entry of learnRosterDelta(row.teamId, learnablePlayers)) {
          await tx.insert(rosters).values(entry).onConflictDoNothing();
        }
      }
    }

    // Persist the absent list with the confirm (cleared/updated on
    // re-confirm). It survives unlockMatch untouched — that path only
    // replaces status/confirmedAt — so a reopened draft reloads the
    // organizer's marks instead of requiring them again. Absent teams
    // have no rows above, hence no match_results rows here.
    // Guest placements persist the same way (the placements ticked guest in
    // THIS confirm, ascending): without them an unlock→reopen→reconfirm
    // cycle would silently promote a guest squad back to competitive.
    const guestPlacements = mapped
      .filter((row) => row.isGuest === true)
      .map((row) => row.placement)
      .sort((a, b) => a - b);
    await tx
      .update(matches)
      .set({
        status: "confirmed",
        confirmedAt,
        absentTeamIds: [...absentTeamIds],
        guestPlacements,
      })
      .where(eq(matches.id, matchId));
  });

  return { ok: true };
}
