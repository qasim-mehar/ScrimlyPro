import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import type { RawSquad } from "@/lib/db/schema";
import { SAMPLE_MATCHES } from "@/lib/fixtures/sampleMatches";
import { ingestMatchOcr } from "@/lib/ocr/ingest";

import { testDb } from "./helpers/pg";
import { ensureOrg } from "./helpers/orgs";

const { matches, sessions } = schema;

type PgDb = Awaited<ReturnType<typeof testDb>>["db"];

const RULES = {
  kill_points: 1,
  placement_points: { "1": 10, "2": 6 },
  default_placement_points: 0,
};

function player(name: string, kills: number) {
  return { name, kills };
}

function makeSquad(placement: number, kills: number[]): RawSquad {
  return {
    placement,
    squadTag: "",
    confidence: "high",
    players: kills.map((k, i) => player(`P${placement}-${i}`, k)),
  };
}

/** 16 valid squads: placements 1..16, lobby kills 38 (≤ 99). */
function makeValidSquads(): RawSquad[] {
  return [
    makeSquad(1, [3, 3, 3, 2]),
    makeSquad(2, [3, 3, 2]),
    makeSquad(3, [2, 2, 1]),
    makeSquad(4, [2, 2]),
    makeSquad(5, [2, 1]),
    makeSquad(6, [2]),
    makeSquad(7, [1, 1]),
    makeSquad(8, [1]),
    makeSquad(9, [1]),
    makeSquad(10, [1]),
    makeSquad(11, [0]),
    makeSquad(12, [0]),
    makeSquad(13, [0]),
    makeSquad(14, [0]),
    makeSquad(15, [0]),
    makeSquad(16, [0]),
  ];
}

const IMAGES = [{ mimeType: "image/jpeg" as const, dataBase64: "ZmFrZQ==" }];

function stubSampleMode() {
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("SAMPLE_OCR", "1");
}

function stubNoKeyMode() {
  vi.stubEnv("GEMINI_API_KEY", "");
  vi.stubEnv("SAMPLE_OCR", "0");
}

function stubRealMode() {
  vi.stubEnv("GEMINI_API_KEY", "test-key-not-real");
  vi.stubEnv("SAMPLE_OCR", "0");
}

describe("ingestMatchOcr", () => {
  let cleanup: () => Promise<void>;
  let db: PgDb;

  beforeEach(async () => {
    ({ db, cleanup } = await testDb());
    await db.insert(sessions).values({
      id: "s1",
      userId: "99999999-9999-9999-9999-999999999993",
      orgId: await ensureOrg(db, "99999999-9999-9999-9999-999999999993"),
      name: "Sample Session",
      plannedMatches: 6,
      teamCount: 16,
      scoringRules: RULES,
      createdAt: "2025-01-01T00:00:00.000Z",
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanup();
  });

  describe("sample mode (no key, SAMPLE_OCR=1)", () => {
    it("matchNo 1 → 16 squads + draft row with rawSquadData", async () => {
      stubSampleMode();

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.squads).toHaveLength(16);
      expect(result.squads).toEqual(SAMPLE_MATCHES[0]);
      expect(result.squads).not.toBe(SAMPLE_MATCHES[0]);
      expect(result.model).toBe("sample");
      expect(result.retried).toBe(false);
      expect(result.warnings).toEqual([]);

      const rows = await db.select().from(matches);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(result.matchId);
      expect(rows[0]?.status).toBe("draft");
      expect(rows[0]?.rawSquadData).toEqual(SAMPLE_MATCHES[0]);
    });

    it("sample mode + consensus → CONSENSUS_UNAVAILABLE recorded, never a silent empty outcome", async () => {
      stubSampleMode();

      const result = await ingestMatchOcr(db, {
        sessionId: "s1",
        matchNo: 1,
        images: IMAGES,
        consensus: true,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.readWarnings).toEqual([{ code: "CONSENSUS_UNAVAILABLE" }]);

      const rows = await db.select().from(matches);
      expect(rows[0]?.readWarnings).toEqual([{ code: "CONSENSUS_UNAVAILABLE" }]);
    });

    it("matchNo 4 → SAMPLE_UNAVAILABLE (fixtures cover 1–3)", async () => {
      stubSampleMode();

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 4, images: IMAGES },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("SAMPLE_UNAVAILABLE");
      expect(await db.select().from(matches)).toHaveLength(0);
    });

    it("existing draft → rawSquadData replaced, same row", async () => {
      stubSampleMode();
      const first = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
      );
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      // Corrupt the stored snapshot and leave a did-not-play mark, then
      // re-ingest: the draft is replaced and the stale absent list cleared.
      await db
        .update(matches)
        .set({
          rawSquadData: [makeSquad(1, [0])],
          absentTeamIds: ["stale-team-id"],
        })
        .where(eq(matches.id, first.matchId));

      const second = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
      );

      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.matchId).toBe(first.matchId);
      expect(await db.select().from(matches)).toHaveLength(1);
      const row = (
        await db.select().from(matches).where(eq(matches.id, first.matchId))
      )[0];
      expect(row?.rawSquadData).toEqual(SAMPLE_MATCHES[0]);
      expect(row?.absentTeamIds).toEqual([]);
    });

    it("existing draft → stale guest placements cleared on re-read (like absent marks)", async () => {
      stubSampleMode();
      const first = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
      );
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      await db
        .update(matches)
        .set({ guestPlacements: [2, 5], absentTeamIds: ["stale"] })
        .where(eq(matches.id, first.matchId));

      const second = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
      );
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      const row = (
        await db.select().from(matches).where(eq(matches.id, second.matchId))
      )[0]!;
      expect(row.guestPlacements).toEqual([]);
      expect(row.absentTeamIds).toEqual([]);
    });
  });

  describe("guards (no model call)", () => {
    it("no key + SAMPLE_OCR=0 → GEMINI_NO_KEY", async () => {
      stubNoKeyMode();

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("GEMINI_NO_KEY");
      expect(result.error.message).toMatch(/SAMPLE_OCR=1/);
    });

    it("missing session → SESSION_NOT_FOUND", async () => {
      stubSampleMode();

      const result = await ingestMatchOcr(
        db,
        { sessionId: "ghost", matchNo: 1, images: IMAGES },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("SESSION_NOT_FOUND");
    });

    it("completed session → SESSION_COMPLETED", async () => {
      stubSampleMode();
      await db.update(sessions).set({ status: "completed" }).where(eq(sessions.id, "s1"));

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("SESSION_COMPLETED");
      expect(result.error.message).toMatch(/Reopen the session first/);
    });

    it.each([0, 7])("matchNo %i (outside 1..6) → MATCH_NO_INVALID", async (matchNo) => {
      stubSampleMode();

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo, images: IMAGES },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("MATCH_NO_INVALID");
    });

    it("confirmed match → MATCH_CONFIRMED with matchId", async () => {
      stubSampleMode();
      await db.insert(matches).values({
        id: "m-locked",
        sessionId: "s1",
        matchNo: 1,
        status: "confirmed",
        rawSquadData: SAMPLE_MATCHES[0],
        createdAt: "2025-01-01T00:00:00.000Z",
        confirmedAt: "2025-01-01T00:05:00.000Z",
      });

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("MATCH_CONFIRMED");
      expect(result.error.message).toMatch(/Unlock the match first/);
      expect(result.error.matchId).toBe("m-locked");
    });
  });

  describe("real mode (stub key + fake callModel)", () => {
    it("valid 16-squad JSON → ok + draft row persisted", async () => {
      stubRealMode();
      const squads = makeValidSquads();
      const callModel = vi.fn(async () => JSON.stringify(squads));

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 2, images: IMAGES },
        { callModel },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.squads).toEqual(squads);
      expect(callModel).toHaveBeenCalledTimes(1);
      const row = (
        await db.select().from(matches).where(eq(matches.id, result.matchId))
      )[0];
      expect(row?.status).toBe("draft");
      expect(row?.matchNo).toBe(2);
      expect(row?.rawSquadData).toEqual(squads);
    });

    it("fake failing structurally twice → VALIDATION_FAILED with failure attached, no draft", async () => {
      stubRealMode();
      const invalid = makeValidSquads();
      invalid[1]!.placement = 1; // duplicate placement — structural, not a count issue
      const invalidText = JSON.stringify(invalid);
      const callModel = vi.fn(async () => invalidText);

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
        { callModel },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("VALIDATION_FAILED");
      expect(result.error.failure).toEqual({
        code: "BAD_PLACEMENTS",
        detail: "duplicate placement 1",
      });
      expect(callModel).toHaveBeenCalledTimes(2);
      expect(await db.select().from(matches)).toHaveLength(0);
    });

    it("19 clean squads vs a 16-team session → draft persisted with all 19 + TEAM_COUNT_MISMATCH warning, one call", async () => {
      stubRealMode();
      const squads: RawSquad[] = Array.from({ length: 19 }, (_, i) =>
        makeSquad(i + 1, [0]),
      );
      const callModel = vi.fn(async () => JSON.stringify(squads));

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
        { callModel },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.squads).toHaveLength(19);
      expect(result.retried).toBe(false);
      expect(callModel).toHaveBeenCalledTimes(1);
      expect(result.warnings).toEqual([
        { code: "TEAM_COUNT_MISMATCH", extracted: 19, expected: 16 },
      ]);
      const row = (
        await db.select().from(matches).where(eq(matches.id, result.matchId))
      )[0];
      expect(row?.status).toBe("draft");
      expect(row?.rawSquadData).toEqual(squads);
    });

    it(">99-kill payload → warnings passthrough, retried false, EXACTLY one call (C2.4b no-retry guard)", async () => {
      stubRealMode();
      // Base total 38; squad 1 contributes 11 → 4 × 20 = 80 gives 107 total.
      const squads = makeValidSquads();
      squads[0]!.players = [
        player("a", 20),
        player("b", 20),
        player("c", 20),
        player("d", 20),
      ];
      const callModel = vi.fn(async () => JSON.stringify(squads));

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
        { callModel },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.retried).toBe(false);
      expect(callModel).toHaveBeenCalledTimes(1);
      expect(result.warnings).toEqual([
        { code: "LOBBY_KILLS_HIGH", total: 107 },
      ]);
    });
  });

  describe("per-screenshot attribution persistence (WS2)", () => {
    it("cleaned indices round-trip into rawSquadData; out-of-range dropped", async () => {
      stubRealMode();
      const squads = makeValidSquads();
      squads[0]!.sourceScreenshots = [3, 1, 3, 99, 0];
      squads[1]!.sourceScreenshots = [2];
      const images = [
        { mimeType: "image/jpeg" as const, dataBase64: "YQ==" },
        { mimeType: "image/jpeg" as const, dataBase64: "Yg==" },
        { mimeType: "image/jpeg" as const, dataBase64: "Yw==" },
      ];
      const callModel = vi.fn(async () => JSON.stringify(squads));

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images },
        { callModel },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.squads[0]?.sourceScreenshots).toEqual([1, 3]);
      expect(result.squads[1]?.sourceScreenshots).toEqual([2]);
      const row = (
        await db.select().from(matches).where(eq(matches.id, result.matchId))
      )[0]!;
      const stored = row.rawSquadData!;
      expect(stored[0]?.sourceScreenshots).toEqual([1, 3]);
      expect(stored[1]?.sourceScreenshots).toEqual([2]);
      expect(stored[2]).not.toHaveProperty("sourceScreenshots");
      // No image bytes anywhere in the draft — indices only.
      expect(JSON.stringify(stored)).not.toContain("YQ==");
    });
  });

  describe("consensus double-read (WS3, opt-in)", () => {
    function stubChain() {
      stubRealMode();
      vi.stubEnv("GEMINI_MODEL", "model-a");
      vi.stubEnv("GEMINI_MODEL_FALLBACKS", "model-b,model-c");
    }

    it("toggle off (default): exactly one read, one model call, readWarnings [] persisted", async () => {
      stubChain();
      const callModel = vi.fn(async () => JSON.stringify(makeValidSquads()));

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
        { callModel },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(callModel).toHaveBeenCalledTimes(1);
      expect(result.readWarnings).toEqual([]);
      const row = (
        await db.select().from(matches).where(eq(matches.id, result.matchId))
      )[0]!;
      expect(row.readWarnings).toEqual([]);
    });

    it("agreeing reads → first read persisted + CONSENSUS_AGREED, second read prefers a different model", async () => {
      stubChain();
      const seenModels: string[] = [];
      const callModel = vi.fn(async (model: string) => {
        seenModels.push(model);
        return JSON.stringify(makeValidSquads());
      });

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES, consensus: true },
        { callModel },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(callModel).toHaveBeenCalledTimes(2);
      expect(seenModels).toEqual(["model-a", "model-b"]);
      expect(result.squads).toEqual(makeValidSquads());
      expect(result.readWarnings).toEqual([{ code: "CONSENSUS_AGREED" }]);
      const row = (
        await db.select().from(matches).where(eq(matches.id, result.matchId))
      )[0]!;
      expect(row.readWarnings).toEqual([{ code: "CONSENSUS_AGREED" }]);
      expect(row.rawSquadData).toEqual(makeValidSquads());
    });

    it("disagreeing reads → FIRST read persisted (never merged) + CONSENSUS_DISAGREEMENT with a diff summary", async () => {
      stubChain();
      const firstText = JSON.stringify(makeValidSquads());
      const secondSquads = makeValidSquads();
      // Placement 4 loses a player and squad 7's kills change in read 2.
      secondSquads[3]!.players = secondSquads[3]!.players.slice(0, 1);
      secondSquads[6]!.players[0] = {
        name: secondSquads[6]!.players[0]!.name,
        kills: 10,
      };
      const secondText = JSON.stringify(secondSquads);
      const callModel = vi
        .fn(async () => firstText)
        .mockImplementationOnce(async () => firstText)
        .mockImplementationOnce(async () => secondText);

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES, consensus: true },
        { callModel },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.squads).toEqual(makeValidSquads());
      expect(result.readWarnings).toHaveLength(1);
      const warning = result.readWarnings[0]!;
      expect(warning.code).toBe("CONSENSUS_DISAGREEMENT");
      if (warning.code !== "CONSENSUS_DISAGREEMENT") return;
      expect(warning.summary).toContain("placement 4: 2 vs 1 players");
      expect(warning.summary).toContain("placement 7 kills");
      const row = (
        await db.select().from(matches).where(eq(matches.id, result.matchId))
      )[0]!;
      expect(row.rawSquadData).toEqual(makeValidSquads());
      expect(row.readWarnings).toEqual(result.readWarnings);
    });

    it("second read fails (provider error on every model) → first read kept + CONSENSUS_UNAVAILABLE, scan does not fail", async () => {
      stubChain();
      let calls = 0;
      const callModel = vi.fn(async () => {
        calls += 1;
        if (calls === 1) return JSON.stringify(makeValidSquads());
        throw new Error("429 RESOURCE_EXHAUSTED");
      });

      const result = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES, consensus: true },
        { callModel },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // 1 (first read) + full rotated chain for the second read.
      expect(calls).toBeGreaterThanOrEqual(3);
      expect(result.squads).toEqual(makeValidSquads());
      expect(result.readWarnings).toEqual([
        { code: "CONSENSUS_UNAVAILABLE" },
      ]);
      const row = (
        await db.select().from(matches).where(eq(matches.id, result.matchId))
      )[0]!;
      expect(row.readWarnings).toEqual([{ code: "CONSENSUS_UNAVAILABLE" }]);
    });

    it("a fresh single read REPLACES a stale consensus warning on the same draft", async () => {
      stubChain();
      const callModel = vi.fn(async () => JSON.stringify(makeValidSquads()));

      const doubled = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES, consensus: true },
        { callModel },
      );
      expect(doubled.ok).toBe(true);
      if (!doubled.ok) return;
      const before = (
        await db.select().from(matches).where(eq(matches.id, doubled.matchId))
      )[0]!;
      expect(before.readWarnings).toEqual([{ code: "CONSENSUS_AGREED" }]);

      const single = await ingestMatchOcr(
        db,
        { sessionId: "s1", matchNo: 1, images: IMAGES },
        { callModel },
      );
      expect(single.ok).toBe(true);
      if (!single.ok) return;
      expect(single.matchId).toBe(doubled.matchId);
      const after = (
        await db.select().from(matches).where(eq(matches.id, doubled.matchId))
      )[0]!;
      expect(after.readWarnings).toEqual([]);
    });
  });
});
