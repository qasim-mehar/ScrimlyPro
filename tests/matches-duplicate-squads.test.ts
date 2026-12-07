import { describe, expect, it } from "vitest";

import { findDuplicateSquads } from "@/lib/matches/duplicate-squads";
import type { RawSquad } from "@/lib/db/schema";

function squad(
  placement: number,
  squadTag: string,
  players: Array<[string, number]>,
): RawSquad {
  return {
    placement,
    squadTag,
    confidence: "high",
    players: players.map(([name, kills]) => ({ name, kills })),
  };
}

describe("findDuplicateSquads", () => {
  it("same squad read twice with ONE drifted player (3/4 shared) → high confidence with shared-player evidence", () => {
    const squads = [
      squad(1, "TF", [
        ["AlphaOne", 3],
        ["BravoTwo", 2],
        ["CharlieThree", 1],
        ["DeltaFour", 0],
      ]),
      squad(7, "TF", [
        ["AlphaOne", 3],
        ["BravoTwo", 2],
        ["CharlieThree", 1],
        ["DeltaDrifted", 0],
      ]),
    ];

    const pairs = findDuplicateSquads(squads);

    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ a: 1, b: 7, confidence: "high" });
    expect(pairs[0]!.evidence.join(" ")).toContain("shared-players");
    expect(pairs[0]!.evidence.join(" ")).toContain("alphaone");
  });

  it("ALL four names drifted, same tag + player count + kills multiset → at least medium possible-duplicate (never silent)", () => {
    const squads = [
      squad(2, "ROX", [
        ["RoxAlpha", 5],
        ["RoxBravo", 3],
        ["RoxCharlie", 1],
        ["RoxDelta", 0],
      ]),
      // Same real squad re-read on an overlapping screenshot: every name
      // drifted, tag/count/kills identical. Kills are permuted per player.
      squad(9, "ROX", [
        ["R0xA1pha", 5],
        ["ROXBravoo", 3],
        ["RoxChar1ie", 1],
        ["RoxDe1ta", 0],
      ]),
    ];

    const pairs = findDuplicateSquads(squads);

    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ a: 2, b: 9, confidence: "high" });
    const evidence = pairs[0]!.evidence.join(" ");
    expect(evidence).toContain("similar-players");
    expect(evidence).toContain("same-squad-tag");
    expect(evidence).toContain("same-player-count");
    expect(evidence).toContain("same-kills-multiset");
  });

  it("two genuinely different teams sharing one tag, disjoint players → NOT flagged (tag alone never flags)", () => {
    const squads = [
      squad(1, "TF", [
        ["TfAlpha", 4],
        ["TfBravo", 2],
      ]),
      squad(2, "TF", [
        ["OtherOne", 0],
        ["OtherTwo", 0],
        ["OtherThree", 1],
        ["OtherFour", 0],
      ]),
    ];

    expect(findDuplicateSquads(squads)).toEqual([]);
  });

  it("identical kills multiset but different tags and disjoint names → not flagged (certainly not high)", () => {
    const squads = [
      squad(3, "AAA", [
        ["AlphaA", 2],
        ["AlphaB", 1],
      ]),
      squad(4, "BBB", [
        ["BravoA", 2],
        ["BravoB", 1],
      ]),
    ];

    expect(findDuplicateSquads(squads)).toEqual([]);
  });

  it("tag-only corroboration with different counts/kills stays below the flag threshold", () => {
    const squads = [
      squad(1, "TF", [["Solo", 9]]),
      squad(5, "TF", [
        ["X1", 0],
        ["X2", 0],
        ["X3", 0],
      ]),
    ];

    expect(findDuplicateSquads(squads)).toEqual([]);
  });

  it("two squads strongly suggested onto the SAME team surface that evidence on a flagged pair", () => {
    const squads = [
      squad(1, "ONE", [
        ["FirstAzz", 3],
        ["FirstBzz", 1],
      ]),
      squad(2, "TWO", [
        ["F1rstAzz", 3],
        ["F1rstBzz", 1],
      ]),
    ];
    const suggestions = [
      { teamId: "t1", score: 0.9, tier: "strong" as const },
      { teamId: "t1", score: 0.85, tier: "strong" as const },
    ];

    const pairs = findDuplicateSquads(squads, suggestions);

    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.evidence.join(" ")).toContain("same-suggested-team");
  });

  it("modal shared-tag teams: 4v4, same tag, colliding kills, UNRELATED names → NOT flagged", () => {
    const squads = [
      squad(1, "TF", [
        ["Viperzz", 3],
        ["Cobrazz", 1],
        ["Falconq", 0],
        ["Havoczz", 0],
      ]),
      squad(2, "TF", [
        ["Zephyrx", 3],
        ["Quasarx", 1],
        ["Onyxxxy", 0],
        ["Javelinx", 0],
      ]),
    ];

    expect(findDuplicateSquads(squads)).toEqual([]);
  });

  it("all names drifted by one edit, tag LOST (empty on both) → still flagged via similarity", () => {
    const squads = [
      squad(1, "", [
        ["AlphaOne", 5],
        ["BravoTwo", 3],
        ["CharlieThree", 1],
        ["DeltaFour", 0],
      ]),
      squad(4, "", [
        ["Alph4One", 5],
        ["Brav0Two", 3],
        ["Char1ieThree", 1],
        ["De1taFour", 0],
      ]),
    ];

    const pairs = findDuplicateSquads(squads);

    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.evidence.join(" ")).toContain("similar-players");
  });

  it("all names drifted and one kills digit drifted → still flagged", () => {
    const squads = [
      squad(1, "ROX", [
        ["AlphaOne", 5],
        ["BravoTwo", 3],
      ]),
      squad(3, "ROX", [
        ["Alph4One", 6],
        ["Brav0Two", 3],
      ]),
    ];

    expect(findDuplicateSquads(squads)).toHaveLength(1);
  });

  it("a single shared exact player in a modal 4v4 (disjoint kills/tags) → medium, not high", () => {
    const squads = [
      squad(1, "AAA", [
        ["SharedStar", 0],
        ["AlphaX1", 0],
        ["AlphaX2", 0],
        ["AlphaX3", 0],
      ]),
      squad(6, "BBB", [
        ["SharedStar", 9],
        ["BetaY1zz", 9],
        ["BetaY2zz", 9],
        ["BetaY3zz", 9],
      ]),
    ];

    const pairs = findDuplicateSquads(squads);

    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.confidence).toBe("medium");
  });

  it("two squads carrying the SAME placement are skipped (pair cannot be labelled)", () => {
    const squads = [
      squad(5, "TF", [["AlphaOne", 3]]),
      squad(5, "TF", [["AlphaOne", 3]]),
    ];

    expect(findDuplicateSquads(squads)).toEqual([]);
  });

  it("empty squad tags never count as a shared tag", () => {
    const squads = [
      squad(1, "", [
        ["AlphaA", 3],
        ["AlphaB", 1],
      ]),
      squad(2, "", [
        ["BravoA", 3],
        ["BravoB", 1],
      ]),
    ];

    // Same count + same kills = 2 corroborations, no tag/suggestion/shared
    // identity signal → below threshold.
    expect(findDuplicateSquads(squads)).toEqual([]);
  });

  it("determinism: permuting the input (suggestions permuted with it) yields the same pair set in the same order", () => {
    const squads = [
      squad(1, "TF", [
        ["AlphaOne", 3],
        ["BravoTwo", 2],
      ]),
      squad(3, "ROX", [
        ["RoxA", 5],
        ["RoxB", 3],
        ["RoxC", 1],
      ]),
      squad(8, "TF", [
        ["AlphaOne", 3],
        ["BravoTwo", 2],
      ]),
      squad(9, "ROX", [
        ["R0xA", 5],
        ["R0xB", 3],
        ["R0xC", 1],
      ]),
    ];
    const none = { teamId: null, score: 0, tier: "none" as const };
    const suggestions = [none, none, none, none];

    const forward = findDuplicateSquads(squads, suggestions);
    const permutedSquads = [squads[3]!, squads[1]!, squads[2]!, squads[0]!];
    const permutedSuggestions = [
      suggestions[3]!,
      suggestions[1]!,
      suggestions[2]!,
      suggestions[0]!,
    ];
    const backward = findDuplicateSquads(permutedSquads, permutedSuggestions);

    expect(forward.map((p) => [p.a, p.b, p.confidence])).toEqual([
      [1, 8, "high"],
      [3, 9, "high"],
    ]);
    expect(backward).toEqual(forward);
  });

  it("clean lobby with unique tags/players → no pairs", () => {
    const names = [
      "Viper", "Cobra", "Falcon", "Havoc", "Zephyr", "Quasar", "Onyx",
      "Javelin", "Raptor", "Tempest", "Vortex", "Bandit", "Cyclone",
      "Drifter", "Ember", "Frost",
    ];
    const squads = names.map((name, i) =>
      squad(i + 1, `TAG${i + 1}`, [[name, i % 3]]),
    );
    expect(findDuplicateSquads(squads)).toEqual([]);
  });
});
