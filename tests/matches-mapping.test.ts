import { describe, expect, it } from "vitest";

import { shouldResize } from "@/components/matches/resize-images";
import type { RawSquad } from "@/lib/db/schema";
import { suggestMappings } from "@/lib/matching/suggest";
import { parseOcrFormData } from "@/lib/ocr/form";
import {
  markTeamAbsent,
  sanitizeSquads,
  unmarkTeamAbsent,
  validateMapping,
  type SquadRowDraft,
} from "@/lib/matches/mapping";

function row(
  placement: number,
  teamId: string | null,
  playerCount = 3,
): SquadRowDraft {
  return {
    placement,
    squadTag: "",
    teamId,
    players: Array.from({ length: playerCount }, (_, i) => ({
      name: `P${placement}-${i}`,
      kills: 1,
    })),
  };
}

/** 4 fully-mapped squads, placements 1..4, distinct teams. */
function validRows(): SquadRowDraft[] {
  return [row(1, "t1"), row(2, "t2"), row(3, "t3"), row(4, "t4")];
}

describe("validateMapping", () => {
  it("all-mapped valid → []", () => {
    expect(validateMapping(validRows(), 4)).toEqual([]);
  });

  it("unmapped rows list their placements", () => {
    const rows = validRows();
    rows[1]!.teamId = null;
    rows[3]!.teamId = null;

    const issues = validateMapping(rows, 4);

    expect(issues.filter((i) => i.code === "UNMAPPED")).toHaveLength(2);
    expect(issues.map((i) => i.message).join("\n")).toContain("2");
    expect(issues.map((i) => i.message).join("\n")).toContain("4");
  });

  it("duplicate team names the team + both placements", () => {
    const rows = validRows();
    rows[2]!.teamId = "t1";
    const names = new Map([
      ["t1", "Alpha"],
      ["t2", "Beta"],
      ["t3", "Gamma"],
      ["t4", "Delta"],
    ]);

    const issues = validateMapping(rows, 4, names);

    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe("DUPLICATE_TEAM");
    expect(issues[0]?.message).toContain("Alpha");
    expect(issues[0]?.message).toContain("1");
    expect(issues[0]?.message).toContain("3");
  });

  it("duplicate team without a name map falls back to the teamId", () => {
    const rows = validRows();
    rows[2]!.teamId = "t1";

    const issues = validateMapping(rows, 4);

    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain("t1");
  });

  it("placement gap after edit → BAD_PLACEMENTS", () => {
    const rows = validRows();
    rows[3]!.placement = 5; // 1,2,3,5 — missing 4

    const issues = validateMapping(rows, 4);

    expect(issues.some((i) => i.code === "BAD_PLACEMENTS")).toBe(true);
    expect(issues.map((i) => i.message).join("\n")).toContain("4");
  });

  it("duplicate placement after edit → BAD_PLACEMENTS", () => {
    const rows = validRows();
    rows[3]!.placement = 2;

    const issues = validateMapping(rows, 4);

    expect(issues.some((i) => i.code === "BAD_PLACEMENTS")).toBe(true);
    expect(issues.map((i) => i.message).join("\n")).toContain("Duplicate placement 2");
  });

  it("5-player squad → BAD_SQUAD_SIZE", () => {
    const rows = validRows();
    rows[0] = row(1, "t1", 5);

    const issues = validateMapping(rows, 4);

    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe("BAD_SQUAD_SIZE");
    expect(issues[0]?.message).toContain("Placement 1");
  });

  it("fewer rows than teams → MISSING_ROWS still tells the organizer to add the missing squads", () => {
    const rows = validRows().slice(0, 3); // 3 rows on a 4-team session

    const issues = validateMapping(rows, 4);

    expect(issues.some((i) => i.code === "MISSING_ROWS")).toBe(true);
    const message = issues.map((i) => i.message).join("\n");
    expect(message).toContain("3 of 4");
    expect(message).toContain("add the missing squads");
  });

  it("more rows than teams → MISSING_ROWS gate holds but the message never says to add missing squads", () => {
    const rows = [...validRows(), row(5, "t5")]; // 5 rows, 5 distinct teams, 4-team session

    const issues = validateMapping(rows, 4);

    expect(issues.some((i) => i.code === "MISSING_ROWS")).toBe(true);
    const message = issues.map((i) => i.message).join("\n");
    expect(message).toContain("5");
    expect(message).toContain("4");
    expect(message).not.toContain("add the missing");
  });

  it("same normalized player on two DIFFERENT teams → DUPLICATE_PLAYER (blocking)", () => {
    const rows = validRows();
    rows[1]!.players[0] = { name: " p1-0 ", kills: 1 }; // normalizes to rows[0]'s first player

    const issues = validateMapping(rows, 4);

    const dup = issues.filter((i) => i.code === "DUPLICATE_PLAYER");
    expect(dup).toHaveLength(1);
    expect(dup[0]?.acknowledged).toBeFalsy();
    expect(dup[0]?.message).toContain("P1-0");
    expect(dup[0]?.message).toContain("1");
    expect(dup[0]?.message).toContain("2");
  });

  it("drift spellings that normalize identically (ZJ·Ray vs ZJ Ray) still collide", () => {
    const rows = validRows();
    rows[0]!.players[0] = { name: "ZJ·Ray", kills: 1 };
    rows[2]!.players[1] = { name: "zj ray", kills: 1 };

    const issues = validateMapping(rows, 4);

    expect(issues.some((i) => i.code === "DUPLICATE_PLAYER")).toBe(true);
  });

  it("acknowledged duplicate → reported with acknowledged:true (not blocking)", () => {
    const rows = validRows();
    rows[3]!.players[0] = { name: rows[0]!.players[0]!.name, kills: 1 };

    const issues = validateMapping(rows, 4, undefined, {
      acknowledgeDuplicatePlayers: true,
    });
    const dup = issues.filter((i) => i.code === "DUPLICATE_PLAYER");

    expect(dup).toHaveLength(1);
    expect(dup[0]?.acknowledged).toBe(true);
    // The only remaining issue is the acknowledged duplicate itself.
    expect(issues.filter((i) => !i.acknowledged)).toEqual([]);
  });

  it("same player twice on the SAME team is not a duplicate-player issue (distinct-teams rule)", () => {
    const rows = validRows();
    rows[1]!.players[0] = { name: rows[0]!.players[0]!.name, kills: 1 };
    rows[1]!.teamId = "t1"; // both rows map to t1 — DUPLICATE_TEAM covers it

    const issues = validateMapping(rows, 4);

    expect(issues.some((i) => i.code === "DUPLICATE_PLAYER")).toBe(false);
    expect(issues.some((i) => i.code === "DUPLICATE_TEAM")).toBe(true);
  });

  it("duplicate name where one occurrence is unmapped does not count yet", () => {
    const rows = validRows();
    rows[1]!.players[0] = { name: rows[0]!.players[0]!.name, kills: 1 };
    rows[1]!.teamId = null;

    const issues = validateMapping(rows, 4);

    expect(issues.some((i) => i.code === "DUPLICATE_PLAYER")).toBe(false);
  });

  it("same player twice inside ONE squad is not a cross-team duplicate", () => {
    const rows = validRows();
    rows[0]!.players[1] = { name: rows[0]!.players[0]!.name, kills: 1 };

    const issues = validateMapping(rows, 4);

    expect(issues.some((i) => i.code === "DUPLICATE_PLAYER")).toBe(false);
  });

  it("0-player squad → BAD_SQUAD_SIZE", () => {
    const rows = validRows();
    rows[0] = row(1, "t1", 0);

    const issues = validateMapping(rows, 4);

    expect(issues).toHaveLength(1);
    expect(issues[0]?.code).toBe("BAD_SQUAD_SIZE");
  });
});

describe("validateMapping — absent teams (\"did not play\")", () => {
  const NAMES = new Map([
    ["t1", "Alpha"],
    ["t2", "Beta"],
    ["t3", "Gamma"],
    ["t4", "Delta"],
  ]);

  it("complete coverage: 2 rows + 2 absent on a 4-team session passes", () => {
    const rows = validRows().slice(0, 2); // t1, t2 at placements 1..2
    expect(
      validateMapping(rows, 4, NAMES, { absentTeamIds: ["t3", "t4"] }),
    ).toEqual([]);
  });

  it("empty absent list behaves exactly as before (backward compatible)", () => {
    expect(validateMapping(validRows(), 4, NAMES, { absentTeamIds: [] })).toEqual([]);
    expect(validateMapping(validRows(), 4)).toEqual([]);
  });

  it("one short of coverage blocks and names both remedies", () => {
    const rows = validRows().slice(0, 2);
    const issues = validateMapping(rows, 4, NAMES, { absentTeamIds: ["t3"] });
    expect(issues.some((i) => i.code === "MISSING_ROWS")).toBe(true);
    const message = issues.map((i) => i.message).join("\n");
    expect(message).toContain("3 of 4");
    expect(message).toContain("absent");
  });

  it("a team both mapped and absent blocks (ABSENT_CONFLICT, names the team)", () => {
    const rows = validRows().slice(0, 2); // t1, t2 mapped
    const issues = validateMapping(rows, 4, NAMES, {
      absentTeamIds: ["t2", "t4"],
    });
    const conflict = issues.filter((i) => i.code === "ABSENT_CONFLICT");
    expect(conflict).toHaveLength(1);
    expect(conflict[0]?.message).toContain("Beta");
    expect(conflict[0]?.message).toContain("both mapped");
  });

  it("an absent id that is not a session team blocks (UNKNOWN_TEAM)", () => {
    const rows = validRows().slice(0, 2);
    const issues = validateMapping(rows, 4, NAMES, {
      absentTeamIds: ["t3", "foreign-team"],
    });
    expect(issues.some((i) => i.code === "UNKNOWN_TEAM")).toBe(true);
    expect(issues.map((i) => i.message).join("\n")).toContain("foreign-team");
  });

  it("a mapped id that is not a session team blocks when the roster is supplied", () => {
    const rows = validRows();
    rows[1]!.teamId = "foreign-team";
    const issues = validateMapping(rows, 4, NAMES);
    expect(issues.some((i) => i.code === "UNKNOWN_TEAM")).toBe(true);
  });

  it("duplicate absent marks block", () => {
    const rows = validRows().slice(0, 2);
    const issues = validateMapping(rows, 4, NAMES, {
      absentTeamIds: ["t3", "t3"],
    });
    expect(issues.some((i) => i.code === "ABSENT_CONFLICT")).toBe(true);
  });

  it("every team absent (zero rows) blocks — at least one row must remain", () => {
    const issues = validateMapping([], 4, NAMES, {
      absentTeamIds: ["t1", "t2", "t3", "t4"],
    });
    expect(issues.some((i) => i.code === "NO_ROWS")).toBe(true);
    // Coverage itself is complete, so no MISSING_ROWS noise on top.
    expect(issues.some((i) => i.code === "MISSING_ROWS")).toBe(false);
  });

  it("placements still run 1..rows.length — absent teams are not squads", () => {
    const rows = validRows().slice(0, 2);
    rows[1]!.placement = 3; // gap at 2, even though coverage is complete
    const issues = validateMapping(rows, 4, NAMES, {
      absentTeamIds: ["t3", "t4"],
    });
    expect(issues.some((i) => i.code === "BAD_PLACEMENTS")).toBe(true);
  });

  it("duplicate-player acknowledgement still works alongside absent coverage", () => {
    const rows = validRows().slice(0, 2);
    rows[1]!.players[0] = { name: rows[0]!.players[0]!.name, kills: 1 };
    const issues = validateMapping(rows, 4, NAMES, {
      absentTeamIds: ["t3", "t4"],
      acknowledgeDuplicatePlayers: true,
    });
    expect(issues.filter((i) => !i.acknowledged)).toEqual([]);
    expect(issues.some((i) => i.code === "DUPLICATE_PLAYER")).toBe(true);
  });

  it("over-coverage (rows + absent > teams) blocks", () => {
    const issues = validateMapping(validRows(), 4, NAMES, {
      absentTeamIds: ["t3"],
    });
    expect(issues.some((i) => i.code === "MISSING_ROWS")).toBe(true);
    expect(issues.some((i) => i.code === "ABSENT_CONFLICT")).toBe(true);
  });

  it("mark/unmark helpers de-duplicate and never mutate", () => {
    const start: string[] = [];
    const marked = markTeamAbsent(start, "t3");
    expect(marked).toEqual(["t3"]);
    expect(markTeamAbsent(marked, "t3")).toEqual(["t3"]);
    expect(unmarkTeamAbsent(marked, "t3")).toEqual([]);
    expect(unmarkTeamAbsent(marked, "nope")).toEqual(["t3"]);
    expect(start).toEqual([]);
    expect(marked).toEqual(["t3"]);
  });
});

describe("sanitizeSquads (untrusted OCR boundary)", () => {
  it("missing squadTag/confidence → coerced, sorted; suggestMappings no longer crashes", () => {
    // Live Gemini reads omit squadTag/confidence (RawSquad declares them,
    // the wire doesn't guarantee them) — normalize(undefined) 500'd the page.
    const raw = JSON.parse(
      '[{"placement":2,"players":[{"name":"A","kills":1}]},{"placement":1,"squadTag":"TF","confidence":"low","players":[{"name":"B","kills":2,"confidence":"low"}]}]',
    ) as RawSquad[];

    const clean = sanitizeSquads(raw);

    expect(clean.map((s) => s.placement)).toEqual([1, 2]);
    expect(clean[0]).toMatchObject({ squadTag: "TF", confidence: "low" });
    expect(clean[1]).toMatchObject({ squadTag: "", confidence: "high" });
    expect(clean[1]?.players).toEqual([{ name: "A", kills: 1 }]);
    expect(() =>
      suggestMappings(clean, [{ id: "t1", name: "TF Squad" }], []),
    ).not.toThrow();
  });

  it("attribution flows through cleaned (positive ints, sorted, deduped); absent when empty/garbage; suggestions unchanged by it", () => {
    const withAttribution = JSON.parse(
      '[{"placement":1,"squadTag":"TF","confidence":"high","sourceScreenshots":[3,1,3,0,-1,2.5,"2"],"players":[{"name":"A","kills":1}]},{"placement":2,"squadTag":"","confidence":"high","sourceScreenshots":[99,0],"players":[{"name":"B","kills":1}]}]',
    ) as RawSquad[];

    const clean = sanitizeSquads(withAttribution);

    expect(clean[0]?.sourceScreenshots).toEqual([1, 3]);
    // Bounded by the upload cap (MAX_IMAGES=14) at this boundary too: 99 is
    // an impossible screenshot number, so the property is absent — a legacy
    // or hand-edited draft can never render "From screenshot 99".
    expect(clean[1]).not.toHaveProperty("sourceScreenshots");
    expect(
      suggestMappings(clean, [{ id: "t1", name: "TF Squad" }], []),
    ).toEqual(
      suggestMappings(
        sanitizeSquads(
          JSON.parse(
            '[{"placement":1,"squadTag":"TF","confidence":"high","players":[{"name":"A","kills":1}]},{"placement":2,"squadTag":"","confidence":"high","players":[{"name":"B","kills":1}]}]',
          ) as RawSquad[],
        ),
        [{ id: "t1", name: "TF Squad" }],
        [],
      ),
    );
  });

  it("empty/garbage attribution sanitizes to an absent property, never []", () => {
    const raw = JSON.parse(
      '[{"placement":1,"squadTag":"","confidence":"high","sourceScreenshots":["x",0,null],"players":[{"name":"A","kills":1}]}]',
    ) as RawSquad[];
    const clean = sanitizeSquads(raw);
    expect(clean[0]).not.toHaveProperty("sourceScreenshots");
  });
});

describe("validateMapping — guest squads (Phase 2 remainder)", () => {
  const NAMES = new Map([
    ["t1", "Alpha"],
    ["t2", "Beta"],
    ["t3", "Gamma"],
    ["t4", "Delta"],
  ]);

  function guestRow(placement: number, teamId: string | null): SquadRowDraft {
    return { ...row(placement, teamId), isGuest: true };
  }

  it("a guest row still needs a team (UNMAPPED blocks exactly like a normal row)", () => {
    const rows = [row(1, "t1"), guestRow(2, null), row(3, "t3"), row(4, "t4")];
    const issues = validateMapping(rows, 4, NAMES);
    expect(issues.some((i) => i.code === "UNMAPPED")).toBe(true);
  });

  it("a guest row counts toward coverage: guest + absent others can complete the lobby", () => {
    const rows = [guestRow(1, "t1"), row(2, "t2")];
    expect(
      validateMapping(rows, 4, NAMES, { absentTeamIds: ["t3", "t4"] }),
    ).toEqual([]);
  });

  it("guest + absent for the same team blocks with ONE guest-specific ABSENT_CONFLICT", () => {
    const rows = [guestRow(1, "t1"), row(2, "t2")];
    const issues = validateMapping(rows, 4, NAMES, {
      absentTeamIds: ["t1", "t3"],
    });
    const conflicts = issues.filter((i) => i.code === "ABSENT_CONFLICT");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.message).toContain("Alpha");
    expect(conflicts[0]?.message).toContain("guest");
    expect(issues.filter((i) => !i.acknowledged).length).toBeGreaterThan(0);
  });

  it("guest rows still count toward team uniqueness (duplicate team blocks)", () => {
    const rows = [guestRow(1, "t1"), row(2, "t1"), row(3, "t3"), row(4, "t4")];
    const issues = validateMapping(rows, 4, NAMES);
    expect(issues.some((i) => i.code === "DUPLICATE_TEAM")).toBe(true);
  });

  it("guest rows still count toward placement continuity (a gap blocks)", () => {
    const rows = [guestRow(1, "t1"), row(2, "t2"), row(4, "t4")];
    const issues = validateMapping(rows, 4, NAMES, {
      absentTeamIds: ["t3"],
    });
    expect(issues.some((i) => i.code === "BAD_PLACEMENTS")).toBe(true);
  });

  it("a player shared between a guest row and a real row is NOT a duplicate-player conflict", () => {
    const rows = validRows();
    rows[0] = guestRow(1, "t1");
    rows[1]!.players[0] = { name: rows[0]!.players[0]!.name, kills: 1 };
    const issues = validateMapping(rows, 4, NAMES);
    expect(issues.some((i) => i.code === "DUPLICATE_PLAYER")).toBe(false);
  });

  it("isGuest only counts when literally true (truthy junk from the wire is a normal row)", () => {
    const rows = validRows();
    rows[0] = { ...rows[0]!, isGuest: "yes" as unknown as boolean };
    expect(validateMapping(rows, 4, NAMES)).toEqual([]);
    // ...including for the guest/absent rule: "yes" + absent is the plain
    // both-mapped-and-absent conflict, not the guest message.
    const issues = validateMapping(rows.slice(0, 2), 4, NAMES, {
      absentTeamIds: ["t1", "t3"],
    });
    const conflict = issues.find((i) => i.code === "ABSENT_CONFLICT");
    expect(conflict?.message).toContain("both mapped");
    expect(conflict?.message).not.toContain("guest squad (placement");
  });
});

describe("shouldResize (upload downscale gate)", () => {
  it("small WhatsApp shot (≤1600px, ≤500KB) → false (no re-compress)", () => {
    expect(shouldResize(1600, 900, 68 * 1024)).toBe(false);
    expect(shouldResize(800, 600, 500 * 1024)).toBe(false);
  });

  it("long edge over 1600px → true", () => {
    expect(shouldResize(1601, 900, 100 * 1024)).toBe(true);
    expect(shouldResize(900, 4000, 100 * 1024)).toBe(true);
  });

  it("small dimensions but over 500KB → true", () => {
    expect(shouldResize(1200, 800, 500 * 1024 + 1)).toBe(true);
  });
});

describe("parseOcrFormData total payload guard (C5.3 §2.6)", () => {
  function bigJpeg(name: string, bytes: number): File {
    const data = new Uint8Array(bytes);
    // Phase C's dimension backstop needs a real SOF0 header; the rest stays
    // zero-filled so the payload-size assertions are unchanged.
    data.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x07, 0x80, 0x04, 0x38]);
    return new File([data], name, { type: "image/jpeg" });
  }

  it("5 × 4.2MB (21MB total, each file legal) → BAD_REQUEST", async () => {
    const form = new FormData();
    form.set("sessionId", "s1");
    form.set("matchNo", "1");
    for (let i = 0; i < 5; i++) {
      form.append("images", bigJpeg(`s${i}.jpg`, Math.floor(4.2 * 1024 * 1024)));
    }

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/exceeds 20MB/);
  });

  it("4 × 4.2MB (16.8MB total) → passes the total guard", async () => {
    const form = new FormData();
    form.set("sessionId", "s1");
    form.set("matchNo", "1");
    for (let i = 0; i < 4; i++) {
      form.append("images", bigJpeg(`s${i}.jpg`, Math.floor(4.2 * 1024 * 1024)));
    }

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(true);
  });
});
