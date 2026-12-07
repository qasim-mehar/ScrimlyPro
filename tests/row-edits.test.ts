import { describe, expect, it } from "vitest";

import {
  canMerge,
  deleteRow,
  mergeRows,
  renumberRows,
  toggleMergeSelection,
  type RowEditRow,
} from "@/lib/matches/row-edits";

function row(
  key: string,
  placement: number,
  opts: {
    squadTag?: string;
    teamId?: string | null;
    players?: Array<{ name: string; kills: number }>;
    isGuest?: boolean;
  } = {},
): RowEditRow {
  return {
    key,
    placement,
    squadTag: opts.squadTag ?? "",
    teamId: opts.teamId ?? null,
    players: opts.players ?? [{ name: `P-${key}`, kills: 1 }],
    ...(opts.isGuest !== undefined ? { isGuest: opts.isGuest } : {}),
  };
}

function fourRows(): RowEditRow[] {
  return [
    row("a", 1, { squadTag: "TA", teamId: "t1" }),
    row("b", 2, { squadTag: "TB", teamId: "t2" }),
    row("c", 3, { squadTag: "TC", teamId: "t3" }),
    row("d", 4, { squadTag: "TD", teamId: "t4" }),
  ];
}

describe("renumberRows", () => {
  it("rewrites placements 1..N along input order, preserving everything else", () => {
    const rows = [row("x", 7), row("y", 9), row("z", 7)];
    expect(renumberRows(rows).map((r) => [r.key, r.placement])).toEqual([
      ["x", 1],
      ["y", 2],
      ["z", 3],
    ]);
    // Input not mutated.
    expect(rows.map((r) => r.placement)).toEqual([7, 9, 7]);
  });
});

describe("deleteRow", () => {
  it("removing a middle row renumbers the rest, preserving order", () => {
    const rows = fourRows();
    const out = deleteRow(rows, "b");
    expect(out.map((r) => r.key)).toEqual(["a", "c", "d"]);
    expect(out.map((r) => r.placement)).toEqual([1, 2, 3]);
    expect(out.map((r) => r.teamId)).toEqual(["t1", "t3", "t4"]);
  });

  it("removing the first / last row renumbers correctly", () => {
    expect(deleteRow(fourRows(), "a").map((r) => r.placement)).toEqual([1, 2, 3]);
    const last = deleteRow(fourRows(), "d");
    expect(last.map((r) => r.key)).toEqual(["a", "b", "c"]);
    expect(last.map((r) => r.placement)).toEqual([1, 2, 3]);
  });

  it("missing key → input unchanged (same reference); input never mutated", () => {
    const rows = fourRows();
    const snapshot = JSON.stringify(rows);
    expect(deleteRow(rows, "nope")).toBe(rows);
    expect(deleteRow(rows, "")).toBe(rows);
    deleteRow(rows, "b");
    expect(JSON.stringify(rows)).toBe(snapshot);
  });

  it("deleting the only row → empty list", () => {
    expect(deleteRow([row("a", 1)], "a")).toEqual([]);
  });
});

describe("mergeRows — placement / tag / team rules", () => {
  it("placement = the lower of the two, then renumbered 1..N in order", () => {
    const rows = fourRows();
    const out = mergeRows(rows, "c", "a"); // argument order must not matter
    expect(out).toHaveLength(3);
    expect(out.map((r) => r.key)).toEqual(["a", "b", "d"]);
    expect(out.map((r) => r.placement)).toEqual([1, 2, 3]);
    expect(out).toEqual(mergeRows(rows, "a", "c"));
  });

  it("squadTag = first non-empty in placement order (lower wins; falls through when empty/blank)", () => {
    const rows = [
      row("a", 1, { squadTag: "  ", players: [{ name: "A", kills: 0 }] }),
      row("b", 2, { squadTag: "TB", players: [{ name: "B", kills: 0 }] }),
      row("c", 3, { squadTag: "TC", players: [{ name: "C", kills: 0 }] }),
    ];
    expect(mergeRows(rows, "a", "b")[0]?.squadTag).toBe("TB");
    // Merging b+c: row a stays first (still blank), the merged row is second.
    expect(mergeRows(rows, "b", "c").map((r) => r.squadTag)).toEqual(["  ", "TB"]);

    const bothEmpty = [
      row("a", 1, { players: [{ name: "A", kills: 0 }] }),
      row("b", 2, { players: [{ name: "B", kills: 0 }] }),
    ];
    expect(mergeRows(bothEmpty, "a", "b")[0]?.squadTag).toBe("");
  });

  it("teamId: exactly one mapped → that team; both same → that team; both different/neither → null", () => {
    const mk = (aTeam: string | null, bTeam: string | null) => [
      row("a", 1, { teamId: aTeam }),
      row("b", 2, { teamId: bTeam }),
      row("c", 3, { teamId: "t3" }),
    ];
    expect(mergeRows(mk("t1", null), "a", "b")[0]?.teamId).toBe("t1");
    expect(mergeRows(mk(null, "t2"), "a", "b")[0]?.teamId).toBe("t2");
    expect(mergeRows(mk("t1", "t1"), "a", "b")[0]?.teamId).toBe("t1");
    // Two different mapped teams never silently keep one stale mapping.
    expect(mergeRows(mk("t1", "t2"), "a", "b")[0]?.teamId).toBeNull();
    expect(mergeRows(mk(null, null), "a", "b")[0]?.teamId).toBeNull();
  });
});

describe("mergeRows — player union", () => {
  it("unions by normalized name keeping the HIGHER kills — never sums a duplicated read", () => {
    const rows = [
      row("a", 1, {
        players: [
          { name: "ZJ Ray", kills: 2 },
          { name: "OnlyA", kills: 1 },
        ],
      }),
      row("b", 2, {
        players: [
          { name: "zj·ray", kills: 5 }, // same normalized name, drift spelling
          { name: "OnlyB", kills: 3 },
        ],
      }),
      row("c", 3),
    ];
    const out = mergeRows(rows, "a", "b");
    expect(out).toHaveLength(2);
    expect(out[0]?.players).toEqual([
      // Higher-kills occurrence wins outright (5, not 2+5=7), with its spelling.
      { name: "zj·ray", kills: 5 },
      { name: "OnlyA", kills: 1 },
      { name: "OnlyB", kills: 3 },
    ]);
    const total = out[0]!.players.reduce((s, p) => s + p.kills, 0);
    expect(total).toBe(9); // 5 + 1 + 3 — the duplicate is counted once
  });

  it("equal kills for a shared name keep the first (lower-placement) occurrence", () => {
    const rows = [
      row("a", 1, { players: [{ name: "Same", kills: 4 }] }),
      row("b", 2, { players: [{ name: "SAME", kills: 4 }] }),
    ];
    expect(mergeRows(rows, "a", "b")[0]?.players).toEqual([
      { name: "Same", kills: 4 },
    ]);
  });

  it("blank-normalizing names are never collapsed into each other", () => {
    const rows = [
      row("a", 1, { players: [{ name: "", kills: 0 }, { name: "Real", kills: 1 }] }),
      row("b", 2, { players: [{ name: "·", kills: 2 }] }),
    ];
    expect(mergeRows(rows, "a", "b")[0]?.players).toEqual([
      { name: "", kills: 0 },
      { name: "Real", kills: 1 },
      { name: "·", kills: 2 },
    ]);
  });

  it("distinct players from both rows survive (no truncation at 4 — the confirm gate judges size)", () => {
    const rows = [
      row("a", 1, {
        players: [
          { name: "A1", kills: 0 },
          { name: "A2", kills: 0 },
          { name: "A3", kills: 0 },
          { name: "A4", kills: 0 },
        ],
      }),
      row("b", 2, {
        players: [
          { name: "B1", kills: 0 },
          { name: "B2", kills: 0 },
          { name: "B3", kills: 0 },
          { name: "B4", kills: 0 },
        ],
      }),
    ];
    expect(mergeRows(rows, "a", "b")[0]?.players).toHaveLength(8);
  });

  it("deterministic and non-mutating: repeated merges are deep-equal, inputs intact", () => {
    const rows = fourRows();
    rows[0]!.players.push({ name: "P-b", kills: 9 });
    const snapshot = JSON.stringify(rows);
    const one = mergeRows(rows, "a", "b");
    expect(mergeRows(rows, "a", "b")).toEqual(one);
    expect(mergeRows(rows, "b", "a")).toEqual(one);
    expect(JSON.stringify(rows)).toBe(snapshot);
  });
});

describe("mergeRows — tied placements and suggestion inheritance", () => {
  it("tied placements break toward input order, never argument order", () => {
    const rows = [
      row("a", 2, {
        squadTag: "TA",
        players: [{ name: "Shared", kills: 1 }],
      }),
      row("b", 2, {
        squadTag: "TB",
        players: [{ name: "shared", kills: 9 }],
      }),
      row("c", 3),
    ];
    const ab = mergeRows(rows, "a", "b");
    const ba = mergeRows(rows, "b", "a");
    expect(ba).toEqual(ab);
    // Earlier input row (a) supplies key/tag position; kills still max.
    expect(ab[0]?.key).toBe("a");
    expect(ab[0]?.squadTag).toBe("TA");
    expect(ab[0]?.players).toEqual([{ name: "shared", kills: 9 }]);
  });

  it("suggestion evidence follows the row that contributed the retained team", () => {
    type Suggested = RowEditRow & {
      suggestedTeamId: string | null;
      tier: "strong" | "weak" | "none";
    };
    const withSuggestion = (
      base: RowEditRow,
      suggestedTeamId: string | null,
      tier: Suggested["tier"],
    ): Suggested => ({ ...base, suggestedTeamId, tier });

    const rows: Suggested[] = [
      // Lower row: suggested t1, but the organizer cleared its mapping.
      withSuggestion(row("a", 1, { teamId: null }), "t1", "strong"),
      // Other row: mapped to t2 (its own suggestion).
      withSuggestion(row("b", 2, { teamId: "t2" }), "t2", "strong"),
      withSuggestion(row("c", 3, { teamId: "t3" }), "t3", "strong"),
    ];
    const merged = mergeRows(rows, "a", "b")[0]!;
    expect(merged.teamId).toBe("t2");
    // The merged row must not present t1's suggestion as its own.
    expect(merged.suggestedTeamId).toBe("t2");
    expect(merged.tier).toBe("strong");

    // No retained team (both unmapped): lower row's suggestion stands.
    const unmapped: Suggested[] = [
      withSuggestion(row("a", 1, { teamId: null }), "t1", "weak"),
      withSuggestion(row("b", 2, { teamId: null }), "t2", "strong"),
    ];
    const mergedUnmapped = mergeRows(unmapped, "b", "a")[0]!;
    expect(mergedUnmapped.teamId).toBeNull();
    expect(mergedUnmapped.suggestedTeamId).toBe("t1");
    expect(mergedUnmapped.tier).toBe("weak");
  });
});

describe("mergeRows — invalid selections", () => {
  it("same key, missing key, or fewer than two rows → input unchanged (same reference)", () => {
    const rows = fourRows();
    expect(mergeRows(rows, "a", "a")).toBe(rows);
    expect(mergeRows(rows, "a", "nope")).toBe(rows);
    expect(mergeRows(rows, "nope", "b")).toBe(rows);
    const single = [row("a", 1)];
    expect(mergeRows(single, "a", "b")).toBe(single);
    const empty: RowEditRow[] = [];
    expect(mergeRows(empty, "a", "b")).toBe(empty);
  });
});

describe("mergeRows — guest boundary", () => {
  it("guest + competitive merge is refused unchanged, either argument order and either placement order", () => {
    const guestFirst = [
      row("a", 1, { isGuest: true }),
      row("b", 2),
      row("c", 3),
    ];
    expect(mergeRows(guestFirst, "a", "b")).toBe(guestFirst);
    expect(mergeRows(guestFirst, "b", "a")).toBe(guestFirst);

    const guestSecond = [
      row("a", 1),
      row("b", 2, { isGuest: true }),
      row("c", 3),
    ];
    expect(mergeRows(guestSecond, "a", "b")).toBe(guestSecond);
    expect(mergeRows(guestSecond, "b", "a")).toBe(guestSecond);
  });

  it("two guest rows merge and stay guest; two competitive rows merge and stay competitive", () => {
    const guests = [row("a", 1, { isGuest: true }), row("b", 2, { isGuest: true })];
    const mergedGuests = mergeRows(guests, "a", "b");
    expect(mergedGuests).toHaveLength(1);
    expect(mergedGuests[0]!.isGuest).toBe(true);

    const competitive = [row("a", 1), row("b", 2, { isGuest: false })];
    const mergedCompetitive = mergeRows(competitive, "a", "b");
    expect(mergedCompetitive).toHaveLength(1);
    expect(mergedCompetitive[0]!.isGuest).not.toBe(true);
  });
});

describe("merge selection helpers", () => {
  it("toggle adds up to exactly two; a third selection is a no-op", () => {
    let selected: string[] = [];
    selected = toggleMergeSelection(selected, "a");
    expect(selected).toEqual(["a"]);
    expect(canMerge(selected)).toBe(false);
    selected = toggleMergeSelection(selected, "b");
    expect(selected).toEqual(["a", "b"]);
    expect(canMerge(selected)).toBe(true);
    // Third pick never silently evicts an earlier one.
    expect(toggleMergeSelection(selected, "c")).toEqual(["a", "b"]);
  });

  it("toggling a selected row deselects it; input list is never mutated", () => {
    const selected = ["a", "b"];
    expect(toggleMergeSelection(selected, "a")).toEqual(["b"]);
    expect(selected).toEqual(["a", "b"]);
    expect(canMerge([])).toBe(false);
    expect(canMerge(["a", "b", "c"])).toBe(false);
  });
});
