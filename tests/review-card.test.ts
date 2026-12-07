import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

import { ReviewForm, type ReviewSquad } from "@/components/matches/ReviewForm";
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
  return { ...initialReviewCardState, typedNamesByPlacement: {} };
}

describe("reviewCardReducer", () => {
  it("typing three names, then a REFUSED fix: names survive, busy resets, error surfaces", () => {
    let state = baseState();
    state = reviewCardReducer(state, {
      type: "type-name",
      placement: 17,
      value: "Nova",
    });
    state = reviewCardReducer(state, {
      type: "type-name",
      placement: 18,
      value: "Wildcard",
    });
    state = reviewCardReducer(state, {
      type: "type-name",
      placement: 19,
      value: "Last Chance",
    });
    expect(state.typedNamesByPlacement).toEqual({
      "17": "Nova",
      "18": "Wildcard",
      "19": "Last Chance",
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
    expect(state.typedNamesByPlacement).toEqual({
      "17": "Nova",
      "18": "Wildcard",
      "19": "Last Chance",
    });
  });

  it("thrown action path: fix-failed + fix-busy-reset always lands busy=false with names intact", () => {
    let state: ReviewCardState = {
      ...baseState(),
      typedNamesByPlacement: { "5": "A", "6": "B", "7": "C" },
      fixBusy: true,
    };
    state = reviewCardReducer(state, {
      type: "fix-failed",
      message: "Couldn't reach the server.",
    });
    state = reviewCardReducer(state, { type: "fix-busy-reset" });
    expect(state.fixBusy).toBe(false);
    expect(state.fixError).toContain("Couldn't reach");
    expect(state.typedNamesByPlacement).toEqual({ "5": "A", "6": "B", "7": "C" });
  });

  it("successful fix: busy clears, error clears, names kept until refresh remounts", () => {
    let state: ReviewCardState = {
      ...baseState(),
      typedNamesByPlacement: { "5": "A" },
      fixBusy: true,
      fixError: "old error",
    };
    state = reviewCardReducer(state, { type: "fix-succeeded" });
    expect(state).toMatchObject({ fixBusy: false, fixError: null });
    expect(state.typedNamesByPlacement).toEqual({ "5": "A" });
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
      typedNamesByPlacement: { "5": "X" },
      fixBusy: false,
      fixError: null,
      acknowledgeDuplicatePlayers: false,
      acknowledgedForKey: null,
    };
    const snapshot = JSON.stringify(before);
    const actions: ReviewCardAction[] = [
      { type: "type-name", placement: 5, value: "Y" },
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

  it("typed names win over prefill per placement; untouched fields keep prefill (no baking)", () => {
    const squads = cleanSquads(6);
    // Organizer types only in the placement-6 field (index 1).
    const afterTyping = reviewCardReducer(baseState(), {
      type: "type-name",
      placement: 6,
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

describe("ReviewForm SSR initial states", () => {
  function renderCard(opts: {
    squads: ReviewSquad[];
    suggestions: Array<{ teamId: string | null; tier: "strong" | "weak" | "none" }>;
  }): string {
    return renderToStaticMarkup(
      h(ReviewForm, {
        sessionId: "s1",
        matchNo: 1,
        teamCount: 4,
        teams: TEAMS4,
        initialSquads: opts.squads,
        suggestions: opts.suggestions,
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

  it("zero-row manual draft: no decision card (add-row path only)", () => {
    const html = renderCard({ squads: [], suggestions: [] });
    expect(html).not.toContain("team-count-diagnosis-title");
    expect(html).toContain("Add squad row");
  });
});
