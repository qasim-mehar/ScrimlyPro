import { describe, expect, it } from "vitest";

import type { RawSquad } from "@/lib/db/schema";
import {
  compareSquads,
  consensusAgreedWarning,
  consensusDisagreementWarning,
  consensusUnavailableWarning,
  MAX_CONSENSUS_DIFFERENCES,
  MAX_CONSENSUS_DIFF_SUMMARY,
} from "@/lib/gemini/consensus";

function squad(
  placement: number,
  players: Array<[string, number]>,
  squadTag = "",
): RawSquad {
  return {
    placement,
    squadTag,
    confidence: "high",
    players: players.map(([name, kills]) => ({ name, kills })),
  };
}

function baseRead(): RawSquad[] {
  return [
    squad(1, [
      ["Alpha", 3],
      ["Bravo", 2],
    ], "ALP"),
    squad(2, [["Charlie", 1]], "CHA"),
    squad(3, [
      ["Delta", 0],
      ["Echo", 4],
    ]),
  ];
}

describe("compareSquads — agreement", () => {
  it("identical reads agree with no diffs and no structured differences", () => {
    expect(compareSquads(baseRead(), baseRead())).toEqual({
      agreed: true,
      diffs: [],
      differences: [],
    });
  });

  it("squad order in the array does not matter (placements key the comparison)", () => {
    const shuffled = baseRead().reverse();
    expect(compareSquads(baseRead(), shuffled).agreed).toBe(true);
  });

  it("player order inside a squad does not matter", () => {
    const second = baseRead();
    second[0]!.players.reverse();
    expect(compareSquads(baseRead(), second).agreed).toBe(true);
  });

  it("normalized-equal tags and player names agree (case/punctuation drift is not a disagreement)", () => {
    const second = baseRead();
    second[0]!.squadTag = "alp!";
    second[0]!.players[0] = { name: " ALPHA ", kills: 3 };
    second[2]!.players[1] = { name: "Echo·", kills: 4 };
    expect(compareSquads(baseRead(), second).agreed).toBe(true);
  });

  it("emoji-only names compare by RAW name: identical emoji players agree, swapped kills disagree", () => {
    const first = [squad(1, [["🔥", 3], ["💧", 2]])];
    expect(compareSquads(first, [squad(1, [["🔥", 3], ["💧", 2]])]).agreed).toBe(true);
    // Same normalized "" bucket on both sides pre-fix false-agreed here:
    // kills are swapped between two DISTINCT emoji players.
    const swapped = compareSquads(first, [squad(1, [["💧", 3], ["🔥", 2]])]);
    expect(swapped.agreed).toBe(false);
    expect(swapped.diffs).toContain("placement 1: 🔥 kills 3 vs 2");
    // A different emoji person entirely is a names disagreement, not agreement.
    expect(compareSquads(first, [squad(1, [["⭐", 3], ["💧", 2]])]).agreed).toBe(false);
  });

  it("confidence and attribution differences alone do not break agreement", () => {
    const second = baseRead();
    second[0]!.confidence = "low";
    second[0]!.players[0]!.confidence = "low";
    second[1]!.sourceScreenshots = [1, 2];
    expect(compareSquads(baseRead(), second).agreed).toBe(true);
  });
});

describe("compareSquads — disagreement diff lines", () => {
  it("player-count difference reads 'placement N: X vs Y players'", () => {
    const second = baseRead();
    second[1]!.players.push({ name: "Extra", kills: 0 });
    const result = compareSquads(baseRead(), second);
    expect(result.agreed).toBe(false);
    expect(result.diffs).toContain("placement 2: 1 vs 2 players");
    expect(result.diffs).toContain("placement 2: player names differ");
  });

  it("squad-kill difference reads 'placement N kills X vs Y' (plus the per-player line)", () => {
    const second = baseRead();
    second[0]!.players[0] = { name: "Alpha", kills: 5 };
    const result = compareSquads(baseRead(), second);
    expect(result.diffs).toContain("placement 1 kills 5 vs 7");
    expect(result.diffs).toContain("placement 1: alpha kills 3 vs 5");
  });

  it("a placement present on only one side is named, never silently dropped", () => {
    const second = baseRead().slice(0, 2);
    expect(compareSquads(baseRead(), second).diffs).toContain(
      "placement 3: missing in second read",
    );
    expect(compareSquads(second, baseRead()).diffs).toContain(
      "placement 3: missing in first read",
    );
  });

  it("tag difference is reported with both tags", () => {
    const second = baseRead();
    second[0]!.squadTag = "BRV";
    expect(compareSquads(baseRead(), second).diffs).toContain(
      'placement 1: tag "ALP" vs "BRV"',
    );
  });

  it("a renamed player is a names-difference, not a kills coincidence", () => {
    const second = baseRead();
    second[2]!.players[1] = { name: "Foxtrot", kills: 4 };
    const result = compareSquads(baseRead(), second);
    expect(result.diffs).toContain("placement 3: player names differ");
    // Kills totals still match (4 == 4), so no kills line — the names line
    // is the signal an organizer repairs from.
    expect(result.diffs.some((d) => d.includes("kills"))).toBe(false);
  });

  it("diffs are placement-ascending regardless of input order", () => {
    const second = baseRead();
    second[0]!.players[0] = { name: "Alpha", kills: 9 };
    second[2]!.squadTag = "ZZZ";
    const result = compareSquads(baseRead().reverse(), second.reverse());
    const placements = result.diffs.map((d) =>
      Number(/placement (\d+)/.exec(d)![1]),
    );
    expect(placements).toEqual([...placements].sort((a, b) => a - b));
    // Structured differences follow the SAME deterministic order.
    expect(result.differences.map((d) => d.placement)).toEqual(placements);
    expect(result.differences).toHaveLength(result.diffs.length);
  });

  it("structured details mirror every diff kind (players/tag/names/kills/total/missing), one entry per diff line", () => {
    // players count + names (placement 2 gains a player)
    const second = baseRead();
    second[1]!.players.push({ name: "Extra", kills: 0 });
    // tag (placement 1)
    second[0]!.squadTag = "BRV";
    // per-player kills + squad total (placement 1 Alpha 3 -> 5)
    second[0]!.players[0] = { name: "Alpha", kills: 5 };
    // renamed player (placement 3 Echo -> Foxtrot)
    second[2]!.players[1] = { name: "Foxtrot", kills: 4 };
    const result = compareSquads(baseRead(), second);
    expect(result.agreed).toBe(false);
    expect(result.differences).toHaveLength(result.diffs.length);
    expect(result.differences).toContainEqual({
      placement: 2,
      what: "players",
      first: "1",
      second: "2",
    });
    expect(result.differences).toContainEqual({
      placement: 1,
      what: "tag",
      first: "ALP",
      second: "BRV",
    });
    expect(result.differences).toContainEqual({
      placement: 3,
      what: "player names",
      first: "Delta, Echo",
      second: "Delta, Foxtrot",
    });
    expect(result.differences).toContainEqual({
      placement: 1,
      what: "alpha kills",
      first: "3",
      second: "5",
    });
    expect(result.differences).toContainEqual({
      placement: 1,
      what: "squad kill total",
      first: "5",
      second: "7",
    });

    // missing squad, both directions
    const short = baseRead().slice(0, 2);
    expect(compareSquads(baseRead(), short).differences).toContainEqual({
      placement: 3,
      what: "missing squad",
      first: "present",
      second: "missing",
    });
    expect(compareSquads(short, baseRead()).differences).toContainEqual({
      placement: 3,
      what: "missing squad",
      first: "missing",
      second: "present",
    });
  });

  it("emoji-only comparator is unchanged and encodes the RAW name in per-player kills details", () => {
    const first = [squad(1, [["🔥", 3], ["💧", 2]])];
    const swapped = compareSquads(first, [squad(1, [["💧", 3], ["🔥", 2]])]);
    expect(swapped.agreed).toBe(false);
    expect(swapped.diffs).toContain("placement 1: 🔥 kills 3 vs 2");
    expect(swapped.differences).toContainEqual({
      placement: 1,
      what: "🔥 kills",
      first: "3",
      second: "2",
    });
  });
});

describe("consensus warning constructors", () => {
  it("agreed / unavailable carry only their code", () => {
    expect(consensusAgreedWarning()).toEqual({ code: "CONSENSUS_AGREED" });
    expect(consensusUnavailableWarning()).toEqual({
      code: "CONSENSUS_UNAVAILABLE",
    });
  });

  it("disagreement folds diffs into one summary string", () => {
    expect(
      consensusDisagreementWarning([
        "placement 4: 3 vs 4 players",
        "placement 7 kills 8 vs 10",
      ]),
    ).toEqual({
      code: "CONSENSUS_DISAGREEMENT",
      summary: "placement 4: 3 vs 4 players; placement 7 kills 8 vs 10",
    });
  });

  it("an empty diff list handed to the disagreement constructor still yields a non-empty summary (never a blank warning)", () => {
    expect(consensusDisagreementWarning([])).toEqual({
      code: "CONSENSUS_DISAGREEMENT",
      summary: "the two reads differ",
    });
  });

  it("structured differences persist alongside the summary, capped at a LITERAL 20 with an omitted count", () => {
    // Literal pins (not derived from the constant): raising the cap must
    // fail here, so stored JSON stays bounded by design, not by accident.
    expect(MAX_CONSENSUS_DIFFERENCES).toBe(20);
    const differences = Array.from({ length: 23 }, (_, i) => ({
      placement: i + 1,
      what: "players",
      first: "1",
      second: "2",
    }));
    const diffs = differences.map(
      (d) => `placement ${d.placement}: 1 vs 2 players`,
    );
    const warning = consensusDisagreementWarning(diffs, differences);
    expect(warning.code).toBe("CONSENSUS_DISAGREEMENT");
    if (warning.code !== "CONSENSUS_DISAGREEMENT") return;
    expect(warning.differences).toHaveLength(20);
    expect(warning.differences?.[0]).toEqual(differences[0]);
    expect(warning.differences?.[19]).toEqual(differences[19]);
    expect(warning.omitted).toBe(3);
    // Summary stays byte-compatible with the diffs-only constructor.
    const legacy = consensusDisagreementWarning(diffs);
    expect(warning.summary).toBe(
      legacy.code === "CONSENSUS_DISAGREEMENT" ? legacy.summary : "",
    );
  });

  it("structured differences under the cap persist WITHOUT an omitted field, and diffs-only calls stay summary-only (legacy shape)", () => {
    const under = consensusDisagreementWarning(
      ["placement 2: 1 vs 2 players"],
      [{ placement: 2, what: "players", first: "1", second: "2" }],
    );
    expect(under).toEqual({
      code: "CONSENSUS_DISAGREEMENT",
      summary: "placement 2: 1 vs 2 players",
      differences: [{ placement: 2, what: "players", first: "1", second: "2" }],
    });

    const legacyOnly = consensusDisagreementWarning([
      "placement 4: 3 vs 4 players",
    ]);
    expect(legacyOnly).toEqual({
      code: "CONSENSUS_DISAGREEMENT",
      summary: "placement 4: 3 vs 4 players",
    });
    expect(legacyOnly).not.toHaveProperty("differences");
    expect(legacyOnly).not.toHaveProperty("omitted");
  });

  it("mismatched diffs/details arrays cannot desync summary vs details (diffs is the count source of truth)", () => {
    const diff = (placement: number) => ({
      placement,
      what: "kills" as const,
      first: "1",
      second: "2",
    });
    // More diffs than details: omitted counts the diffs not persisted.
    const manyDiffs = consensusDisagreementWarning(
      Array.from({ length: 26 }, (_, i) => `placement ${i + 1}: differs`),
      [diff(1)],
    );
    expect(manyDiffs.code).toBe("CONSENSUS_DISAGREEMENT");
    if (manyDiffs.code !== "CONSENSUS_DISAGREEMENT") return;
    expect(manyDiffs.differences).toHaveLength(1);
    expect(manyDiffs.omitted).toBe(25);

    // More details than diffs: details are capped at the diff count and
    // no phantom omitted count appears.
    const manyDetails = consensusDisagreementWarning(
      ["placement 1: differs", "placement 2: differs"],
      Array.from({ length: 26 }, (_, i) => diff(i + 1)),
    );
    expect(manyDetails.code).toBe("CONSENSUS_DISAGREEMENT");
    if (manyDetails.code !== "CONSENSUS_DISAGREEMENT") return;
    expect(manyDetails.differences).toHaveLength(2);
    expect(manyDetails).not.toHaveProperty("omitted");
  });

  it("long diff lists are capped with a counted tail — never an unbounded summary", () => {
    const diffs = Array.from(
      { length: MAX_CONSENSUS_DIFF_SUMMARY + 3 },
      (_, i) => `placement ${i + 1}: differs`,
    );
    const warning = consensusDisagreementWarning(diffs);
    expect(warning.code).toBe("CONSENSUS_DISAGREEMENT");
    if (warning.code !== "CONSENSUS_DISAGREEMENT") return;
    expect(warning.summary.startsWith("placement 1: differs")).toBe(true);
    expect(warning.summary.endsWith("; +3 more differences")).toBe(true);
    expect(warning.summary).not.toContain("placement 8");
  });
});
