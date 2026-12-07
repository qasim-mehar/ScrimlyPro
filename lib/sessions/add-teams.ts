import { and, eq, sql } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import { matches, sessions, teams } from "@/lib/db/schema";
import { findDuplicateSquads } from "@/lib/matches/duplicate-squads";
import { normalizeName } from "@/lib/matching/normalize";
import { orgMemberPredicate } from "@/lib/orgs/orgs";

import { defaultSlotForIndex, findDuplicateSlots } from "./slots";

/**
 * Mirror of the team bounds in lib/sessions/input.ts (4–25 teams, names
 * 1–60 chars). Duplicated as literals instead of importing input.ts — which
 * pulls the graphics registry into every server bundle that touches this
 * path — and pinned by tests/session-add-teams.test.ts against the same
 * numbers validateSessionDraft enforces.
 */
export const MIN_SESSION_TEAMS = 4;
export const MAX_SESSION_TEAMS = 25;
const MAX_TEAM_NAME_LENGTH = 60;

export type AddTeamsErrorCode =
  | "SESSION_NOT_FOUND"
  | "SESSION_COMPLETED"
  | "MATCH_NO_INVALID"
  | "MATCH_NOT_FOUND"
  | "MATCH_CONFIRMED"
  | "NO_DRAFT"
  | "INVALID_DRAFT"
  | "SESSION_UPDATED"
  | "TEAM_COUNT_DRIFT"
  | "NO_EXTRAS"
  | "NAMES_COUNT_MISMATCH"
  | "TEAM_COUNT_OUT_OF_RANGE"
  | "INVALID_TEAM_NAME"
  | "SLOT_EXHAUSTED";

export type AddedTeam = { id: string; name: string; slotNumber: number | null };

export type AddTeamsResult =
  | { ok: true; addedTeams: AddedTeam[]; teamCount: number }
  | { ok: false; code: AddTeamsErrorCode; message: string };

export type AddTeamsInput = {
  sessionId: string;
  matchNo: number;
  /** Organizer-typed names for the squads the read found beyond the setup. */
  names: readonly string[];
  /**
   * Server-verified caller id. The session row is read through the
   * org-membership predicate (the belt; RLS under withUserDb is the
   * suspenders), so a foreign session is indistinguishable from a missing
   * one — no existence leak, exactly like the neighboring actions.
   */
  userId: string;
};

function failure(code: AddTeamsErrorCode, message: string): AddTeamsResult {
  return { ok: false, code, message };
}

/**
 * Grow an existing session by the squads a saved OCR draft found beyond the
 * registered teams — in ONE transaction: insert the new team rows, then set
 * `sessions.teamCount` to the new row count. Every guard is checked BEFORE
 * the first write inside the transaction, so any refusal below leaves the
 * session byte-identical (no partial inserts to roll back, and the DB's
 * unique name / partial-unique slot indexes are never the failure message).
 *
 * The count must come from an explicit organizer action carrying the new
 * team names — nothing here runs on a timer, and no model call or usage row
 * is involved: after this succeeds the same draft simply re-runs
 * suggestions against the enlarged team list.
 *
 * Server-side re-validation mirrors the diagnosis's structural rules
 * (validate-before-trust, like confirmMatch): placements must run exactly
 * 1..draft-length, no normalized player may appear in two squads, and no
 * pair may carry duplicate-squad evidence (lib/matches/duplicate-squads),
 * or the action refuses — growing a session from a structurally broken draft
 * is never offered by the UI and must not become possible by invoking the
 * action directly. The suggestion-evidence threshold stays advisory (the
 * card's primary recommendation): an organizer who has SEEN the pictures
 * may still explicitly grow the session, which is exactly the
 * never-silent invariant — a deliberate action carrying the new names.
 *
 * Pre-existing drift (`sessions.teamCount` ≠ actual team rows) refuses the
 * action instead of silently "repairing" it — confirm already gates on the
 * real rows, and quietly rewriting the stored count could mask corruption
 * elsewhere.
 */
export async function addTeamsToSession(
  db: Db,
  input: AddTeamsInput,
): Promise<AddTeamsResult> {
  const { sessionId, matchNo, names, userId } = input;

  try {
    return await db.transaction(async (tx) => {
    // Serialize concurrent fix attempts for THIS session: the second
    // transaction re-reads the post-first state below (fresh count, no
    // extras) and refuses in typed terms instead of racing the unique
    // indexes. Transaction-scoped, so a failed attempt releases it.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${sessionId}, 0))`,
    );

    const session =
      (
        await tx
          .select({
            id: sessions.id,
            status: sessions.status,
            teamCount: sessions.teamCount,
            plannedMatches: sessions.plannedMatches,
          })
          .from(sessions)
          .where(and(eq(sessions.id, sessionId), orgMemberPredicate(userId)))
          .limit(1)
      )[0] ?? null;
    if (!session) {
      return failure("SESSION_NOT_FOUND", "Session not found.");
    }
    if (session.status === "completed") {
      return failure(
        "SESSION_COMPLETED",
        "This session is completed. Reopen the session before adding teams.",
      );
    }
    if (
      !Number.isInteger(matchNo) ||
      matchNo < 1 ||
      matchNo > session.plannedMatches
    ) {
      return failure(
        "MATCH_NO_INVALID",
        `matchNo must be an integer 1..${session.plannedMatches} (planned matches).`,
      );
    }

    const match =
      (
        await tx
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
    if (!match) {
      return failure(
        "MATCH_NOT_FOUND",
        "No match found for this number in the session.",
      );
    }
    if (match.status === "confirmed") {
      return failure(
        "MATCH_CONFIRMED",
        "Match is already confirmed. Unlock the match first.",
      );
    }
    const draftSquads = match.rawSquadData ?? [];
    if (draftSquads.length === 0) {
      return failure(
        "NO_DRAFT",
        "There is no saved read for this match yet. Upload the screenshots first.",
      );
    }

    // Structural re-validation of the draft (server-side mirror of the
    // diagnosis fix-read rules): placements exactly 1..N unique/contiguous
    // and no normalized player in two squads. A structurally broken read
    // must be fixed or replaced — never used to grow the session.
    const placementSet = new Set<number>();
    for (const squad of draftSquads) placementSet.add(squad.placement);
    let placementsContinuous = placementSet.size === draftSquads.length;
    if (placementsContinuous) {
      for (let placement = 1; placement <= draftSquads.length; placement++) {
        if (!placementSet.has(placement)) {
          placementsContinuous = false;
          break;
        }
      }
    }
    if (!placementsContinuous) {
      return failure(
        "INVALID_DRAFT",
        "This saved read has placement problems. Fix the rows or replace the pictures before adding teams.",
      );
    }
    const placementsByPlayer = new Map<string, Set<number>>();
    for (const squad of draftSquads) {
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
    if ([...placementsByPlayer.values()].some((set) => set.size > 1)) {
      return failure(
        "INVALID_DRAFT",
        "This saved read has the same player in more than one squad. Fix the rows or replace the pictures before adding teams.",
      );
    }
    // Same detector the diagnosis card uses (lib/matches/team-count-
    // diagnosis.ts: duplicateSquads > 0 → fix-read, never fix-session):
    // an all-drift re-read shares NO exact normalized player, so the check
    // above passes it — invoking this action directly must not grow the
    // session from a draft the UI would block. No suggestions are passed:
    // the server has none at this layer, and the same-team suggestion
    // signal (+1) is unreachable from the one-to-one suggestion engine.
    if (findDuplicateSquads(draftSquads).length > 0) {
      return failure(
        "INVALID_DRAFT",
        "This saved read looks like the same squad was read twice. Fix the rows or replace the pictures before adding teams.",
      );
    }

    const existingTeams = await tx
      .select({ id: teams.id, name: teams.name, slotNumber: teams.slotNumber })
      .from(teams)
      .where(eq(teams.sessionId, sessionId));

    if (session.teamCount !== existingTeams.length) {
      return failure(
        "TEAM_COUNT_DRIFT",
        `This session's stored team count (${session.teamCount}) does not match its registered teams (${existingTeams.length}). Fix that mismatch before adding teams.`,
      );
    }

    const extras = draftSquads.length - existingTeams.length;
    if (extras <= 0) {
      return failure(
        "NO_EXTRAS",
        "This read does not have more squads than the session has teams, so there are no teams to add.",
      );
    }

    if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) {
      return failure(
        "NAMES_COUNT_MISMATCH",
        `Enter a name for each of the ${extras} extra teams — the read found ${draftSquads.length} squads for ${existingTeams.length} teams.`,
      );
    }
    if (names.length !== extras) {
      return failure(
        "NAMES_COUNT_MISMATCH",
        `Enter a name for each of the ${extras} extra teams — the read found ${draftSquads.length} squads for ${existingTeams.length} teams.`,
      );
    }

    const resultingCount = existingTeams.length + names.length;
    if (resultingCount < MIN_SESSION_TEAMS || resultingCount > MAX_SESSION_TEAMS) {
      return failure(
        "TEAM_COUNT_OUT_OF_RANGE",
        `Adding ${names.length} teams would make ${resultingCount} teams — a session can have at most ${MAX_SESSION_TEAMS} teams.`,
      );
    }

    // Name rules mirror lib/sessions/input.ts: trimmed 1–60 chars, unique
    // case-insensitively against existing teams and within the new batch.
    const taken = new Map(
      existingTeams.map((team) => [team.name.trim().toLowerCase(), team.name]),
    );
    const seenNew = new Set<string>();
    const trimmedNames: string[] = [];
    for (let i = 0; i < names.length; i++) {
      const raw = names[i]!;
      const name = raw.trim();
      if (name.length < 1 || name.length > MAX_TEAM_NAME_LENGTH) {
        return failure(
          "INVALID_TEAM_NAME",
          `New team ${i + 1}: name must be 1–${MAX_TEAM_NAME_LENGTH} characters.`,
        );
      }
      const key = name.toLowerCase();
      const existing = taken.get(key);
      if (existing !== undefined) {
        return failure(
          "INVALID_TEAM_NAME",
          `A team named "${existing}" is already registered in this session.`,
        );
      }
      if (seenNew.has(key)) {
        return failure(
          "INVALID_TEAM_NAME",
          `"${name}" appears more than once in the new team names.`,
        );
      }
      seenNew.add(key);
      trimmedNames.push(name);
    }

    // Slots: continue the wizard ladder (defaultSlotForIndex of the new
    // team's index), skipping any number already in use in this session.
    const usedSlots = new Set<number>();
    for (const team of existingTeams) {
      if (team.slotNumber !== null) usedSlots.add(team.slotNumber);
    }
    const newSlots: number[] = [];
    for (let i = 0; i < trimmedNames.length; i++) {
      let candidate = defaultSlotForIndex(existingTeams.length + i);
      while (usedSlots.has(candidate)) {
        candidate += 1;
        if (candidate > 99) {
          return failure(
            "SLOT_EXHAUSTED",
            "There is no free room slot (1–99) left for the new teams.",
          );
        }
      }
      usedSlots.add(candidate);
      newSlots.push(candidate);
    }
    if (
      findDuplicateSlots([
        ...existingTeams.map((team) => team.slotNumber),
        ...newSlots,
      ]).size > 0
    ) {
      // Unreachable by construction — fail cleanly rather than lean on the
      // partial-unique index to reject the insert mid-transaction.
      return failure(
        "SLOT_EXHAUSTED",
        "There is no free room slot (1–99) left for the new teams.",
      );
    }

    const addedTeams: AddedTeam[] = trimmedNames.map((name, i) => ({
      id: crypto.randomUUID(),
      name,
      slotNumber: newSlots[i] ?? null,
    }));

    await tx.insert(teams).values(
      addedTeams.map((team) => ({
        id: team.id,
        sessionId,
        name: team.name,
        logoUrl: null,
        slotNumber: team.slotNumber,
      })),
    );
    await tx
      .update(sessions)
      .set({ teamCount: resultingCount })
      .where(eq(sessions.id, sessionId));

    return { ok: true, addedTeams, teamCount: resultingCount };
    });
  } catch (err) {
    // Defense in depth behind the advisory lock + pre-checks: if a unique
    // index still fires (a writer outside this lock, e.g. a concurrent
    // session edit racing the name/slot sets), the transaction has rolled
    // back cleanly — surface a typed, organizer-readable refusal instead
    // of an unhandled 500. Anything else propagates.
    if (isUniqueViolation(err)) {
      return failure(
        "SESSION_UPDATED",
        "This session was just updated by someone else. Refresh the page and check the team list before adding teams again.",
      );
    }
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth++) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (record.code === "23505") return true;
    const message = typeof record.message === "string" ? record.message : "";
    if (
      message.includes("teams_session_name_uq") ||
      message.includes("teams_session_slot_uq") ||
      message.includes("duplicate key value")
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}
