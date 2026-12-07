import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import type { RawSquad } from "@/lib/db/schema";
import { addTeamsToSession } from "@/lib/sessions/add-teams";
import { SUPER_RULES } from "@/lib/scoring";

import { testDb } from "./helpers/pg";
import { ensureOrg } from "./helpers/orgs";

const { matches, sessions, teams } = schema;

type PgDb = Awaited<ReturnType<typeof testDb>>["db"];

const OWNER = "11111111-1111-1111-1111-111111111111";
const STRANGER = "22222222-2222-2222-2222-222222222222";

function cleanSquads(count: number): RawSquad[] {
  return Array.from({ length: count }, (_, i) => ({
    placement: i + 1,
    squadTag: "",
    confidence: "high" as const,
    players: [{ name: `Player${i + 1}`, kills: 0 }],
  }));
}

type SeedOpts = {
  teamCount?: number;
  draftSquads?: number | null;
  status?: "active" | "completed";
  matchStatus?: "draft" | "confirmed";
  slotFor?: (index: number) => number | null;
  draftMutate?: (squads: RawSquad[]) => void;
};

/**
 * One session (`s1`) in OWNER's org with `teamCount` teams named
 * Team 1..N on the wizard ladder (slots 5..), and match 1 as a draft
 * carrying `draftSquads` clean squads (or no match/null draft).
 */
async function seedSession(db: PgDb, opts: SeedOpts = {}): Promise<string> {
  const teamCount = opts.teamCount ?? 16;
  const orgId = await ensureOrg(db, OWNER);
  await db.insert(sessions).values({
    id: "s1",
    userId: OWNER,
    orgId,
    name: "Add Teams Session",
    plannedMatches: 6,
    teamCount,
    templateId: "pmpl-light",
    scoringRules: SUPER_RULES,
    status: opts.status ?? "active",
    createdAt: "2025-01-01T00:00:00.000Z",
  });
  for (let i = 0; i < teamCount; i++) {
    await db.insert(teams).values({
      id: `t${i + 1}`,
      sessionId: "s1",
      name: `Team ${i + 1}`,
      slotNumber: opts.slotFor ? opts.slotFor(i) : 5 + i,
    });
  }
  if (opts.draftSquads !== null) {
    await db.insert(matches).values({
      id: "m1",
      sessionId: "s1",
      matchNo: 1,
      status: opts.matchStatus ?? "draft",
      rawSquadData:
        opts.draftSquads === undefined
          ? null
          : (() => {
              const squads = cleanSquads(opts.draftSquads);
              opts.draftMutate?.(squads);
              return squads;
            })(),
      createdAt: "2025-01-01T00:00:00.000Z",
    });
  }
  return orgId;
}

async function teamRows(db: PgDb) {
  return db.select().from(teams).where(eq(teams.sessionId, "s1"));
}

async function storedTeamCount(db: PgDb): Promise<number | undefined> {
  return (
    await db.select().from(sessions).where(eq(sessions.id, "s1"))
  )[0]?.teamCount;
}

describe("addTeamsToSession", () => {
  let cleanup: () => Promise<void>;
  let db: PgDb;

  beforeEach(async () => {
    ({ db, cleanup } = await testDb());
  });

  afterEach(async () => cleanup());

  it("happy path: adds 3 teams, moves teamCount 16 → 19, slots unique on the ladder, existing rows untouched", async () => {
    await seedSession(db, { draftSquads: 19 });
    const before = await teamRows(db);

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["  Nova Legends ", "Wildcard", "Last Chance"],
      userId: OWNER,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.teamCount).toBe(19);
    expect(result.addedTeams.map((t) => t.name)).toEqual([
      "Nova Legends",
      "Wildcard",
      "Last Chance",
    ]);

    const after = await teamRows(db);
    expect(after).toHaveLength(19);
    expect(await storedTeamCount(db)).toBe(19);

    // Existing teams byte-identical (ids, names, slots).
    for (const original of before) {
      const now = after.find((t) => t.id === original.id);
      expect(now).toMatchObject({
        name: original.name,
        slotNumber: original.slotNumber,
      });
    }
    // New slots continue the 5.. ladder (21, 22, 23) and stay unique.
    const added = after.filter((t) => !before.some((b) => b.id === t.id));
    expect(added.map((t) => t.slotNumber).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([
      21,
      22,
      23,
    ]);
    expect(new Set(after.map((t) => t.slotNumber)).size).toBe(19);
  });

  it("slots skip numbers already in use instead of colliding", async () => {
    // Team 1 manually holds slot 21 — the first ladder slot for a new team.
    await seedSession(db, {
      draftSquads: 19,
      slotFor: (i) => (i === 0 ? 21 : 5 + i),
    });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["Nova Legends", "Wildcard", "Last Chance"],
      userId: OWNER,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.addedTeams.map((t) => t.slotNumber)).toEqual([22, 23, 24]);
    const slots = (await teamRows(db)).map((t) => t.slotNumber);
    expect(new Set(slots).size).toBe(slots.length);
  });

  it("resulting count of exactly 25 is allowed", async () => {
    await seedSession(db, { teamCount: 24, draftSquads: 25 });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["The Twenty-Fifth"],
      userId: OWNER,
    });

    expect(result.ok).toBe(true);
    expect(await storedTeamCount(db)).toBe(25);
    expect(await teamRows(db)).toHaveLength(25);
  });

  it("completed session → refused, zero writes", async () => {
    await seedSession(db, { draftSquads: 19, status: "completed" });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["A", "B", "C"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/completed/i);
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("duplicate of an existing team name (case-insensitive) → refused, zero writes", async () => {
    await seedSession(db, { draftSquads: 19 });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["team 3", "Wildcard", "Last Chance"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/already/i);
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("duplicate within the new names → refused, zero writes", async () => {
    await seedSession(db, { draftSquads: 19 });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["Wildcard", " WILDCARD ", "Last Chance"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it.each([
    ["blank", ["", "Wildcard", "Last Chance"]],
    ["over 60 characters", ["A".repeat(61), "Wildcard", "Last Chance"]],
  ])("invalid name (%s) → refused, zero writes", async (_label, names) => {
    await seedSession(db, { draftSquads: 19 });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: names as string[],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("names count ≠ extracted extras → refused, zero writes", async () => {
    await seedSession(db, { draftSquads: 19 });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["Only One", "Only Two"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/19|3/);
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("result over 25 teams → refused, zero writes", async () => {
    await seedSession(db, { teamCount: 23, draftSquads: 26 });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["One", "Two", "Three"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/25/);
    expect(await storedTeamCount(db)).toBe(23);
    expect(await teamRows(db)).toHaveLength(23);
  });

  it("foreign session and missing session are indistinguishable and write nothing", async () => {
    await seedSession(db, { draftSquads: 19 });
    await ensureOrg(db, STRANGER);

    const foreign = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["A", "B", "C"],
      userId: STRANGER,
    });
    const missing = await addTeamsToSession(db, {
      sessionId: "no-such-session",
      matchNo: 1,
      names: ["A", "B", "C"],
      userId: OWNER,
    });

    expect(foreign.ok).toBe(false);
    expect(missing.ok).toBe(false);
    if (foreign.ok || missing.ok) return;
    expect(foreign.code).toBe("SESSION_NOT_FOUND");
    expect(missing.code).toBe("SESSION_NOT_FOUND");
    expect(foreign.message).toBe(missing.message);
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("no draft for the match (null rawSquadData) → refused, zero writes", async () => {
    await seedSession(db, { draftSquads: undefined });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["A", "B", "C"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("confirmed match → refused, zero writes", async () => {
    await seedSession(db, { draftSquads: 19, matchStatus: "confirmed" });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["A", "B", "C"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("stored teamCount drifted from the team rows → refused with a drift message, zero writes", async () => {
    await seedSession(db, { draftSquads: 19 });
    await db
      .update(sessions)
      .set({ teamCount: 15 })
      .where(eq(sessions.id, "s1"));

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["A", "B", "C", "D"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("TEAM_COUNT_DRIFT");
    expect(result.message).toMatch(/does not match|registered/i);
    expect(await storedTeamCount(db)).toBe(15);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("structurally broken draft (duplicate placement) → refused server-side, zero writes", async () => {
    await seedSession(db, {
      draftSquads: 19,
      draftMutate: (squads) => {
        squads[1]!.placement = 1;
      },
    });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["A", "B", "C"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_DRAFT");
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("structurally broken draft (same player in two squads) → refused server-side, zero writes", async () => {
    await seedSession(db, {
      draftSquads: 19,
      draftMutate: (squads) => {
        squads[18]!.players = [{ name: " player1 ", kills: 0 }];
      },
    });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["A", "B", "C"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_DRAFT");
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("structurally broken draft (all-drift duplicate squad, no shared exact player) → refused server-side, zero writes", async () => {
    await seedSession(db, {
      draftSquads: 19,
      draftMutate: (squads) => {
        // Placement 19 is an all-drift re-read of placement 2: same tag,
        // every name drifted by one edit, zero shared normalized players —
        // the exact-duplicate check passes, duplicate-squad evidence does not.
        squads[1]!.squadTag = "XYZ";
        squads[18]!.squadTag = "XYZ";
        squads[18]!.players = [{ name: "Player2x", kills: 0 }];
      },
    });

    const result = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["A", "B", "C"],
      userId: OWNER,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_DRAFT");
    expect(await storedTeamCount(db)).toBe(16);
    expect(await teamRows(db)).toHaveLength(16);
  });

  it("concurrent fix attempts: exactly one succeeds, the other is a typed refusal (never a thrown unique violation)", async () => {
    await seedSession(db, { draftSquads: 19 });

    const settled = await Promise.allSettled([
      addTeamsToSession(db, {
        sessionId: "s1",
        matchNo: 1,
        names: ["Alpha", "Bravo", "Charlie"],
        userId: OWNER,
      }),
      addTeamsToSession(db, {
        sessionId: "s1",
        matchNo: 1,
        names: ["Delta", "Echo", "Foxtrot"],
        userId: OWNER,
      }),
    ]);

    expect(settled.every((r) => r.status === "fulfilled")).toBe(true);
    const values = settled.map((r) =>
      r.status === "fulfilled" ? r.value : null,
    );
    expect(values.filter((v) => v?.ok)).toHaveLength(1);
    expect(values.filter((v) => v && !v.ok)).toHaveLength(1);
    expect(await storedTeamCount(db)).toBe(19);
    expect(await teamRows(db)).toHaveLength(19);
  });

  it("a failed call after a successful one leaves the successful state intact", async () => {
    await seedSession(db, { draftSquads: 19 });
    const ok = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["Nova Legends", "Wildcard", "Last Chance"],
      userId: OWNER,
    });
    expect(ok.ok).toBe(true);

    // The draft now matches the session — a second fix has no extras.
    const again = await addTeamsToSession(db, {
      sessionId: "s1",
      matchNo: 1,
      names: ["Latecomer"],
      userId: OWNER,
    });
    expect(again.ok).toBe(false);
    expect(await storedTeamCount(db)).toBe(19);
    expect(await teamRows(db)).toHaveLength(19);
  });
});
