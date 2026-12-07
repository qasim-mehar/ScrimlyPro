import { afterEach, describe, expect, it, vi } from "vitest";

import type { RawSquad } from "@/lib/db/schema";
import { OCR_PROMPT_TEMPLATE, OCR_PROMPT_VERSION } from "@/lib/gemini/client";
import { parseMatchSquads } from "@/lib/gemini/parse";
import { diagnoseTeamCount } from "@/lib/matches/team-count-diagnosis";
import type { Suggestion } from "@/lib/matching/suggest";

const IMAGES = [{ mimeType: "image/jpeg" as const, dataBase64: "ZmFrZQ==" }];

afterEach(() => {
  vi.unstubAllEnvs();
});

function stubModelEnv() {
  vi.stubEnv("GEMINI_MODEL", "model-a");
  vi.stubEnv("GEMINI_MODEL_FALLBACKS", "model-b,model-c");
  vi.stubEnv("GEMINI_API_KEY", "not-a-real-key");
}

/** N clean squads (placements 1..N, unique players) unless overridden. */
function cleanSquads(
  count: number,
  mutate?: (squads: RawSquad[]) => void,
): RawSquad[] {
  const squads: RawSquad[] = Array.from({ length: count }, (_, i) => ({
    placement: i + 1,
    squadTag: `TAG${i + 1}`,
    confidence: "high" as const,
    players: [{ name: `Player${i + 1}`, kills: 0 }],
  }));
  mutate?.(squads);
  return squads;
}

function teams(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `t${i + 1}`,
    name: `Team ${i + 1}`,
  }));
}

/**
 * Suggestions aligned to `squads` by index: the first `matched` squads get a
 * strong (or `tier`) suggestion to t1.. in order; the rest get none.
 */
function suggestionsFor(
  squads: readonly RawSquad[],
  matched: number,
  tier: Suggestion["tier"] = "strong",
): Suggestion[] {
  return squads.map((_, i) =>
    i < matched
      ? { teamId: `t${i + 1}`, score: tier === "strong" ? 0.9 : 0.4, tier }
      : { teamId: null, score: 0, tier: "none" as const },
  );
}

describe("prompt: the expected count is a hint, never a target", () => {
  const prompt = OCR_PROMPT_TEMPLATE.replace("{TEAM_COUNT}", "16");

  it("tells the reader to report exactly what is printed, even if more/fewer than expected", () => {
    expect(prompt).toContain("report exactly what is printed");
    expect(prompt).toContain("more or fewer");
    expect(prompt.toLowerCase()).toContain("never drop");
    expect(prompt.toLowerCase()).toContain("never drop, merge, or invent");
  });

  it("still carries the verbatim-name and kills rules untouched", () => {
    expect(prompt).toContain("CHARACTER-FOR-CHARACTER");
    expect(prompt).toContain("Kills = the number beside each name");
  });

  it("the expected count appears only as a hint, and a prompt version is exported for the cache key", () => {
    expect(prompt).toContain("expecting 16 squads");
    expect(prompt).not.toContain("The lobby has 16 squads");
    // v3: per-screenshot attribution added (Phase 2 remainder) — the bump
    // keeps a pre-attribution cached read from being served as a v3 read.
    expect(OCR_PROMPT_VERSION).toBe(3);
  });
});

describe("parseMatchSquads: count mismatch never retries, structural failure retries once", () => {
  it("19-first-try vs expected 16 → exactly 1 call, retried false, mismatch warning", async () => {
    stubModelEnv();
    const callModel = vi.fn(async () => JSON.stringify(cleanSquads(19)));

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(false);
    expect(result.squads).toHaveLength(19);
    expect(callModel).toHaveBeenCalledTimes(1);
    expect(result.warnings).toEqual([
      { code: "TEAM_COUNT_MISMATCH", extracted: 19, expected: 16 },
    ]);
  });

  it("14-first-try vs expected 16 → exactly 1 call, retried false, mismatch warning", async () => {
    stubModelEnv();
    const callModel = vi.fn(async () => JSON.stringify(cleanSquads(14)));

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(false);
    expect(callModel).toHaveBeenCalledTimes(1);
    expect(result.warnings).toEqual([
      { code: "TEAM_COUNT_MISMATCH", extracted: 14, expected: 16 },
    ]);
  });

  it("structural failure first try → exactly one corrective retry, then success", async () => {
    stubModelEnv();
    const broken = cleanSquads(19, (squads) => {
      squads[1]!.placement = 1;
    });
    const callModel = vi
      .fn(async () => JSON.stringify(cleanSquads(19)))
      .mockImplementationOnce(async () => JSON.stringify(broken));

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(true);
    expect(callModel).toHaveBeenCalledTimes(2);
    const calls = callModel.mock.calls as unknown as Array<
      [string, Array<Record<string, unknown>>]
    >;
    const [, parts] = calls[1]!;
    expect(String(parts[parts.length - 1]!.text)).toContain("BAD_PLACEMENTS");
  });

  it("structural failure twice → VALIDATION_FAILED with the structural reason, never a count reason", async () => {
    stubModelEnv();
    const broken = cleanSquads(19, (squads) => {
      squads[1]!.placement = 1;
    });
    const callModel = vi.fn(async () => JSON.stringify(broken));

    const error = await parseMatchSquads(IMAGES, 16, { callModel }).catch(
      (err: unknown) => err,
    );

    expect(error).toMatchObject({ code: "VALIDATION_FAILED" });
    const failure = (error as { failure?: { code?: string } }).failure;
    expect(failure?.code).toBe("BAD_PLACEMENTS");
    expect(callModel).toHaveBeenCalledTimes(2);
  });
});

describe("diagnoseTeamCount", () => {
  it("(a) 19 clean, all 16 known matched, 3 unknown → fix-session", () => {
    const squads = cleanSquads(19);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis).toMatchObject({
      expected: 16,
      extracted: 19,
      direction: "more",
      placementsContinuous: true,
      duplicatePlayers: [],
      unknownPlacements: [17, 18, 19],
      missingTeamIds: [],
      knownMatchCount: 16,
      recommendation: "fix-session",
    });
  });

  it("(b) 19 clean but fewer than half the known teams matched → replace-pictures", () => {
    const squads = cleanSquads(19);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 7),
    });

    expect(diagnosis.knownMatchCount).toBe(7);
    expect(diagnosis.recommendation).toBe("replace-pictures");
    expect(diagnosis.missingTeamIds).toHaveLength(9);
  });

  it("(f) boundary: exactly half of the expected teams matched is enough for fix-session", () => {
    const squads = cleanSquads(19);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 8),
    });

    expect(diagnosis.knownMatchCount).toBe(8);
    expect(diagnosis.recommendation).toBe("fix-session");
  });

  it("(f) weak suggestions count as known-matched evidence (tag-only first reads have no strong tier)", () => {
    const squads = cleanSquads(19);
    const weakHalf = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 8, "weak"),
    });
    expect(weakHalf.knownMatchCount).toBe(8);
    expect(weakHalf.recommendation).toBe("fix-session");

    const weakBelowHalf = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 7, "weak"),
    });
    expect(weakBelowHalf.recommendation).toBe("replace-pictures");
  });

  it("(c) placement gap → fix-read regardless of counts", () => {
    const squads = cleanSquads(4, (s) => {
      s[3]!.placement = 5;
    });
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(4),
      suggestions: suggestionsFor(squads, 4),
    });

    expect(diagnosis.placementsContinuous).toBe(false);
    expect(diagnosis.direction).toBe("equal");
    expect(diagnosis.recommendation).toBe("fix-read");
  });

  it("(c) duplicate placement → fix-read regardless of counts", () => {
    const squads = cleanSquads(19, (s) => {
      s[1]!.placement = 1;
    });
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis.placementsContinuous).toBe(false);
    expect(diagnosis.recommendation).toBe("fix-read");
  });

  it("(c) the same normalized player in two squads → fix-read with the duplicate named", () => {
    const squads = cleanSquads(16, (s) => {
      s[4]!.players = [{ name: "player1", kills: 0 }];
    });
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis).toMatchObject({
      direction: "equal",
      duplicatePlayers: ["player1"],
      recommendation: "fix-read",
    });
  });

  it("(c) duplicate players also trump a more-count fix-session", () => {
    const squads = cleanSquads(19, (s) => {
      s[18]!.players = [{ name: " Player1 ", kills: 0 }];
    });
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis.duplicatePlayers).toEqual(["player1"]);
    expect(diagnosis.recommendation).toBe("fix-read");
  });

  it("(d) 13 clean squads vs 16 teams → add-rows-or-screenshots, missing teams listed", () => {
    const squads = cleanSquads(13);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 13),
    });

    expect(diagnosis).toMatchObject({
      expected: 16,
      extracted: 13,
      direction: "fewer",
      placementsContinuous: true,
      knownMatchCount: 13,
      missingTeamIds: ["t14", "t15", "t16"],
      recommendation: "add-rows-or-screenshots",
    });
  });

  it("(e) equal counts, clean read → none", () => {
    const squads = cleanSquads(16);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis).toMatchObject({
      direction: "equal",
      unknownPlacements: [],
      missingTeamIds: [],
      recommendation: "none",
    });
  });

  it("equal counts with unmatched squads still recommends none (mapping is the human's job)", () => {
    const squads = cleanSquads(16);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 3),
    });

    expect(diagnosis.recommendation).toBe("none");
    expect(diagnosis.unknownPlacements).toHaveLength(13);
  });

  it("more than the 25-team app ceiling can never be a fix-session → replace-pictures", () => {
    const squads = cleanSquads(26);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis.extracted).toBe(26);
    expect(diagnosis.recommendation).toBe("replace-pictures");
  });

  it("empty read vs a 16-team session → add-rows-or-screenshots with every team missing", () => {
    const diagnosis = diagnoseTeamCount({
      squads: [],
      teams: teams(16),
      suggestions: [],
    });

    expect(diagnosis).toMatchObject({
      extracted: 0,
      direction: "fewer",
      recommendation: "add-rows-or-screenshots",
    });
    expect(diagnosis.missingTeamIds).toHaveLength(16);
  });

  it("is pure: inputs are not mutated and unknown placements come out ascending", () => {
    const squads = cleanSquads(19);
    const reversed = [...squads].reverse();
    const suggestions = reversed.map(() => ({
      teamId: null,
      score: 0,
      tier: "none" as const,
    }));
    const before = JSON.stringify({ reversed, suggestions });

    const diagnosis = diagnoseTeamCount({
      squads: reversed,
      teams: teams(16),
      suggestions,
    });

    expect(JSON.stringify({ reversed, suggestions })).toBe(before);
    expect(diagnosis.unknownPlacements).toEqual(
      Array.from({ length: 19 }, (_, i) => i + 1),
    );
  });

  it("knownMatchCount counts DISTINCT registered teams, not squads", () => {
    const words = [
      "Viper", "Cobra", "Falcon", "Havoc", "Zephyr", "Quasar", "Onyx",
      "Javelin", "Raptor", "Tempest", "Vortex", "Bandit", "Cyclone",
      "Drifter", "Ember", "Frost", "Gale", "Horizon", "Inferno",
    ];
    const squads = cleanSquads(19).map((s, i) => ({
      ...s,
      players: [{ name: words[i]!, kills: 0 }],
    }));
    const suggestions: Suggestion[] = squads.map((_, i) =>
      i < 8
        ? { teamId: "t1", score: 0.4, tier: "weak" as const }
        : { teamId: null, score: 0, tier: "none" as const },
    );
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions,
    });

    expect(diagnosis.knownMatchCount).toBe(1);
    expect(diagnosis.recommendation).toBe("replace-pictures");
  });

  it("suggestions to unregistered ghost teams never count as known matches", () => {
    const squads = cleanSquads(19);
    const suggestions: Suggestion[] = squads.map((_, i) =>
      i < 16
        ? { teamId: `ghost-${i}`, score: 0.9, tier: "strong" as const }
        : { teamId: null, score: 0, tier: "none" as const },
    );
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions,
    });

    expect(diagnosis.knownMatchCount).toBe(0);
    expect(diagnosis.missingTeamIds).toHaveLength(16);
    expect(diagnosis.recommendation).toBe("replace-pictures");
  });

  it("fewer with NO read squads matched → replace-pictures, not a missing-tail story", () => {
    const squads = cleanSquads(13);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 0),
    });

    expect(diagnosis.knownMatchCount).toBe(0);
    expect(diagnosis.recommendation).toBe("replace-pictures");
  });

  it("fewer boundary: half of the EXTRACTED squads matched is enough for add-rows-or-screenshots", () => {
    const squads = cleanSquads(13);
    const atHalf = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 7),
    });
    expect(atHalf.recommendation).toBe("add-rows-or-screenshots");

    const belowHalf = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 6),
    });
    expect(belowHalf.recommendation).toBe("replace-pictures");
  });

  it("a duplicated squad with only PARTIAL name drift is still caught by its exact-shared players", () => {
    const squads = cleanSquads(19, (s) => {
      // Placement 19 re-reads placement 1's squad; one name drifted, the
      // other two normalize identically — enough evidence for fix-read.
      s[18]!.players = [
        { name: "Player1", kills: 0 },
        { name: "Dr1ftedName", kills: 0 },
        { name: "Player3", kills: 0 },
      ];
      s[0]!.players = [
        { name: "Player1", kills: 0 },
        { name: "OriginalSecond", kills: 0 },
        { name: "Player3", kills: 0 },
      ];
    });
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis.duplicatePlayers).toEqual(["player1", "player3"]);
    expect(diagnosis.recommendation).toBe("fix-read");
  });

  it("all-players-drift duplicate squad → fix-read with the duplicate pair surfaced", () => {
    const squads = cleanSquads(19, (s) => {
      // Placement 19 is placement 2's squad re-read with every name
      // drifted but tag/count/kills preserved — no shared normalized name.
      s[1]!.players = [
        { name: "OrigAlpha", kills: 5 },
        { name: "OrigBravo", kills: 3 },
        { name: "OrigCharlie", kills: 1 },
      ];
      s[18] = {
        placement: 19,
        squadTag: s[1]!.squadTag,
        confidence: "high",
        players: [
          { name: "0rigAlpha", kills: 5 },
          { name: "0rigBravo", kills: 3 },
          { name: "0rigCharlie", kills: 1 },
        ],
      };
    });
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis.duplicatePlayers).toEqual([]);
    expect(diagnosis.duplicateSquads).toHaveLength(1);
    expect(diagnosis.duplicateSquads[0]).toMatchObject({
      a: 2,
      b: 19,
      confidence: "high",
    });
    expect(diagnosis.recommendation).toBe("fix-read");
  });

  it("two different teams sharing a tag are NOT a duplicate squad (diagnosis unaffected)", () => {
    const squads = cleanSquads(16, (s) => {
      s[1]!.squadTag = s[0]!.squadTag;
      s[1]!.players = [
        { name: "CompletelyDifferent1", kills: 4 },
        { name: "CompletelyDifferent2", kills: 2 },
      ];
    });
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
    });

    expect(diagnosis.duplicateSquads).toEqual([]);
    expect(diagnosis.recommendation).toBe("none");
  });

  it("an explicit expected count overrides the registered-team derivation", () => {
    const squads = cleanSquads(19);
    const diagnosis = diagnoseTeamCount({
      squads,
      teams: teams(16),
      suggestions: suggestionsFor(squads, 16),
      expected: 20,
    });

    expect(diagnosis.expected).toBe(20);
    expect(diagnosis.direction).toBe("fewer");
    expect(diagnosis.recommendation).toBe("add-rows-or-screenshots");
  });
});
