import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { aggregatePlayers, draftMvpTop5 } from "@/lib/mvp";
import { validateMvpEntries, type MvpValidationEntry } from "@/lib/mvp/lock";
import { lockMvpList, rebuildMvp, unlockMvp } from "@/lib/mvp/lifecycle";
import MvpPage from "@/app/sessions/[id]/mvp/page";
import {
  rebuildMvpAction,
  unlockMvpAction,
} from "@/app/sessions/[id]/mvp/actions";
import { RebuildMvpButton } from "@/components/mvp/RebuildMvpButton";
import { UnlockButton } from "@/components/mvp/UnlockButton";

import { testDb } from "./helpers/pg";
import { ensureOrg } from "./helpers/orgs";

/**
 * Page/action integration seams (same pattern as tests/api/
 * ocr-entitlement.test.ts): the verified user and the Db handle are
 * injected here so the REAL MvpPage / server actions run against the
 * throwaway test DB — including requireSessionAccess's notFound() on a
 * foreign/missing session (mocked to a sentinel throw).
 */
const PAGE_OWNER = "22222222-2222-2222-2222-222222222222";
const PAGE_OUTSIDER = "44444444-4444-4444-4444-444444444444";

const pageState = vi.hoisted(() => ({
  db: undefined as unknown as Awaited<ReturnType<typeof testDb>>["db"] | undefined,
  currentUser: undefined as string | null | undefined,
}));

vi.mock("@/lib/supabase/server", () => ({
  getAuthedUser: vi.fn(async () =>
    pageState.currentUser
      ? { id: pageState.currentUser, email: `${pageState.currentUser}@test.dev` }
      : null,
  ),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => pageState.db,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

const { matchResults, matches, mvpLists, sessions, teams } = schema;

type PgDb = Awaited<ReturnType<typeof testDb>>["db"];

const RULES = {
  kill_points: 1,
  placement_points: { "1": 10, "2": 6 },
  default_placement_points: 0,
};

const TEAMS = [{ id: "t1" }, { id: "t2" }];

function entry(
  name: string,
  teamId = "t1",
  kills = 5,
): MvpValidationEntry {
  return { name, teamId, kills };
}

function fiveValid(): MvpValidationEntry[] {
  return [
    entry("BULL", "t1", 7),
    entry("JAZZ", "t1", 7),
    entry("SHADOW", "t1", 7),
    entry("TF BLAZE", "t2", 7),
    entry("TF NOVA", "t2", 7),
  ];
}

describe("validateMvpEntries", () => {
  it("accepts 5 valid entries", () => {
    expect(validateMvpEntries(fiveValid(), TEAMS)).toEqual([]);
  });

  it("rejects 4 entries with one clear message", () => {
    const issues = validateMvpEntries(fiveValid().slice(0, 4), TEAMS);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/exactly 5/i);
  });

  it("rejects 6 entries with one clear message", () => {
    const issues = validateMvpEntries([...fiveValid(), entry("EXTRA")], TEAMS);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/exactly 5/i);
  });

  it("rejects empty and 61-char names, accepts 1–60", () => {
    const base = fiveValid();
    expect(
      validateMvpEntries([{ ...base[0]!, name: "   " }, ...base.slice(1)], TEAMS).length,
    ).toBeGreaterThan(0);
    expect(
      validateMvpEntries([{ ...base[0]!, name: "x".repeat(61) }, ...base.slice(1)], TEAMS).length,
    ).toBeGreaterThan(0);
    expect(
      validateMvpEntries(
        [{ ...base[0]!, name: "x".repeat(60) }, ...base.slice(1)],
        TEAMS,
      ),
    ).toEqual([]);
  });

  it("rejects kills -1, 201, and non-integers; accepts 0 and 200", () => {
    const base = fiveValid();
    for (const kills of [-1, 201, 2.5]) {
      expect(
        validateMvpEntries([{ ...base[0]!, kills }, ...base.slice(1)], TEAMS).length,
      ).toBeGreaterThan(0);
    }
    expect(
      validateMvpEntries([{ ...base[0]!, kills: 0 }, ...base.slice(1)], TEAMS),
    ).toEqual([]);
    expect(
      validateMvpEntries([{ ...base[0]!, kills: 200 }, ...base.slice(1)], TEAMS),
    ).toEqual([]);
  });

  it("rejects unknown teamId", () => {
    const base = fiveValid();
    const issues = validateMvpEntries(
      [{ ...base[0]!, teamId: "ghost" }, ...base.slice(1)],
      TEAMS,
    );
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join(" ")).toMatch(/team/i);
  });

  it("rejects duplicate name+team (after trimming)", () => {
    const base = fiveValid();
    const issues = validateMvpEntries(
      [{ ...base[0]! }, { ...base[1]!, name: "  BULL " }, ...base.slice(2)],
      TEAMS,
    );
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.join(" ")).toMatch(/duplicate/i);
  });

  it("allows the same team with different names (multiple fraggers are normal)", () => {
    expect(validateMvpEntries(fiveValid(), TEAMS)).toEqual([]);
  });

  it("allows the same name on different teams", () => {
    const entries = [
      entry("HANAN", "t1", 5),
      entry("HANAN", "t2", 4),
      entry("A", "t1", 3),
      entry("B", "t1", 2),
      entry("C", "t2", 1),
    ];
    expect(validateMvpEntries(entries, TEAMS)).toEqual([]);
  });
});

describe("mvp lifecycle", () => {
  let cleanup: () => Promise<void>;
  let db: PgDb;

  beforeEach(async () => {
    ({ db, cleanup } = await testDb());
    await db.insert(sessions).values({
      id: "s1",
      userId: "99999999-9999-9999-9999-999999999992",
      orgId: await ensureOrg(db, "99999999-9999-9999-9999-999999999992"),
      name: "S",
      plannedMatches: 6,
      teamCount: 16,
      scoringRules: RULES,
      createdAt: "2025-01-01T00:00:00.000Z",
    });
    await db.insert(teams).values({ id: "t1", sessionId: "s1", name: "Alpha" });
    await db.insert(teams).values({ id: "t2", sessionId: "s1", name: "Beta" });
  });

  afterEach(async () => cleanup());

  it("lockMvpList writes rank 1..5, trimmed names, locked + lockedAt", async () => {
    const padded = fiveValid().map((row, index) =>
      index === 0 ? { ...row, name: "  BULL  " } : row,
    );
    const result = await lockMvpList(db, "s1", padded);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected lock to succeed");

    const saved = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    expect(saved.locked).toBe(true);
    expect(typeof saved.lockedAt).toBe("string");
    expect(saved.entries).toEqual([
      { rank: 1, name: "BULL", teamId: "t1", kills: 7 },
      { rank: 2, name: "JAZZ", teamId: "t1", kills: 7 },
      { rank: 3, name: "SHADOW", teamId: "t1", kills: 7 },
      { rank: 4, name: "TF BLAZE", teamId: "t2", kills: 7 },
      { rank: 5, name: "TF NOVA", teamId: "t2", kills: 7 },
    ]);
  });

  it("re-lock replaces the previous locked list", async () => {
    expect((await lockMvpList(db, "s1", fiveValid())).ok).toBe(true);
    const other: MvpValidationEntry[] = [
      entry("ONE", "t2", 9),
      entry("TWO", "t2", 8),
      entry("THREE", "t1", 7),
      entry("FOUR", "t1", 6),
      entry("FIVE", "t1", 5),
    ];
    const result = await lockMvpList(db, "s1", other);
    expect(result.ok).toBe(true);

    const rows = await db
      .select()
      .from(mvpLists)
      .where(eq(mvpLists.sessionId, "s1"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entries.map((row) => row.name)).toEqual([
      "ONE",
      "TWO",
      "THREE",
      "FOUR",
      "FIVE",
    ]);
    expect(rows[0]!.locked).toBe(true);
  });

  it("invalid input writes nothing", async () => {
    const result = await lockMvpList(db, "s1", fiveValid().slice(0, 4));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected lock to fail");
    expect(result.issues).toHaveLength(1);
    expect(await db.select().from(mvpLists)).toHaveLength(0);
  });

  it("unlockMvp flips locked off and retains entries", async () => {
    expect((await lockMvpList(db, "s1", fiveValid())).ok).toBe(true);
    const before = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    await unlockMvp(db, "s1");
    const after = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    expect(after.locked).toBe(false);
    expect(after.lockedAt).toBeNull();
    expect(after.entries).toEqual(before.entries);
  });

  it("rebuildMvp clears entries AND unlocks in one transaction (the only destructive path)", async () => {
    expect((await lockMvpList(db, "s1", fiveValid())).ok).toBe(true);
    const before = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    expect(before.entries).toHaveLength(5);
    expect(before.locked).toBe(true);

    await rebuildMvp(db, "s1");
    const after = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    // Cleared (so the editor falls back to the fresh aggregate draft)
    // and unlocked — both landed, neither half-applied.
    expect(after.entries).toEqual([]);
    expect(after.locked).toBe(false);
    expect(after.lockedAt).toBeNull();

    // And plain unlock after a rebuild still cannot resurrect entries…
    await unlockMvp(db, "s1");
    const still = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    expect(still.entries).toEqual([]);
    expect(still.locked).toBe(false);
  });

  it("rebuildMvp on a session with no mvp_lists row is a no-op (creates nothing)", async () => {
    await rebuildMvp(db, "s1");
    expect(await db.select().from(mvpLists)).toHaveLength(0);
  });

  it("integration: aggregate confirmed matches → draft top-5 → lock holds the 5", async () => {
    const squads: Record<string, Array<{ name: string; kills: number }>> = {
      m1: [
        { name: "BULL", kills: 4 },
        { name: "JAZZ", kills: 3 },
        { name: "SHADOW", kills: 4 },
        { name: "KALEEM", kills: 1 },
      ],
      m2: [
        { name: "BULL", kills: 3 },
        { name: "JAZZ", kills: 4 },
        { name: "SHADOW", kills: 3 },
        { name: "FAHEEM", kills: 2 },
      ],
    };
    let placement = 1;
    for (const [matchId, players] of Object.entries(squads)) {
      const matchNo = matchId === "m1" ? 1 : 2;
      await db.insert(matches).values({
        id: matchId,
        sessionId: "s1",
        matchNo,
        status: "confirmed",
        createdAt: "2025-01-01T00:00:00.000Z",
        confirmedAt: "2025-01-01T00:05:00.000Z",
      });
      const teamId = matchNo === 1 ? "t1" : "t2";
      await db.insert(matchResults).values({
        id: `r-${matchId}`,
        matchId,
        teamId,
        placement,
        kills: players.reduce((sum, player) => sum + player.kills, 0),
        placementPoints: 10,
        players,
      });
      placement += 1;
    }

    const sourceRows = await db
      .select({
        teamId: matchResults.teamId,
        matchNo: matches.matchNo,
        players: matchResults.players,
      })
      .from(matchResults)
      .innerJoin(matches, eq(matchResults.matchId, matches.id))
      .where(eq(matches.sessionId, "s1"));
    const draft = draftMvpTop5(aggregatePlayers(sourceRows));
    expect(draft).toHaveLength(5);

    const result = await lockMvpList(
      db,
      "s1",
      draft.map((player) => ({
        name: player.displayName,
        teamId: player.teamId,
        kills: player.kills,
      })),
    );
    expect(result.ok).toBe(true);
    const saved = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    expect(saved.entries).toHaveLength(5);
    expect(saved.entries.map((row) => row.rank)).toEqual([1, 2, 3, 4, 5]);
  });
});

/* ------------------------------------------------------------------ */
/* Page banner gate + guarded actions + button copy (integration).    */
/* These pin the wiring the unit suites cannot: transposing the       */
/* staleness arguments in the page, dropping the action guard, or     */
/* reinstating the false unlock copy must each fail here.             */
/* ------------------------------------------------------------------ */

const STALE_WARNING = "Match results changed after this Top 5 was locked";

async function renderMvpPage(): Promise<string> {
  const element = await MvpPage({ params: Promise.resolve({ id: "s1" }) });
  return renderToStaticMarkup(element);
}

describe("MVP page — stale locked banner gate (real page, test DB)", () => {
  let cleanup: () => Promise<void>;
  let db: PgDb;

  beforeEach(async () => {
    ({ db, cleanup } = await testDb());
    pageState.db = db;
    pageState.currentUser = PAGE_OWNER;
    const orgId = await ensureOrg(db, PAGE_OWNER);
    await db.insert(sessions).values({
      id: "s1",
      userId: PAGE_OWNER,
      orgId,
      name: "S",
      plannedMatches: 6,
      teamCount: 16,
      scoringRules: RULES,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await db.insert(teams).values({ id: "t1", sessionId: "s1", name: "Alpha" });
    await db.insert(teams).values({ id: "t2", sessionId: "s1", name: "Beta" });
    // Two confirmed matches: latest confirmation is 2026-01-03.
    for (const [id, matchNo, confirmedAt] of [
      ["m1", 1, "2026-01-02T00:00:00.000Z"],
      ["m2", 2, "2026-01-03T00:00:00.000Z"],
    ] as const) {
      await db.insert(matches).values({
        id,
        sessionId: "s1",
        matchNo,
        status: "confirmed",
        createdAt: "2026-01-01T00:00:00.000Z",
        confirmedAt,
      });
      await db.insert(matchResults).values({
        id: `r-${id}`,
        matchId: id,
        teamId: "t1",
        placement: 1,
        kills: 5,
        placementPoints: 10,
        players: [{ name: "BULL", kills: 5 }],
      });
    }
    await db.insert(mvpLists).values({
      sessionId: "s1",
      entries: fiveValid().map((row, i) => ({ rank: i + 1, ...row })),
      locked: true,
      lockedAt: "2026-01-02T12:00:00.000Z",
    });
  });

  afterEach(async () => cleanup());

  it("locked + results confirmed AFTER the lock → stale warning AND the rebuild action render", async () => {
    const html = await renderMvpPage();
    expect(html).toContain(STALE_WARNING);
    expect(html).toContain("Rebuild from current results");
    // The non-destructive path is offered alongside, in the header.
    expect(html).toContain("Unlock to edit");
  });

  it("locked + lock AT the latest confirmation (equal) → NO warning and NO rebuild button", async () => {
    await db
      .update(mvpLists)
      .set({ lockedAt: "2026-01-03T00:00:00.000Z" })
      .where(eq(mvpLists.sessionId, "s1"));
    const html = await renderMvpPage();
    expect(html).not.toContain(STALE_WARNING);
    expect(html).not.toContain("Rebuild from current results");
    expect(html).toContain("Unlock to edit");
  });

  it("locked + lock AFTER the latest confirmation (fresh) → NO warning", async () => {
    await db
      .update(mvpLists)
      .set({ lockedAt: "2026-01-04T00:00:00.000Z" })
      .where(eq(mvpLists.sessionId, "s1"));
    const html = await renderMvpPage();
    expect(html).not.toContain(STALE_WARNING);
    expect(html).not.toContain("Rebuild from current results");
  });

  it("UNLOCKED + results after the old lock time → editor branch, NO stale warning (gate is locked-only)", async () => {
    await db
      .update(mvpLists)
      .set({ locked: false })
      .where(eq(mvpLists.sessionId, "s1"));
    const html = await renderMvpPage();
    expect(html).not.toContain(STALE_WARNING);
    expect(html).not.toContain("Rebuild from current results");
  });

  it("rebuildMvpAction (member) clears entries + unlocks through the guarded action", async () => {
    const result = await rebuildMvpAction("s1");
    expect(result).toEqual({ ok: true });
    const saved = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    expect(saved.entries).toEqual([]);
    expect(saved.locked).toBe(false);
    expect(saved.lockedAt).toBeNull();
  });

  it("unlockMvpAction (member) PRESERVES entries through the guarded action", async () => {
    const result = await unlockMvpAction("s1");
    expect(result).toEqual({ ok: true });
    const saved = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    expect(saved.entries).toHaveLength(5);
    expect(saved.locked).toBe(false);
  });

  it("rebuildMvpAction refuses a NON-MEMBER (foreign session lookalike → 404) and writes nothing", async () => {
    pageState.currentUser = PAGE_OUTSIDER;
    await expect(rebuildMvpAction("s1")).rejects.toThrow("NEXT_NOT_FOUND");
    const saved = (
      await db.select().from(mvpLists).where(eq(mvpLists.sessionId, "s1"))
    )[0]!;
    expect(saved.entries).toHaveLength(5);
    expect(saved.locked).toBe(true);
    // Raw-SQL sanity: the row really still holds the locked entries.
    const raw = await db.execute(
      sql`select locked, jsonb_array_length(entries) as n from mvp_lists where session_id = 's1'`,
    );
    expect(raw[0]).toMatchObject({ locked: true, n: 5 });
  });

  it("rebuildMvpAction refuses a MISSING session for a member (404, indistinguishable)", async () => {
    await expect(rebuildMvpAction("no-such-session")).rejects.toThrow(
      "NEXT_NOT_FOUND",
    );
  });
});

describe("MVP unlock/rebuild buttons — labels and confirm copy", () => {
  it("initial SSR labels are the two distinct actions", () => {
    const unlock = renderToStaticMarkup(h(UnlockButton, { sessionId: "s1" }));
    expect(unlock).toContain("Unlock to edit");
    const rebuild = renderToStaticMarkup(
      h(RebuildMvpButton, { sessionId: "s1" }),
    );
    expect(rebuild).toContain("Rebuild from current results");
  });

  it("confirm copy pins: unlock KEEPS edits (never rebuilds/discards); rebuild DISCARDS them explicitly", () => {
    // The confirm panels are client state unreachable in this repo's
    // node-SSR harness (no DOM test dependency), so the exact copy is
    // pinned at source: reinstating the false unlock wording — or
    // dropping the discard warning from rebuild — fails here.
    const unlockSrc = readFileSync(
      "components/mvp/UnlockButton.tsx",
      "utf8",
    );
    expect(unlockSrc).toContain("keeps the locked names and kills");
    expect(unlockSrc).toContain("manual edits");
    expect(unlockSrc).not.toContain("Unlocking rebuilds");
    expect(unlockSrc).not.toContain("edits are discarded");

    const rebuildSrc = readFileSync(
      "components/mvp/RebuildMvpButton.tsx",
      "utf8",
    );
    expect(rebuildSrc).toContain("discards");
    expect(rebuildSrc).toContain("manual edits");
    expect(rebuildSrc).toContain("Confirm rebuild");
  });
});
