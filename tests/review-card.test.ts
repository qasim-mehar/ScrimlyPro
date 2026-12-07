import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

import { confirmMatchAction } from "@/app/sessions/[id]/matches/[matchNo]/actions";
import { ReviewForm, type ReviewSquad } from "@/components/matches/ReviewForm";
import type { ReadWarning } from "@/lib/db/schema";
import {
  buildReviewCard,
  initialReviewCardState,
  reviewCardReducer,
  type ReviewCardAction,
  type ReviewCardState,
} from "@/lib/matches/review-card";

const TEAMS4 = [
  { id: "t1", name: "Alpha" },
  { id: "t2", name: "Bravo" },
  { id: "t3", name: "Charlie" },
  { id: "t4", name: "Delta" },
];

function squad(
  placement: number,
  tag: string,
  players: Array<[string, number]>,
): ReviewSquad {
  return {
    placement,
    squadTag: tag,
    confidence: "high",
    players: players.map(([name, kills]) => ({ name, kills })),
  };
}

function cleanSquads(count: number): ReviewSquad[] {
  return Array.from({ length: count }, (_, i) =>
    squad(i + 1, `TAG${i + 1}`, [[`Player${i + 1}`, 0]]),
  );
}

function suggestionsFor(count: number, matched: number) {
  return Array.from({ length: count }, (_, i) =>
    i < matched
      ? { teamId: `t${i + 1}`, tier: "strong" as const }
      : { teamId: null, tier: "none" as const },
  );
}

function baseState(): ReviewCardState {
  return { ...initialReviewCardState, typedNamesByRowKey: {} };
}

describe("reviewCardReducer", () => {
  it("typing three names, then a REFUSED fix: names survive, busy resets, error surfaces", () => {
    let state = baseState();
    state = reviewCardReducer(state, {
      type: "type-name",
      rowKey: "sq-16",
      value: "Nova",
    });
    state = reviewCardReducer(state, {
      type: "type-name",
      rowKey: "sq-17",
      value: "Wildcard",
    });
    state = reviewCardReducer(state, {
      type: "type-name",
      rowKey: "sq-18",
      value: "Last Chance",
    });
    expect(state.typedNamesByRowKey).toEqual({
      "sq-16": "Nova",
      "sq-17": "Wildcard",
      "sq-18": "Last Chance",
    });

    state = reviewCardReducer(state, { type: "fix-started" });
    expect(state.fixBusy).toBe(true);
    expect(state.fixError).toBeNull();

    state = reviewCardReducer(state, {
      type: "fix-failed",
      message: "A team named \"Nova\" is already registered.",
    });
    expect(state.fixBusy).toBe(false);
    expect(state.fixError).toContain("already registered");
    expect(state.typedNamesByRowKey).toEqual({
      "sq-16": "Nova",
      "sq-17": "Wildcard",
      "sq-18": "Last Chance",
    });
  });

  it("thrown action path: fix-failed + fix-busy-reset always lands busy=false with names intact", () => {
    let state: ReviewCardState = {
      ...baseState(),
      typedNamesByRowKey: { "5": "A", "6": "B", "7": "C" },
      fixBusy: true,
    };
    state = reviewCardReducer(state, {
      type: "fix-failed",
      message: "Couldn't reach the server.",
    });
    state = reviewCardReducer(state, { type: "fix-busy-reset" });
    expect(state.fixBusy).toBe(false);
    expect(state.fixError).toContain("Couldn't reach");
    expect(state.typedNamesByRowKey).toEqual({ "5": "A", "6": "B", "7": "C" });
  });

  it("successful fix: busy clears, error clears, names kept until refresh remounts", () => {
    let state: ReviewCardState = {
      ...baseState(),
      typedNamesByRowKey: { "5": "A" },
      fixBusy: true,
      fixError: "old error",
    };
    state = reviewCardReducer(state, { type: "fix-succeeded" });
    expect(state).toMatchObject({ fixBusy: false, fixError: null });
    expect(state.typedNamesByRowKey).toEqual({ "5": "A" });
  });

  it("acknowledgement records the conflicts key it was given for", () => {
    let state = baseState();
    state = reviewCardReducer(state, {
      type: "set-acknowledge-duplicate-players",
      value: true,
      conflictsKey: "player1|t1,t2",
    });
    expect(state.acknowledgeDuplicatePlayers).toBe(true);
    expect(state.acknowledgedForKey).toBe("player1|t1,t2");

    state = reviewCardReducer(state, {
      type: "set-acknowledge-duplicate-players",
      value: false,
      conflictsKey: "player1|t1,t2",
    });
    expect(state.acknowledgeDuplicatePlayers).toBe(false);
    expect(state.acknowledgedForKey).toBeNull();
  });

  it("reducer is pure: input state is not mutated", () => {
    const before: ReviewCardState = {
      typedNamesByRowKey: { "5": "X" },
      fixBusy: false,
      fixError: null,
      acknowledgeDuplicatePlayers: false,
      acknowledgedForKey: null,
    };
    const snapshot = JSON.stringify(before);
    const actions: ReviewCardAction[] = [
      { type: "type-name", rowKey: "r5", value: "Y" },
      { type: "fix-started" },
      { type: "fix-failed", message: "no" },
      { type: "fix-busy-reset" },
      { type: "fix-succeeded" },
      { type: "set-acknowledge-duplicate-players", value: true, conflictsKey: "k" },
    ];
    for (const action of actions) reviewCardReducer(before, action);
    expect(JSON.stringify(before)).toBe(snapshot);
  });
});

describe("buildReviewCard model", () => {
  it("clean more-read → fix-session primary, prefilled names, confident labels", () => {
    const squads = cleanSquads(5);
    const model = buildReviewCard({
      squads,
      teams: TEAMS4,
      suggestions: suggestionsFor(5, 4),
      state: baseState(),
    });

    expect(model.visible).toBe(true);
    expect(model.recommendation).toBe("fix-session");
    expect(model.primaryAction).toBe("fix-session");
    expect(model.canFixSession).toBe(true);
    expect(model.fixLabelsConfident).toBe(true);
    expect(model.displayNames).toEqual(["TAG5"]);
    expect(model.evidenceLines.join(" ")).toContain("run cleanly 1..5");
  });

  it("more-read with few matches → replace-pictures primary BUT fix-session still offered", () => {
    const squads = cleanSquads(5);
    const model = buildReviewCard({
      squads,
      teams: TEAMS4,
      suggestions: suggestionsFor(5, 1),
      state: baseState(),
    });

    expect(model.recommendation).toBe("replace-pictures");
    expect(model.primaryAction).toBe("replace-pictures");
    expect(model.canFixSession).toBe(true);
    expect(model.fixSessionOffered).toBe(true);
    expect(model.fixLabelsConfident).toBe(false);
  });

  it("duplicate-squad evidence → fix-read primary and fix-session NOT offered", () => {
    const squads = cleanSquads(4);
    squads[1] = squad(2, "TAG1", [
      ["Player1", 3],
      ["ExtraTwo", 2],
    ]);
    squads[0] = squad(1, "TAG1", [
      ["Player1", 3],
      ["ExtraOne", 2],
    ]);
    const model = buildReviewCard({
      squads,
      teams: TEAMS4,
      suggestions: suggestionsFor(4, 4),
      state: baseState(),
    });

    expect(model.visible).toBe(true);
    expect(model.recommendation).toBe("fix-read");
    expect(model.primaryAction).toBe("fix-rows");
    expect(model.canFixSession).toBe(false);
    expect(model.duplicateSquads.length).toBeGreaterThan(0);
    expect(model.evidenceLines.join(" ")).toMatch(/duplicate/i);
  });

  it("fewer-teams → add-row primary", () => {
    const squads = cleanSquads(3);
    const model = buildReviewCard({
      squads,
      teams: TEAMS4,
      suggestions: suggestionsFor(3, 3),
      state: baseState(),
    });

    expect(model.visible).toBe(true);
    expect(model.recommendation).toBe("add-rows-or-screenshots");
    expect(model.primaryAction).toBe("add-row");
  });

  it("equal clean counts → no card", () => {
    const model = buildReviewCard({
      squads: cleanSquads(4),
      teams: TEAMS4,
      suggestions: suggestionsFor(4, 4),
      state: baseState(),
    });
    expect(model.visible).toBe(false);
  });

  it("zero-row manual draft → no card", () => {
    const model = buildReviewCard({
      squads: [],
      teams: TEAMS4,
      suggestions: [],
      state: baseState(),
    });
    expect(model.visible).toBe(false);
  });

  it("typed names win over prefill per squad; untouched fields keep prefill (no baking)", () => {
    const squads = cleanSquads(6).map((s) => ({
      ...s,
      rowKey: `k${s.placement}`,
    }));
    // Organizer types only in the placement-6 field (index 1).
    const afterTyping = reviewCardReducer(baseState(), {
      type: "type-name",
      rowKey: "k6",
      value: "TypedSix",
    });
    const model = buildReviewCard({
      squads,
      teams: TEAMS4,
      suggestions: suggestionsFor(6, 4),
      state: afterTyping,
    });
    expect(model.displayNames).toEqual(["TAG5", "TypedSix"]);
    expect(model.fixNamesIncomplete).toBe(false);
  });

  it("typed names follow their SQUAD across a delete/merge renumbering (never reattach to another squad)", () => {
    // 6 squads vs 4 teams; organizer types names for the squads read at
    // placements 5 and 6 (rowKeys k5/k6).
    const squads = cleanSquads(6).map((s) => ({
      ...s,
      rowKey: `k${s.placement}`,
    }));
    let state = reviewCardReducer(baseState(), {
      type: "type-name",
      rowKey: "k5",
      value: "TypedFive",
    });
    state = reviewCardReducer(state, {
      type: "type-name",
      rowKey: "k6",
      value: "TypedSix",
    });

    // Ghost row k1 is deleted: survivors renumber 1..5 (k5→4, k6→5) and
    // the lobby is now 5 squads vs 4 teams — one extra only. The typed
    // name for k6 must still show for k6's squad (now the LAST extra) and
    // k5's typed name must not silently move onto k6's slot.
    const afterDelete = squads
      .filter((s) => s.rowKey !== "k1")
      .map((s, i) => ({ ...s, placement: i + 1 }));
    const model = buildReviewCard({
      squads: afterDelete,
      teams: TEAMS4,
      suggestions: suggestionsFor(5, 4),
      state,
    });
    // Unknown-placement evidence now points at k6 (placement 5): its
    // typed name is the one displayed, attached to ITS squad.
    expect(model.displayNames).toEqual(["TypedSix"]);
  });

  it("ack key is pairing-aware: swapping placement↔team assignments invalidates it", () => {
    const squads = cleanSquads(4).map((s, i) => ({
      ...s,
      teamId: `t${i + 1}`,
      players: i === 1 ? [{ name: "Player1", kills: 0 }] : s.players,
    }));
    const acked = buildReviewCard({
      squads,
      teams: TEAMS4,
      suggestions: suggestionsFor(4, 4),
      state: baseState(),
    });
    const stateAfterAck = reviewCardReducer(baseState(), {
      type: "set-acknowledge-duplicate-players",
      value: true,
      conflictsKey: acked.duplicatePlayerKey,
    });
    expect(
      buildReviewCard({
        squads,
        teams: TEAMS4,
        suggestions: suggestionsFor(4, 4),
        state: stateAfterAck,
      }).effectiveAcknowledgeDuplicatePlayers,
    ).toBe(true);

    const swapped = squads.map((s) =>
      s.placement === 1
        ? { ...s, teamId: "t2" }
        : s.placement === 2
          ? { ...s, teamId: "t1" }
          : s,
    );
    const afterSwap = buildReviewCard({
      squads: swapped,
      teams: TEAMS4,
      suggestions: suggestionsFor(4, 4),
      state: stateAfterAck,
    });
    expect(afterSwap.duplicatePlayerKey).not.toBe(acked.duplicatePlayerKey);
    expect(afterSwap.effectiveAcknowledgeDuplicatePlayers).toBe(false);
  });

  it("duplicate-player conflicts come from current team selections; ack key gates effectiveness", () => {
    const squads = cleanSquads(4).map((s, i) => ({
      ...s,
      teamId: `t${i + 1}`,
      players:
        i === 1 ? [{ name: "Player1", kills: 0 }] : s.players,
    }));
    const unacked = buildReviewCard({
      squads,
      teams: TEAMS4,
      suggestions: suggestionsFor(4, 4),
      state: baseState(),
    });
    expect(unacked.duplicatePlayerConflicts).toHaveLength(1);
    expect(unacked.showDuplicatePlayerAcknowledge).toBe(true);
    expect(unacked.effectiveAcknowledgeDuplicatePlayers).toBe(false);

    const acked = buildReviewCard({
      squads,
      teams: TEAMS4,
      suggestions: suggestionsFor(4, 4),
      state: {
        ...baseState(),
        acknowledgeDuplicatePlayers: true,
        acknowledgedForKey: unacked.duplicatePlayerKey,
      },
    });
    expect(acked.effectiveAcknowledgeDuplicatePlayers).toBe(true);
  });
});

describe("buildReviewCard — absent coverage counts", () => {
  it("absent marks completing a fewer-read suppress the add-row card; counts are distinct + registered only", () => {
    const model = buildReviewCard({
      squads: cleanSquads(3),
      teams: TEAMS4,
      suggestions: suggestionsFor(3, 3),
      state: baseState(),
      absentTeamIds: ["t4", "t4", "not-a-team"],
    });
    expect(model.absentCount).toBe(1);
    expect(model.coveredCount).toBe(4);
    expect(model.recommendation).toBe("add-rows-or-screenshots");
    expect(model.visible).toBe(false);
  });

  it("without absent marks the fewer-read card still shows", () => {
    const model = buildReviewCard({
      squads: cleanSquads(3),
      teams: TEAMS4,
      suggestions: suggestionsFor(3, 3),
      state: baseState(),
    });
    expect(model.absentCount).toBe(0);
    expect(model.coveredCount).toBe(3);
    expect(model.visible).toBe(true);
  });

  it("absent marks never suppress a replace-pictures verdict", () => {
    const model = buildReviewCard({
      squads: cleanSquads(3),
      teams: TEAMS4,
      suggestions: suggestionsFor(3, 0),
      state: baseState(),
      absentTeamIds: ["t4"],
    });
    expect(model.recommendation).toBe("replace-pictures");
    expect(model.visible).toBe(true);
  });
});

describe("ReviewForm SSR initial states", () => {
  function renderCard(opts: {
    squads: ReviewSquad[];
    suggestions: Array<{ teamId: string | null; tier: "strong" | "weak" | "none" }>;
    initialAbsentTeamIds?: string[];
    initialReadWarnings?: ReadWarning[];
    initialGuestPlacements?: number[];
  }): string {
    return renderToStaticMarkup(
      h(ReviewForm, {
        sessionId: "s1",
        matchNo: 1,
        teamCount: 4,
        teams: TEAMS4,
        initialSquads: opts.squads,
        suggestions: opts.suggestions,
        initialAbsentTeamIds: opts.initialAbsentTeamIds ?? [],
        initialReadWarnings: opts.initialReadWarnings ?? [],
        initialGuestPlacements: opts.initialGuestPlacements ?? [],
      }),
    );
  }

  it("more-teams: fix-session card with name field and primary button", () => {
    const html = renderCard({
      squads: cleanSquads(5),
      suggestions: suggestionsFor(5, 4),
    });
    expect(html).toContain("team-count-diagnosis-title");
    expect(html).toContain("found 5 squads");
    expect(html).toContain("Fix this session to 5 teams");
    expect(html).toContain("New team name for placement 5 squad");
    expect(html).toContain('value="TAG5"');
  });

  it("fewer-teams: card offers adding the missing row", () => {
    const html = renderCard({
      squads: cleanSquads(3),
      suggestions: suggestionsFor(3, 3),
    });
    expect(html).toContain("team-count-diagnosis-title");
    expect(html).toContain("Only 3 of 4 squads were read");
    expect(html).toContain("Add missing squad row");
  });

  it("duplicate-squad warning: equal counts but a duplicated read still shows the card", () => {
    const squads = cleanSquads(4);
    squads[0] = squad(1, "TAG1", [
      ["Player1", 3],
      ["ExtraOne", 2],
    ]);
    squads[1] = squad(2, "TAG1", [
      ["Player1", 3],
      ["ExtraTwo", 2],
    ]);
    const html = renderCard({ squads, suggestions: suggestionsFor(4, 4) });
    expect(html).toContain("team-count-diagnosis-title");
    expect(html).toMatch(/duplicate/i);
  });

  it("duplicate-player: acknowledgement checkbox lists the conflict", () => {
    const squads = cleanSquads(4);
    squads[1] = squad(2, "TAG2", [["Player1", 0]]);
    const html = renderCard({ squads, suggestions: suggestionsFor(4, 4) });
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("Player1");
    expect(html).toMatch(/more than one team/i);
  });

  it("equal clean counts: no decision card", () => {
    const html = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
    });
    expect(html).not.toContain("team-count-diagnosis-title");
    expect(html).not.toContain("Fix this session to");
  });

  it("absent marks: stored absent team renders with Undo; unmapped teams offer Mark absent; summary counts it", () => {
    // 4 squads/read, t4 stored absent after a confirm+unlock; suggestions
    // preselect t1..t3 strongly and leave the 4th squad unmapped so the
    // both-mapped-and-absent state never renders as a preselect.
    const html = renderCard({
      squads: cleanSquads(3),
      suggestions: suggestionsFor(3, 3),
      initialAbsentTeamIds: ["t4"],
    });
    expect(html).toContain("Teams that did not play");
    expect(html).toContain("Delta");
    expect(html).toContain("Did not play");
    expect(html).toContain("Undo absent mark for Delta");
    expect(html).toContain("1 team marked absent (did not play)");
    // The fewer-read amber banner is covered now (3 rows + 1 absent = 4).
    expect(html).not.toContain("Only 3 of 4 squads were read");
  });

  it("absent section lists only unmapped teams as markable", () => {
    const html = renderCard({
      squads: cleanSquads(2),
      suggestions: suggestionsFor(2, 2),
      initialAbsentTeamIds: [],
    });
    // t1/t2 preselected (mapped) — not markable; t3/t4 are.
    expect(html).toContain("Mark Charlie absent");
    expect(html).toContain("Mark Delta absent");
    expect(html).not.toContain("Mark Alpha absent");
  });

  it("stored absent team is never preselected onto its suggested squad (preselect suppression)", () => {
    // All four squads strongly suggest t1..t4, but t4 is stored absent:
    // the placement-4 row must render UNMAPPED (Needs a team), not
    // preselected to t4 — and no both-mapped-and-absent conflict appears.
    const html = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
      initialAbsentTeamIds: ["t4"],
    });
    expect(html).toContain("Needs a team");
    expect(html).not.toContain("both mapped");
    expect(html).toContain("Undo absent mark for Delta");
  });

  it("zero rows + every team absent: signpost offers the add-row remedy instead of hiding it", () => {
    const html = renderCard({
      squads: [],
      suggestions: [],
      initialAbsentTeamIds: ["t1", "t2", "t3", "t4"],
    });
    expect(html).toContain("No squad rows left");
    expect(html).toContain("at least one squad must remain");
    expect(html).toContain("Add squad row");
  });

  it("row escape hatches render: per-row Delete with labels and the merge-mode toggle", () => {
    const html = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
    });
    expect(html).toContain("Merge two rows");
    expect(html).toContain('aria-label="Delete placement 1 squad"');
    expect(html).toContain('aria-label="Delete placement 4 squad"');
    expect(html).toContain(">Delete<");
    // Merge checkboxes exist only inside merge mode (off initially).
    expect(html).not.toContain("for merging");
  });

  it("zero-row manual draft: no decision card (add-row path only)", () => {
    const html = renderCard({ squads: [], suggestions: [] });
    expect(html).not.toContain("team-count-diagnosis-title");
    expect(html).toContain("Add squad row");
  });

  it("attribution: a squad read from screenshots 2 and 3 shows 'From screenshot 2, 3'; unattributed squads show nothing", () => {
    const squads = cleanSquads(4);
    squads[1]!.sourceScreenshots = [2, 3];
    const html = renderCard({ squads, suggestions: suggestionsFor(4, 4) });
    expect(html).toContain("From screenshot 2, 3");
    // Exactly one attribution line (placement 2's row only).
    expect(html.split("From screenshot").length - 1).toBe(1);
  });

  it("guest toggle renders per row with its visible standings label (unticked by default)", () => {
    const html = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
    });
    expect(html.split("Guest squad — doesn").length - 1).toBe(4);
    expect(html).toContain(
      'aria-label="Guest squad for placement 1"',
    );
    expect(html).toContain('aria-label="Guest squad for placement 4"');
  });

  it("consensus disagreement renders the diff summary as a warning (survives via the persisted prop)", () => {
    const html = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
      initialReadWarnings: [
        {
          code: "CONSENSUS_DISAGREEMENT",
          summary: "placement 4: 3 vs 4 players; placement 7 kills 8 vs 10",
        },
      ],
    });
    expect(html).toContain("Double-check: the second AI read disagreed");
    expect(html).toContain("placement 4: 3 vs 4 players");
    expect(html).toContain("placement 7 kills 8 vs 10");
    expect(html).toContain("nothing");
    expect(html).toContain("was merged");
  });

  it("structured consensus details render a compact first-vs-second table with the omitted count (legacy summary paragraph replaced)", () => {
    const html = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
      initialReadWarnings: [
        {
          code: "CONSENSUS_DISAGREEMENT",
          summary: "placement 4: 3 vs 4 players; placement 7 kills 8 vs 10",
          differences: [
            { placement: 4, what: "players", first: "3", second: "4" },
            { placement: 7, what: "squad kill total", first: "8", second: "10" },
          ],
          omitted: 2,
        },
      ],
    });
    expect(html).toContain("Double-check: the second AI read disagreed");
    expect(html).toContain("<table");
    expect(html).toContain("Placement");
    expect(html).toContain("What");
    expect(html).toContain("First read");
    expect(html).toContain("Second read");
    expect(html).toContain("squad kill total");
    expect(html).toContain(">8<");
    expect(html).toContain(">10<");
    expect(html).toContain("+2 more differences");
    // The guidance sentence survives alongside the table.
    expect(html).toContain("nothing was merged");
  });

  it("stored guest placements reload ticked after unlock-reopen (placement 2 checked, others not)", () => {
    const html = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
      initialGuestPlacements: [2],
    });
    const idx2 = html.indexOf('aria-label="Guest squad for placement 2"');
    const idx1 = html.indexOf('aria-label="Guest squad for placement 1"');
    expect(idx2).toBeGreaterThan(-1);
    expect(idx1).toBeGreaterThan(-1);
    // React SSR renders checked="" right after the aria-label on the same
    // input. Placement 1's segment runs up to placement 2's input, so a
    // "checked" appearing there could only belong to placement 1's tick.
    expect(html.slice(idx2, idx2 + 160)).toContain("checked");
    expect(html.slice(idx1, idx2)).not.toContain("checked");
  });

  it("guest-shared player name: the card shows NO duplicate acknowledgment (server excludes guest rows from conflicts)", () => {
    const squads = cleanSquads(4);
    squads[0]!.players = [{ name: "SharedPlayer", kills: 1 }];
    squads[1]!.players = [{ name: "SharedPlayer", kills: 2 }];
    const model = buildReviewCard({
      squads: squads.map((s, i) => ({
        placement: s.placement,
        squadTag: s.squadTag,
        players: s.players,
        teamId: `t${i + 1}`,
        ...(i === 0 ? { isGuest: true } : {}),
      })),
      teams: TEAMS4,
      suggestions: suggestionsFor(4, 4),
      absentTeamIds: [],
      state: baseState(),
    });
    expect(model.duplicatePlayerConflicts).toEqual([]);
    expect(model.showDuplicatePlayerAcknowledge).toBe(false);

    // And through the real form wiring (row.isGuest forwarded into the card):
    // no acknowledgement section is rendered for the guest-shared name.
    const html = renderCard({
      squads,
      suggestions: suggestionsFor(4, 4),
      initialGuestPlacements: [1],
    });
    expect(html).not.toContain("appears on more than one team");

    // Control: the identical shape WITHOUT the guest tick is a real conflict.
    const competitive = buildReviewCard({
      squads: squads.map((s, i) => ({
        placement: s.placement,
        squadTag: s.squadTag,
        players: s.players,
        teamId: `t${i + 1}`,
      })),
      teams: TEAMS4,
      suggestions: suggestionsFor(4, 4),
      absentTeamIds: [],
      state: baseState(),
    });
    expect(competitive.duplicatePlayerConflicts).toHaveLength(1);
    expect(competitive.showDuplicatePlayerAcknowledge).toBe(true);
  });

  it("consensus agreed renders as a calm confirmation, unavailable as a not-double-checked note", () => {
    const agreed = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
      initialReadWarnings: [{ code: "CONSENSUS_AGREED" }],
    });
    expect(agreed).toContain("second AI read agreed with this one");

    const unavailable = renderCard({
      squads: cleanSquads(4),
      suggestions: suggestionsFor(4, 4),
      initialReadWarnings: [{ code: "CONSENSUS_UNAVAILABLE" }],
    });
    expect(unavailable).toContain("wasn");
    expect(unavailable).toContain("double-checked");
  });
});

describe("confirmMatchAction absent-list shape check", () => {
  it("a non-string absent id is refused before any auth/DB work", async () => {
    const result = await confirmMatchAction(
      "s1",
      1,
      [],
      undefined,
      undefined,
      ["t1", 42] as unknown as string[],
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/absent-teams list is invalid/);
  });

  it("a non-array absent list is refused the same way", async () => {
    const result = await confirmMatchAction(
      "s1",
      1,
      [],
      undefined,
      undefined,
      "t1" as unknown as string[],
    );
    expect(result.ok).toBe(false);
  });
});
