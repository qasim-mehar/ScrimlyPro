import { describe, expect, it } from "vitest";

import type { RawSquad } from "@/lib/db/schema";
import { classifyNamePair, scoreExtraction } from "@/lib/eval/score";

function squad(
  placement: number,
  players: Array<{ name: string; kills: number }>,
): RawSquad {
  return { placement, squadTag: "", confidence: "high", players };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

/** 3 squads, 10 players — names carry the real-world messiness the law protects. */
function lobby(): RawSquad[] {
  return [
    squad(1, [
      { name: "TRB HANAN", kills: 4 },
      { name: "TRB ARYAN", kills: 3 },
      { name: "TF×MAₛOOR", kills: 3 },
      { name: "4NM | BROKEN", kills: 2 },
    ]),
    squad(2, [
      { name: "Bawa·Qadra", kills: 2 },
      { name: "🔥SNIPER🔥", kills: 1 },
      { name: "KALEEM", kills: 0 },
    ]),
    squad(3, [
      { name: "A_B|x", kills: 1 },
      { name: "RAYYAN", kills: 0 },
      { name: "ZOHAIB", kills: 0 },
    ]),
  ];
}

describe("classifyNamePair", () => {
  it("scores exact equality as exact (no trimming, no folding)", () => {
    expect(classifyNamePair("TF×MAₛOOR", "TF×MAₛOOR")).toBe("exact");
    expect(classifyNamePair("🔥SNIPER🔥", "🔥SNIPER🔥")).toBe("exact");
    expect(classifyNamePair("4NM | BROKEN", "4NM | BROKEN")).toBe("exact");
  });

  it("classifies whitespace-only differences (extra/missing/different whitespace)", () => {
    expect(classifyNamePair("TRB HANAN ", "TRB HANAN")).toBe("whitespace");
    expect(classifyNamePair("TRB  HANAN", "TRB HANAN")).toBe("whitespace");
    expect(classifyNamePair("BawaQadra", "Bawa Qadra")).toBe("whitespace");
    expect(classifyNamePair("KALEEM", "\tKALEEM\n")).toBe("whitespace");
  });

  it("treats a symbol-vs-space swap as a different name (· is protected content)", () => {
    // The law protects · explicitly; the fixtures even treat Bawa·Qadra and
    // Bawa Qadra as different real-world names across matches.
    expect(classifyNamePair("Bawa·Qadra", "Bawa Qadra")).toBe("different");
  });

  it("classifies case-only differences (after whitespace removal)", () => {
    expect(classifyNamePair("trb hanan", "TRB HANAN")).toBe("case");
    expect(classifyNamePair("Kaleem", "KALEEM")).toBe("case");
    // case + whitespace together land in the case bucket
    expect(classifyNamePair("trb  hanan", "TRB HANAN")).toBe("case");
  });

  it("classifies single-symbol substitution only when BOTH characters are non-alphanumeric", () => {
    expect(classifyNamePair("A_B", "A-B")).toBe("symbol");
    expect(classifyNamePair("Bawa•Qadra", "Bawa·Qadra")).toBe("symbol");
    expect(classifyNamePair("A😀B", "A😂B")).toBe("symbol");
  });

  it("compares per code point, not per UTF-16 unit (surrogate pairs)", () => {
    // 😀 = U+1F600 spans two UTF-16 units while • = U+2022 is one: a UTF-16
    // implementation would see a unit-length mismatch and report "different".
    // The character-for-character law compares code points, so this is a
    // single non-alphanumeric swap → "symbol".
    expect(classifyNamePair("A😀B", "A•B")).toBe("symbol");
  });

  it("treats symbol→letter swaps and letter changes as different names", () => {
    // × (symbol) → x (letter): name content changed, not a near miss
    expect(classifyNamePair("TFxMAₛOOR", "TF×MAₛOOR")).toBe("different");
    // the canonical near-twin from the fixtures: two+ real letter changes
    expect(classifyNamePair("TFxMA_SODOR", "TF×MAₛOOR")).toBe("different");
    expect(classifyNamePair("TF×MASOOR", "TF×MAₛOOR")).toBe("different");
    expect(classifyNamePair("TRB HAMAN", "TRB HANAN")).toBe("different");
    expect(classifyNamePair("A_B_", "A-B")).toBe("different");
  });
});

describe("scoreExtraction", () => {
  it("scores a perfect extraction 100% across the board", () => {
    const expected = lobby();
    const score = scoreExtraction(structuredClone(expected), expected);
    expect(score.squadsExpected).toBe(3);
    expect(score.squadsExtracted).toBe(3);
    expect(score.names).toEqual({
      total: 10,
      exact: 10,
      nearMiss: 0,
      wrong: 0,
      breakdown: { whitespace: 0, case: 0, symbol: 0 },
    });
    expect(score.kills).toEqual({ total: 10, exact: 10 });
    expect(score.placementsExact).toBe(true);
    expect(score.perSquad).toHaveLength(3);
    expect(score.perSquad.every((row) => row.kind === "matched")).toBe(true);
  });

  it("matches squads by placement, not array order", () => {
    const expected = lobby();
    const actual = [expected[2], expected[0], expected[1]];
    const score = scoreExtraction(actual, expected);
    expect(score.names.exact).toBe(10);
    expect(score.kills.exact).toBe(10);
    expect(score.placementsExact).toBe(true);
  });

  it("drops exact for a one-character name difference without touching nearMiss", () => {
    const expected = lobby();
    const actual = structuredClone(expected);
    actual[0].players[2].name = "TFxMA_SODOR"; // TF×MAₛOOR
    const score = scoreExtraction(actual, expected);
    expect(score.names.exact).toBe(9);
    expect(score.names.nearMiss).toBe(0);
    expect(score.names.wrong).toBe(1);
    expect(score.perSquad[0].namesWrong).toBe(1);
  });

  it("routes case-only and whitespace-only differences into the near-miss diagnostic buckets", () => {
    const expected = lobby();
    const actual = structuredClone(expected);
    actual[0].players[0].name = "trb hanan"; // case-only
    actual[1].players[2].name = "KALEEM "; // whitespace-only
    const score = scoreExtraction(actual, expected);
    expect(score.names.exact).toBe(8);
    expect(score.names.nearMiss).toBe(2);
    expect(score.names.breakdown).toEqual({ whitespace: 1, case: 1, symbol: 0 });
    // near-miss names are still NOT exact — the score never merges them
    expect(score.names.exact + score.names.nearMiss + score.names.wrong).toBe(10);
  });

  it("routes a single symbol swap into the symbol bucket", () => {
    const expected = lobby();
    const actual = structuredClone(expected);
    actual[2].players[0].name = "A-B|x"; // A_B|x
    const score = scoreExtraction(actual, expected);
    expect(score.names.exact).toBe(9);
    expect(score.names.nearMiss).toBe(1);
    expect(score.names.breakdown.symbol).toBe(1);
  });

  it("counts kills exactly per paired player and misses off-by-one kills", () => {
    const expected = lobby();
    const actual = structuredClone(expected);
    actual[0].players[0].kills = 5; // off by one
    actual[0].players[1].kills = 2; // off by one
    const score = scoreExtraction(actual, expected);
    expect(score.kills.total).toBe(10);
    expect(score.kills.exact).toBe(8);
  });

  it("handles a missing squad without throwing and shows the gap in perSquad", () => {
    const expected = lobby();
    const actual = [expected[0], expected[2]]; // placement 2 gone (2 of 3 extracted)
    const score = scoreExtraction(actual, expected);
    expect(score.squadsExpected).toBe(3);
    expect(score.squadsExtracted).toBe(2);
    expect(score.placementsExact).toBe(false);
    const gap = score.perSquad.find((row) => row.kind === "missing");
    expect(gap?.placement).toBe(2);
    expect(gap?.missingPlayers).toBe(3);
    expect(score.names.total).toBe(10);
    expect(score.names.exact).toBe(7);
    expect(score.kills.exact).toBe(7);
  });

  it("handles an extra squad without crashing", () => {
    const expected = lobby();
    const actual = [...structuredClone(expected), squad(4, [{ name: "GHOST", kills: 1 }])];
    const score = scoreExtraction(actual, expected);
    expect(score.squadsExtracted).toBe(4);
    expect(score.placementsExact).toBe(false);
    const extra = score.perSquad.find((row) => row.kind === "extra");
    expect(extra?.placement).toBe(4);
    expect(extra?.extraPlayers).toBe(1);
    // extra players must not inflate the expected-side totals
    expect(score.names.total).toBe(10);
    expect(score.names.exact).toBe(10);
  });

  it("treats duplicate placements as extras and never scores them as exact", () => {
    const expected = lobby();
    const duplicate = structuredClone(expected[0]);
    const actual = [...expected, duplicate];
    const score = scoreExtraction(actual, expected);
    expect(score.squadsExtracted).toBe(4);
    expect(score.placementsExact).toBe(false);
    expect(score.perSquad.filter((row) => row.kind === "extra")).toHaveLength(1);
  });

  it("pairs players by index and surfaces missing/extra players", () => {
    const expected = lobby();
    const actual = structuredClone(expected);
    actual[1].players = actual[1].players.slice(0, 2); // dropped one player
    actual[2].players.push({ name: "INVENTED", kills: 0 }); // invented one
    const score = scoreExtraction(actual, expected);
    expect(score.perSquad[1].missingPlayers).toBe(1);
    expect(score.perSquad[2].extraPlayers).toBe(1);
    expect(score.names.exact).toBe(9); // 4 + 2 paired + 3 paired
    expect(score.names.total).toBe(10);
  });

  it("never mutates deep-frozen inputs", () => {
    const expectedInput = structuredClone(lobby());
    const actualInput = structuredClone(lobby());
    actualInput[0].players[0].name = "trb hanan"; // mutate BEFORE freezing
    const expected = deepFreeze(expectedInput);
    const actual = deepFreeze(actualInput);
    const before = JSON.stringify({ expected, actual });

    const score = scoreExtraction(actual, expected);
    expect(score.names.nearMiss).toBe(1);

    expect(JSON.stringify({ expected, actual })).toBe(before);
  });

  it("never throws on malformed inputs", () => {
    const malformed = { squads: [{}, { placement: 2, players: "not-an-array" }] } as unknown as {
      squads: RawSquad[];
    };
    const score = scoreExtraction(malformed.squads, []);
    expect(score.squadsExpected).toBe(0);
    expect(score.squadsExtracted).toBe(2);
    expect(score.names.total).toBe(0);
    expect(score.placementsExact).toBe(false);
  });

  it("scores two empty rosters as a trivially perfect match", () => {
    const score = scoreExtraction([], []);
    expect(score.placementsExact).toBe(true);
    expect(score.names.total).toBe(0);
    expect(score.kills.total).toBe(0);
  });
});
