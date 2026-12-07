"use server";

import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";

import { requireSessionAccess } from "@/lib/orgs/roles";
import { withUserDb } from "@/lib/db/user";
import { matches, sessions } from "@/lib/db/schema";
import { orgMemberPredicate } from "@/lib/orgs/orgs";
import { confirmMatch, type ConfirmMatchResult } from "@/lib/matches/confirm";
import type { SquadRowDraft } from "@/lib/matches/mapping";
import { addTeamsToSession } from "@/lib/sessions/add-teams";

/**
 * Guarded wrappers (WP6/M2): requireSessionAccess (verified user + org
 * membership, 404 on missing/foreign) → withUserDb (RLS-scoped queries,
 * explicit org-membership predicate as the belt) → revalidate. Zero
 * validation logic of their own — lib/matches owns it.
 */
export async function confirmMatchAction(
  sessionId: string,
  matchNo: number,
  rows: SquadRowDraft[],
  // Organizer acknowledgement for duplicate players across teams. This is
  // the ONLY new trust boundary and it is validated, never trusted: the
  // lib re-derives the conflicts from the submitted rows and enforces
  // them server-side before any write (see lib/matches/confirm.ts).
  acknowledgeDuplicatePlayers?: boolean,
  // Exact conflict-set key the organizer acknowledged; confirmMatch
  // re-derives it from the submitted rows and refuses on any mismatch.
  duplicatePlayerKey?: string,
  // Teams marked "did not play" for this match. Shape-checked here
  // (a string array); semantics — coverage, session membership, never
  // both mapped and absent — are re-validated in confirmMatch against
  // the roster re-derived server-side, never trusted from the client.
  absentTeamIds?: string[],
): Promise<ConfirmMatchResult> {
  if (
    absentTeamIds !== undefined &&
    (!Array.isArray(absentTeamIds) ||
      absentTeamIds.some((id) => typeof id !== "string"))
  ) {
    return {
      ok: false,
      message: "Cannot confirm: the absent-teams list is invalid.",
    };
  }
  const { user } = await requireSessionAccess(sessionId);
  const result = await withUserDb({ sub: user.id }, async (userDb) => {
    const matchRow =
      (
        await userDb
          .select({ id: matches.id })
          .from(matches)
          .innerJoin(sessions, eq(sessions.id, matches.sessionId))
          .where(
            and(
              eq(matches.sessionId, sessionId),
              eq(matches.matchNo, matchNo),
              orgMemberPredicate(user.id),
            ),
          )
          .limit(1)
      )[0] ?? null;
    if (!matchRow) {
      return { ok: false, message: "Match not found in this session." } as const;
    }
    return confirmMatch(userDb, {
      sessionId,
      matchId: matchRow.id,
      rows,
      acknowledgeDuplicatePlayers: acknowledgeDuplicatePlayers === true,
      duplicatePlayerKey:
        typeof duplicatePlayerKey === "string" ? duplicatePlayerKey : undefined,
      absentTeamIds,
    });
  });
  if (result.ok) revalidatePath(`/sessions/${sessionId}`);
  return result;
}

/**
 * Free-tier manual entry (R8): create/reopen a draft match with an EMPTY
 * squad list so the page renders ReviewForm. Deliberately no entitlement
 * gate, no Gemini call, and no usage_events row — manual entry is free and
 * unmetered. Mirrors the ingest preconditions (active session, matchNo range,
 * not confirmed) and the exact draft-insert shape.
 */
export async function startManualEntryAction(
  sessionId: string,
  matchNo: number,
): Promise<ConfirmMatchResult> {
  const { user } = await requireSessionAccess(sessionId);
  const result = await withUserDb({ sub: user.id }, async (userDb) => {
    const session =
      (
        await userDb
          .select({
            status: sessions.status,
            plannedMatches: sessions.plannedMatches,
          })
          .from(sessions)
          .where(and(eq(sessions.id, sessionId), orgMemberPredicate(user.id)))
          .limit(1)
      )[0] ?? null;
    if (!session) {
      return { ok: false, message: "Session not found." } as const;
    }
    if (session.status === "completed") {
      return {
        ok: false,
        message: "Session is completed. Reopen the session first.",
      } as const;
    }
    if (
      !Number.isInteger(matchNo) ||
      matchNo < 1 ||
      matchNo > session.plannedMatches
    ) {
      return {
        ok: false,
        message: `matchNo must be an integer 1..${session.plannedMatches} (planned matches).`,
      } as const;
    }

    const existing =
      (
        await userDb
          .select({
            id: matches.id,
            status: matches.status,
            rawSquadData: matches.rawSquadData,
          })
          .from(matches)
          .where(
            and(eq(matches.sessionId, sessionId), eq(matches.matchNo, matchNo)),
          )
          .limit(1)
      )[0] ?? null;

    if (existing?.status === "confirmed") {
      return {
        ok: false,
        message: "Match is already confirmed. Unlock the match first.",
      } as const;
    }
    if (!existing) {
      await userDb.insert(matches).values({
        id: crypto.randomUUID(),
        sessionId,
        matchNo,
        status: "draft",
        rawSquadData: [],
        createdAt: new Date().toISOString(),
      });
    } else if (existing.rawSquadData === null) {
      // Reopen after a reparse discard: [] is truthy → the page shows review.
      // The discarded read's guest ticks go with it (reparse already clears
      // them; this keeps the manual-reopen path consistent).
      await userDb
        .update(matches)
        .set({ rawSquadData: [], guestPlacements: [] })
        .where(eq(matches.id, existing.id));
    }
    return { ok: true } as const;
  });
  if (result.ok) revalidatePath(`/sessions/${sessionId}/matches/${matchNo}`);
  return result;
}

/**
 * Team-count fix (mismatch campaign): the saved read contains more squads
 * than the session has teams, so the organizer names the extra teams and
 * the session grows to fit the evidence — same draft, no re-upload, no
 * re-read, no quota charge (this action writes no usage row and calls no
 * model). Guarded exactly like the actions above: requireSessionAccess
 * (404 for foreign sessions) → withUserDb → the lib transaction, which
 * re-checks status/count/names/slots before writing anything.
 */
export async function fixSessionTeamCountAction(
  sessionId: string,
  matchNo: number,
  names: string[],
): Promise<ConfirmMatchResult> {
  const { user } = await requireSessionAccess(sessionId);
  const result = await withUserDb({ sub: user.id }, async (userDb) =>
    addTeamsToSession(userDb, { sessionId, matchNo, names, userId: user.id }),
  );
  if (!result.ok) {
    return { ok: false, message: result.message };
  }
  revalidatePath(`/sessions/${sessionId}/matches/${matchNo}`);
  revalidatePath(`/sessions/${sessionId}`);
  return { ok: true };
}

/** Discard a bad OCR draft — the page returns to the upload state (R8). */
export async function reparseAction(
  sessionId: string,
  matchNo: number,
): Promise<ConfirmMatchResult> {
  const { user } = await requireSessionAccess(sessionId);
  const result = await withUserDb({ sub: user.id }, async (userDb) => {
    const matchRow =
      (
        await userDb
          .select({ id: matches.id })
          .from(matches)
          .innerJoin(sessions, eq(sessions.id, matches.sessionId))
          .where(
            and(
              eq(matches.sessionId, sessionId),
              eq(matches.matchNo, matchNo),
              orgMemberPredicate(user.id),
            ),
          )
          .limit(1)
      )[0] ?? null;
    if (!matchRow) {
      return { ok: false, message: "Match not found in this session." } as const;
    }
    // Discarding the read also discards its "did not play" marks, its guest
    // ticks, and its consensus double-check outcome — they described the
    // unlocked read, not whatever gets uploaded next.
    await userDb
      .update(matches)
      .set({
        rawSquadData: null,
        absentTeamIds: [],
        guestPlacements: [],
        readWarnings: [],
      })
      .where(eq(matches.id, matchRow.id));
    return { ok: true } as const;
  });
  if (result.ok) revalidatePath(`/sessions/${sessionId}/matches/${matchNo}`);
  return result;
}
