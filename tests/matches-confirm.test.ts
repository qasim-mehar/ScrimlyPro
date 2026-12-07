import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import { SAMPLE_MATCHES } from "@/lib/fixtures/sampleMatches";
import { confirmMatch } from "@/lib/matches/confirm";
import { duplicatePlayerConflictsKey } from "@/lib/matches/mapping";
import type { SquadRowDraft } from "@/lib/matches/mapping";
import { normalizeName } from "@/lib/matching";
import { computeStandings, pointsForMatch, SUPER_RULES } from "@/lib/scoring";
import { unlockMatch } from "@/lib/sessions/lifecycle";

import { testDb } from "./helpers/pg";
import { ensureOrg } from "./helpers/orgs";

const { matchResults, matches, rosters, sessions, teams } = schema;

type PgDb = Awaited<ReturnType<typeof testDb>>["db"];

/** 16 teams t1..t16 (+ names), one active session, one draft match m1. */
async function seedSixteen(db: PgDb): Promise<{ teamIds: string[] }> {
  await db.insert(sessions).values({
    id: "s1",
    userId: "99999999-9999-9999-9999-999999999991",
    orgId: await ensureOrg(db, "99999999-9999-9999-9999-999999999991"),
    name: "Confirm Session",
    plannedMatches: 6,
    teamCount: 16,
    scoringRules: SUPER_RULES,
    createdAt: "2025-01-01T00:00:00.000Z",
  });
  const teamIds: string[] = [];
  for (let i = 1; i <= 16; i++) {
    const id = `t${i}`;
    teamIds.push(id);
    await db.insert(teams).values({ id, sessionId: "s1", name: `Team ${i}` });
  }
  await db.insert(matches).values({
    id: "m1",
    sessionId: "s1",
    matchNo: 1,
    status: "draft",
    rawSquadData: SAMPLE_MATCHES[0],
    createdAt: "2025-01-01T00:00:00.000Z",
  });
  return { teamIds };
}

/** Fixture squads mapped placement i → teamIds[i], kills intact. */
function mappedRows(teamIds: string[]): SquadRowDraft[] {
  return SAMPLE_MATCHES[0]!.map((squad, i) => ({
    placement: squad.placement,
    squadTag: squad.squadTag,
    teamId: teamIds[i]!,
    players: squad.players.map((p) => ({ name: p.name, kills: p.kills })),
  }));
}

describe("confirmMatch", () => {
  let cleanup: () => Promise<void>;
  let db: PgDb;

  beforeEach(async () => {
    ({ db, cleanup } = await testDb());
  });

  afterEach(async () => cleanup());

  it("happy path → 16 result rows, kills = player sums, PP via pointsForMatch, confirmed + confirmedAt", async () => {
    const { teamIds } = await seedSixteen(db);
    // Squad 1 gets a 23-kill total: SUPER placement 1 → pp 10.
    const rows = mappedRows(teamIds);
    rows[0]!.players = [
      { name: "A", kills: 10 },
      { name: "B", kills: 8 },
      { name: "C", kills: 5 },
    ];

    const result = await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows });

    expect(result).toEqual({ ok: true });

    const results = await db
      .select()
      .from(matchResults)
      .where(eq(matchResults.matchId, "m1"));
    expect(results).toHaveLength(16);

    const winner = results.find((r) => r.placement === 1);
    expect(winner?.teamId).toBe("t1");
    expect(winner?.kills).toBe(23);
    const expected = pointsForMatch(1, 23, SUPER_RULES);
    expect(expected.placementPoints).toBe(10);
    expect(winner?.placementPoints).toBe(10);
    expect(winner?.players).toEqual([
      { name: "A", kills: 10 },
      { name: "B", kills: 8 },
      { name: "C", kills: 5 },
    ]);

    // Every row: kills = its players' sum, pp = pointsForMatch.
    for (const r of results) {
      const sum = r.players.reduce((s, p) => s + p.kills, 0);
      expect(r.kills).toBe(sum);
      expect(r.placementPoints).toBe(
        pointsForMatch(r.placement, r.kills, SUPER_RULES).placementPoints,
      );
    }

    const match = await db.select().from(matches).where(eq(matches.id, "m1"));
    expect(match[0]?.status).toBe("confirmed");
    expect(typeof match[0]?.confirmedAt).toBe("string");
  });

  it("rosters learned: team's names present, normalized", async () => {
    const { teamIds } = await seedSixteen(db);

    expect(
      await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows: mappedRows(teamIds) }),
    ).toEqual({ ok: true });

    const learned = await db.select().from(rosters).where(eq(rosters.teamId, "t1"));
    // TRB Gaming's 4 fixture names (incl. the drifted TF×MAₛOOR spelling).
    expect(learned).toHaveLength(4);
    for (const name of ["TRB HANAN", "TRB ARYAN", "TRB ZORAWAR", "TF×MAₛOOR"]) {
      expect(
        learned.some(
          (r) =>
            r.playerNorm === normalizeName(name) && r.displayName === name,
        ),
      ).toBe(true);
    }
  });

  it("re-confirm replaces: stale draft rows → single set, updated values (idempotent)", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);

    expect(await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows })).toEqual({
      ok: true,
    });
    // A draft carrying stale rows (e.g. retried submit) is replaced, not doubled.
    await db.update(matches).set({ status: "draft", confirmedAt: null }).where(eq(matches.id, "m1"));
    rows[0]!.players[0]!.kills = 9;
    expect(await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows })).toEqual({
      ok: true,
    });

    const results = await db
      .select()
      .from(matchResults)
      .where(eq(matchResults.matchId, "m1"));
    expect(results).toHaveLength(16);
    const first = results.find((r) => r.placement === 1);
    const sum = rows[0]!.players.reduce((s, p) => s + p.kills, 0);
    expect(first?.kills).toBe(sum);
    expect(first?.players[0]?.kills).toBe(9);

    const match = await db.select().from(matches).where(eq(matches.id, "m1"));
    expect(match[0]?.status).toBe("confirmed");
  });

  it("confirmed match → {ok:false}, DB untouched", async () => {
    const { teamIds } = await seedSixteen(db);
    await db
      .update(matches)
      .set({ status: "confirmed", confirmedAt: "2025-01-01T00:05:00.000Z" })
      .where(eq(matches.id, "m1"));

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows: mappedRows(teamIds),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/Unlock the match first/);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
  });

  it("unmapped rows → {ok:false}, no write", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    rows[4]!.teamId = null;

    const result = await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows });

    expect(result.ok).toBe(false);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
    expect(await db.select().from(rosters)).toHaveLength(0);
    expect(
      (await db.select().from(matches).where(eq(matches.id, "m1")))[0]?.status,
    ).toBe("draft");
  });

  it("duplicate teams → {ok:false}, no write", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    rows[1]!.teamId = teamIds[0]!;

    const result = await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("Team 1");
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
  });

  it("wrong session → {ok:false}", async () => {
    const { teamIds } = await seedSixteen(db);

    const result = await confirmMatch(db, {
      sessionId: "other",
      matchId: "m1",
      rows: mappedRows(teamIds),
    });

    expect(result.ok).toBe(false);
  });

  it("17 rows on a 16-team session → rejected, no write, and the message never says to add missing squads", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    rows.push({
      placement: 17,
      squadTag: "",
      teamId: "t17-not-registered",
      players: [{ name: "Extra", kills: 0 }],
    });

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).not.toContain("add the missing");
    expect(
      await db
        .select()
        .from(matchResults)
        .where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
    expect(
      (await db.select().from(matches).where(eq(matches.id, "m1")))[0]?.status,
    ).toBe("draft");
  });

  it("same player on two teams without acknowledgement → refused server-side, no write (bypass attempt)", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    const dupName = rows[0]!.players[0]!.name;
    rows[1]!.players[0]!.name = dupName;

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/more than one team|appears on/i);
    expect(
      await db
        .select()
        .from(matchResults)
        .where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
    expect(await db.select().from(rosters)).toHaveLength(0);
    expect(
      (await db.select().from(matches).where(eq(matches.id, "m1")))[0]?.status,
    ).toBe("draft");
  });

  it("acknowledged duplicate → confirms, and the ambiguous name is learned onto NEITHER roster", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    const dupName = rows[0]!.players[0]!.name;
    rows[1]!.players[0]!.name = dupName;

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
      acknowledgeDuplicatePlayers: true,
      duplicatePlayerKey: duplicatePlayerConflictsKey(rows),
    });

    expect(result).toEqual({ ok: true });
    expect(
      await db
        .select()
        .from(matchResults)
        .where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(16);

    // Roster decision (pinned): an acknowledged duplicate name is ambiguous
    // evidence — it must not poison either team's learned roster, because
    // rosters drive future suggestions. Every OTHER player still learns.
    const dupNorm = normalizeName(dupName);
    const learned = await db.select().from(rosters);
    expect(learned.some((r) => r.playerNorm === dupNorm)).toBe(false);
    const t1Learned = learned.filter((r) => r.teamId === "t1");
    const expectedT1 = rows[0]!.players
      .map((p) => normalizeName(p.name))
      .filter((n) => n !== dupNorm);
    expect(t1Learned.map((r) => r.playerNorm).sort()).toEqual(
      [...expectedT1].sort(),
    );
    expect(expectedT1.length).toBeGreaterThan(0);
  });

  it("ack scope: blanket true without the matching key — or with a stale key — is refused", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    rows[1]!.players[0]!.name = rows[0]!.players[0]!.name;

    const noKey = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
      acknowledgeDuplicatePlayers: true,
    });
    expect(noKey.ok).toBe(false);

    const staleKey = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
      acknowledgeDuplicatePlayers: true,
      duplicatePlayerKey: "player1@1=t1",
    });
    expect(staleKey.ok).toBe(false);
    if (staleKey.ok) return;
    expect(staleKey.message).toMatch(/does not match/);
    expect(
      await db
        .select()
        .from(matchResults)
        .where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
  });

  it("acknowledged duplicate + another blocking gate (unmapped row) still refuses", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    rows[1]!.players[0]!.name = rows[0]!.players[0]!.name;
    rows[2]!.teamId = null;

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
      acknowledgeDuplicatePlayers: true,
      duplicatePlayerKey: duplicatePlayerConflictsKey(rows),
    });

    expect(result.ok).toBe(false);
    expect(
      await db
        .select()
        .from(matchResults)
        .where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
  });

  it("acknowledgement with clean rows changes nothing (normal confirm)", async () => {
    const { teamIds } = await seedSixteen(db);

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows: mappedRows(teamIds),
      acknowledgeDuplicatePlayers: true,
    });

    expect(result).toEqual({ ok: true });
    expect(
      await db
        .select()
        .from(matchResults)
        .where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(16);
  });

  it("15-mapped confirm (one team has no row) → rejected, no write (C7.1)", async () => {
    const { teamIds } = await seedSixteen(db);
    // 15 squads, each mapped to a distinct team — still not confirmable.
    const rows = mappedRows(teamIds).slice(0, 15);

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/15 of 16/);
    expect(
      await db
        .select()
        .from(matchResults)
        .where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
    expect(await db.select().from(rosters)).toHaveLength(0);
    expect(
      (await db.select().from(matches).where(eq(matches.id, "m1")))[0]?.status,
    ).toBe("draft");
  });

  it("absent teams: 13 mapped rows + 3 absent confirms; absent teams get no result row and zero standings", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds).slice(0, 13);
    const absent = ["t14", "t15", "t16"];

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
      absentTeamIds: absent,
    });
    expect(result).toEqual({ ok: true });

    const results = await db
      .select()
      .from(matchResults)
      .where(eq(matchResults.matchId, "m1"));
    expect(results).toHaveLength(13);
    expect(results.some((r) => absent.includes(r.teamId))).toBe(false);

    // The absent list is persisted on the match (jsonb round-trip).
    const match = (await db.select().from(matches).where(eq(matches.id, "m1")))[0]!;
    expect(match.status).toBe("confirmed");
    expect(match.absentTeamIds).toEqual(absent);

    // Standings derive only from result rows: absent teams contribute
    // exactly nothing (a zero row, like a team yet to play a match).
    const teamRows = await db.select().from(teams);
    const standings = computeStandings(
      results.map((r) => ({
        teamId: r.teamId,
        placement: r.placement,
        kills: r.kills,
        placementPoints: r.placementPoints,
      })),
      teamRows.map((t) => ({ id: t.id, name: t.name, logoUrl: t.logoUrl })),
      SUPER_RULES,
    );
    for (const absentId of absent) {
      const row = standings.find((s) => s.teamId === absentId)!;
      expect(row.total).toBe(0);
      expect(row.kp).toBe(0);
      expect(row.pp).toBe(0);
      expect(row.wwcd).toBe(0);
    }
    const played = standings.filter((s) => !absent.includes(s.teamId));
    expect(played.every((s) => s.total > 0)).toBe(true);
  });

  it("absent list survives unlock/reopen and a changed list replaces it on reconfirm", async () => {
    const { teamIds } = await seedSixteen(db);
    const absent = ["t14", "t15", "t16"];
    expect(
      await confirmMatch(db, {
        sessionId: "s1",
        matchId: "m1",
        rows: mappedRows(teamIds).slice(0, 13),
        absentTeamIds: absent,
      }),
    ).toEqual({ ok: true });

    // Real unlock path (lifecycle) — must not clear the stored marks.
    expect(await unlockMatch(db, "s1", "m1")).toEqual({ ok: true });
    const unlocked = (
      await db.select().from(matches).where(eq(matches.id, "m1"))
    )[0]!;
    expect(unlocked.status).toBe("draft");
    expect(unlocked.absentTeamIds).toEqual(absent);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);

    // Reconfirm with a changed absent list (14 played, 2 absent).
    expect(
      await confirmMatch(db, {
        sessionId: "s1",
        matchId: "m1",
        rows: mappedRows(teamIds).slice(0, 14),
        absentTeamIds: ["t15", "t16"],
      }),
    ).toEqual({ ok: true });
    const reconfirmed = (
      await db.select().from(matches).where(eq(matches.id, "m1"))
    )[0]!;
    expect(reconfirmed.absentTeamIds).toEqual(["t15", "t16"]);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(14);
  });

  it("hand-crafted foreign absent id (another session's team) is refused server-side, no write", async () => {
    const { teamIds } = await seedSixteen(db);
    // A real team — but of a DIFFERENT session.
    await db.insert(sessions).values({
      id: "s2",
      userId: "99999999-9999-9999-9999-999999999991",
      orgId: await ensureOrg(db, "99999999-9999-9999-9999-999999999991"),
      name: "Other Session",
      plannedMatches: 6,
      teamCount: 1,
      scoringRules: SUPER_RULES,
      createdAt: "2025-01-01T00:00:00.000Z",
    });
    await db.insert(teams).values({ id: "foreign1", sessionId: "s2", name: "Foreign" });

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows: mappedRows(teamIds).slice(0, 15),
      absentTeamIds: ["foreign1"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("foreign1");
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
    const match = (await db.select().from(matches).where(eq(matches.id, "m1")))[0]!;
    expect(match.status).toBe("draft");
    expect(match.absentTeamIds).toEqual([]);
  });

  it("a team both mapped and absent is refused server-side, no write", async () => {
    const { teamIds } = await seedSixteen(db);
    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows: mappedRows(teamIds).slice(0, 15), // t1..t15 mapped
      absentTeamIds: ["t1"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/both mapped/);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
  });

  it("rows + absent one short of the lobby is refused, no write", async () => {
    const { teamIds } = await seedSixteen(db);
    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows: mappedRows(teamIds).slice(0, 13),
      absentTeamIds: ["t14", "t15"],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/15 of 16/);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
    expect(
      (await db.select().from(matches).where(eq(matches.id, "m1")))[0]?.status,
    ).toBe("draft");
  });

  it("reconfirm with the absent list omitted clears the stored marks", async () => {
    const { teamIds } = await seedSixteen(db);
    expect(
      await confirmMatch(db, {
        sessionId: "s1",
        matchId: "m1",
        rows: mappedRows(teamIds).slice(0, 13),
        absentTeamIds: ["t14", "t15", "t16"],
      }),
    ).toEqual({ ok: true });
    expect(await unlockMatch(db, "s1", "m1")).toEqual({ ok: true });

    // Full 16-row reconfirm, absent list omitted entirely.
    expect(
      await confirmMatch(db, {
        sessionId: "s1",
        matchId: "m1",
        rows: mappedRows(teamIds),
      }),
    ).toEqual({ ok: true });
    const match = (await db.select().from(matches).where(eq(matches.id, "m1")))[0]!;
    expect(match.absentTeamIds).toEqual([]);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(16);
  });

  it("every team absent (zero rows) is refused server-side, no write", async () => {
    const { teamIds } = await seedSixteen(db);
    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows: [],
      absentTeamIds: teamIds,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/at least one squad|must remain/i);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
    const match = (await db.select().from(matches).where(eq(matches.id, "m1")))[0]!;
    expect(match.status).toBe("draft");
    expect(match.absentTeamIds).toEqual([]);
  });

  it("empty absent list behaves exactly as before and persists [] (migration default round-trip)", async () => {
    const { teamIds } = await seedSixteen(db);
    // The seeded draft (inserted without the column) reads back the
    // migration default.
    const seeded = (await db.select().from(matches).where(eq(matches.id, "m1")))[0]!;
    expect(seeded.absentTeamIds).toEqual([]);

    expect(
      await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows: mappedRows(teamIds) }),
    ).toEqual({ ok: true });
    const match = (await db.select().from(matches).where(eq(matches.id, "m1")))[0]!;
    expect(match.absentTeamIds).toEqual([]);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(16);
  });

  it("guest squad: persists is_guest=true (history kept), skips roster learning, contributes zero standings", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    // Placement 1 (t1) plays as guest; give it a big line that must count NOWHERE.
    rows[0]!.isGuest = true;
    rows[0]!.players = [
      { name: "GuestStar", kills: 10 },
      { name: "GuestTwo", kills: 8 },
    ];

    expect(await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows })).toEqual({
      ok: true,
    });

    const results = await db
      .select()
      .from(matchResults)
      .where(eq(matchResults.matchId, "m1"));
    expect(results).toHaveLength(16);
    const guest = results.find((r) => r.teamId === "t1")!;
    expect(guest.isGuest).toBe(true);
    expect(guest.placement).toBe(1);
    expect(guest.kills).toBe(18);
    expect(guest.placementPoints).toBe(10); // stored for audit, ignored by standings
    expect(results.every((r) => r.teamId === "t1" || r.isGuest === false)).toBe(true);

    // Roster learning skipped the guest squad entirely.
    expect(
      await db.select().from(rosters).where(eq(rosters.teamId, "t1")),
    ).toEqual([]);
    // ...while a competitive neighbour still learned normally.
    const t2Roster = await db
      .select()
      .from(rosters)
      .where(eq(rosters.teamId, "t2"));
    expect(t2Roster.length).toBeGreaterThan(0);

    // Standings over the persisted rows: t1 is an all-zero registered team
    // despite its guest placement-1, 18-kill line.
    const teams16 = teamIds.map((id, i) => ({
      id,
      name: `Team ${i + 1}`,
      logoUrl: null,
    }));
    const standings = computeStandings(
      results.map((r) => ({
        teamId: r.teamId,
        placement: r.placement,
        kills: r.kills,
        placementPoints: r.placementPoints,
        isGuest: r.isGuest,
      })),
      teams16,
      SUPER_RULES,
    );
    expect(standings.find((s) => s.teamId === "t1")).toMatchObject({
      wwcd: 0,
      pp: 0,
      kp: 0,
      total: 0,
    });

    // Unlock: rosters rebuild from remaining confirmed (none) → empty, and
    // the guest tick PERSISTS on the match (guestPlacements) like the absent
    // marks — the reopened draft must reload it, never silently promote the
    // guest squad back to competitive (hostile-review finding 1).
    expect(await unlockMatch(db, "s1", "m1")).toEqual({ ok: true });
    expect(await db.select().from(rosters)).toEqual([]);
    const unlocked = (
      await db.select().from(matches).where(eq(matches.id, "m1"))
    )[0]!;
    expect(unlocked.status).toBe("draft");
    expect(unlocked.guestPlacements).toEqual([1]);

    // Reconfirm the reopened draft exactly as the review form would rebuild
    // it: guest ticks hydrated from the stored placements.
    const reopenedRows = rows.map((row) => ({
      ...row,
      isGuest: unlocked.guestPlacements.includes(row.placement),
    }));
    expect(
      await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows: reopenedRows }),
    ).toEqual({ ok: true });
    const reconfirmed = await db
      .select()
      .from(matchResults)
      .where(eq(matchResults.matchId, "m1"));
    const guestAgain = reconfirmed.find((r) => r.teamId === "t1")!;
    expect(guestAgain.isGuest).toBe(true);
    expect(
      await db.select().from(rosters).where(eq(rosters.teamId, "t1")),
    ).toEqual([]);
    const matchAgain = (
      await db.select().from(matches).where(eq(matches.id, "m1"))
    )[0]!;
    expect(matchAgain.guestPlacements).toEqual([1]);
  });

  it("guest row sharing a player name with a real row: confirms without acknowledgement and the real roster still learns that name", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    const shared = rows[1]!.players[0]!.name; // t2's first player
    rows[0]!.isGuest = true;
    rows[0]!.players = [{ name: shared, kills: 1 }];

    expect(await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows })).toEqual({
      ok: true,
    });

    const t2Roster = await db
      .select()
      .from(rosters)
      .where(eq(rosters.teamId, "t2"));
    expect(
      t2Roster.some((r) => r.playerNorm === normalizeName(shared)),
    ).toBe(true);
    expect(
      await db.select().from(rosters).where(eq(rosters.teamId, "t1")),
    ).toEqual([]);
  });

  it("guest + absent for the same team is refused server-side, no write", async () => {
    const { teamIds } = await seedSixteen(db);
    // 15 rows (guest t1 among them) + absent [t1] keeps coverage at 16, so
    // the guest/absent conflict is the ONLY blocking reason.
    const rows = mappedRows(teamIds).slice(0, 15);
    rows[0]!.isGuest = true;

    const result = await confirmMatch(db, {
      sessionId: "s1",
      matchId: "m1",
      rows,
      absentTeamIds: ["t1"],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain("guest");
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
    const match = (await db.select().from(matches).where(eq(matches.id, "m1")))[0]!;
    expect(match.status).toBe("draft");
  });

  it("guest row without a team is refused server-side, no write", async () => {
    const { teamIds } = await seedSixteen(db);
    const rows = mappedRows(teamIds);
    rows[0]!.isGuest = true;
    rows[0]!.teamId = null;

    const result = await confirmMatch(db, { sessionId: "s1", matchId: "m1", rows });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/no team selected/i);
    expect(
      await db.select().from(matchResults).where(eq(matchResults.matchId, "m1")),
    ).toHaveLength(0);
  });
});
