/**
 * Review decision-card model + state (pure — no DOM, DB, env, Date, or
 * randomness). Extracted from components/matches/ReviewForm.tsx so the
 * card's state transitions are unit-testable without a browser:
 *
 *   - typed new-team names survive a refused fix (the server refusal is
 *     shown, the inputs keep what the organizer typed);
 *   - busy ALWAYS resets (started → settled/failed/busy-reset), so a thrown
 *     action can never latch the card disabled;
 *   - recommendation ranking mirrors the diagnosis, while the fix-session
 *     affordance stays offered on every structurally clean more-read;
 *   - the duplicate-player acknowledgement is KEYED to the exact conflict
 *     set it was given for: editing rows into a NEW conflict invalidates
 *     the acknowledgement until the organizer checks again (the server
 *     re-derives conflicts from the submitted rows regardless).
 *
 * The component owns rows/selection state and the actual server calls; it
 * dispatches into this reducer and renders buildReviewCard's model.
 */

import {
  duplicatePlayerConflictsKey,
  findDuplicatePlayerConflicts,
  type DuplicatePlayerConflict,
  type SquadRowDraft,
} from "./mapping";
import {
  diagnoseTeamCount,
  type TeamCountDiagnosis,
  type TeamCountRecommendation,
} from "./team-count-diagnosis";
import type { DuplicateSquadPair } from "./duplicate-squads";
import type { SuggestionTier } from "@/lib/matching/suggest";

export type ReviewCardState = {
  /**
   * Organizer-typed new-team names keyed by the stable ROW KEY of the
   * squad they were typed for — deliberately NOT by placement, because
   * delete/merge renumber placements 1..N and a placement-keyed name
   * would silently reattach to a different squad (or vanish).
   * Prefill is never baked in as "typed".
   */
  typedNamesByRowKey: Record<string, string>;
  fixBusy: boolean;
  fixError: string | null;
  acknowledgeDuplicatePlayers: boolean;
  /** Duplicate-conflict key the acknowledgement was given for, or null. */
  acknowledgedForKey: string | null;
};

export const initialReviewCardState: ReviewCardState = {
  typedNamesByRowKey: {},
  fixBusy: false,
  fixError: null,
  acknowledgeDuplicatePlayers: false,
  acknowledgedForKey: null,
};

export type ReviewCardAction =
  | { type: "type-name"; rowKey: string; value: string }
  | { type: "fix-started" }
  | { type: "fix-succeeded" }
  | { type: "fix-failed"; message: string }
  | { type: "fix-busy-reset" }
  | {
      type: "set-acknowledge-duplicate-players";
      value: boolean;
      conflictsKey: string;
    };

export function reviewCardReducer(
  state: ReviewCardState,
  action: ReviewCardAction,
): ReviewCardState {
  switch (action.type) {
    case "type-name":
      return {
        ...state,
        typedNamesByRowKey: {
          ...state.typedNamesByRowKey,
          [action.rowKey]: action.value,
        },
      };
    case "fix-started":
      return { ...state, fixBusy: true, fixError: null };
    case "fix-succeeded":
      return { ...state, fixBusy: false, fixError: null };
    case "fix-failed":
      // Names are deliberately untouched: a refusal must never discard
      // what the organizer typed.
      return { ...state, fixBusy: false, fixError: action.message };
    case "fix-busy-reset":
      return { ...state, fixBusy: false };
    case "set-acknowledge-duplicate-players":
      return {
        ...state,
        acknowledgeDuplicatePlayers: action.value,
        acknowledgedForKey: action.value ? action.conflictsKey : null,
      };
  }
}

export type ReviewCardSquad = {
  placement: number;
  /**
   * The form's stable row key, when the caller has one. Typed fix-session
   * names key on it so they follow their squad across renumbering.
   * Squads without a rowKey fall back to placement-keyed typed names.
   */
  rowKey?: string;
  squadTag?: string;
  /** Kills are part of the duplicate-squad evidence contract — declare them. */
  players: ReadonlyArray<{ name: string; kills?: number }>;
  /** Current dropdown selection (duplicate-player conflicts need it). */
  teamId?: string | null;
  /**
   * Guest tick (mechanical pass-through of the form's per-row flag):
   * guest rows are excluded from duplicate-player conflicts, matching
   * findDuplicatePlayerConflicts on the server.
   */
  isGuest?: boolean;
};

export type ReviewCardInput = {
  squads: ReadonlyArray<ReviewCardSquad>;
  teams: ReadonlyArray<{ id: string; name: string }>;
  suggestions: ReadonlyArray<{ teamId: string | null; tier: SuggestionTier }>;
  state: ReviewCardState;
  /**
   * Teams marked "did not play". Only de-duplicated ids of REGISTERED
   * teams count toward coverage; the confirm gate (validateMapping in
   * ./mapping) remains the authority for every other absent rule.
   */
  absentTeamIds?: ReadonlyArray<string>;
};

export type ReviewCardPrimaryAction =
  | "fix-session"
  | "replace-pictures"
  | "fix-rows"
  | "add-row"
  | "none";

export type ReviewCardModel = {
  visible: boolean;
  /** Distinct registered teams marked absent ("did not play"). */
  absentCount: number;
  /** Squads + absent teams — coverage against `diagnosis.expected`. */
  coveredCount: number;
  diagnosis: TeamCountDiagnosis;
  recommendation: TeamCountRecommendation;
  title: string;
  evidenceLines: string[];
  duplicateSquads: DuplicateSquadPair[];
  /** Duplicate-player conflicts across CURRENT team selections. */
  duplicatePlayerConflicts: DuplicatePlayerConflict[];
  /** Stable key for the current conflict set (acknowledgement scope). */
  duplicatePlayerKey: string;
  showDuplicatePlayerAcknowledge: boolean;
  /**
   * True only when the organizer acknowledged THIS conflict set. Editing
   * rows into a different conflict set invalidates it client-side; the
   * server re-derives conflicts from submitted rows either way.
   */
  effectiveAcknowledgeDuplicatePlayers: boolean;
  canFixSession: boolean;
  /** Fix affordance offered even when replace-pictures is primary. */
  fixSessionOffered: boolean;
  fixLabelsConfident: boolean;
  /** Typed names win per index; prefill pads the remainder. */
  displayNames: string[];
  fixNamesIncomplete: boolean;
  primaryAction: ReviewCardPrimaryAction;
};

/**
 * Prefill for the fix-session name fields: one per extra squad, taken from
 * the unknown squads in placement order (squadTag, else first player).
 */
export function prefillNewTeamNames(
  diagnosis: TeamCountDiagnosis,
  squads: ReadonlyArray<ReviewCardSquad>,
): string[] {
  const extras = diagnosis.extracted - diagnosis.expected;
  if (extras <= 0) return [];
  const byPlacement = new Map(squads.map((squad) => [squad.placement, squad]));
  const sources =
    diagnosis.unknownPlacements.length > 0
      ? diagnosis.unknownPlacements
      : squads.map((squad) => squad.placement).sort((a, b) => a - b);
  const names = sources.slice(0, extras).map((placement) => {
    const squad = byPlacement.get(placement);
    if (!squad) return "";
    const tag = (squad.squadTag ?? "").trim();
    if (tag) return tag;
    return squad.players[0]?.name ?? "";
  });
  while (names.length < extras) names.push("");
  return names;
}

export function buildReviewCard(input: ReviewCardInput): ReviewCardModel {
  const { squads, teams, suggestions, state } = input;
  const diagnosis = diagnoseTeamCount({ squads, teams, suggestions });

  const registeredTeamIds = new Set(teams.map((team) => team.id));
  const absentCount = new Set(
    (input.absentTeamIds ?? []).filter((id) => registeredTeamIds.has(id)),
  ).size;
  const coveredCount = squads.length + absentCount;

  const rowsForConflicts: SquadRowDraft[] = squads.map((squad) => ({
    placement: squad.placement,
    squadTag: squad.squadTag ?? "",
    teamId: squad.teamId ?? null,
    ...(squad.isGuest === true ? { isGuest: true } : {}),
    players: squad.players.map((player) => ({
      name: player.name,
      kills: player.kills ?? 0,
    })),
  }));
  const duplicatePlayerConflicts = findDuplicatePlayerConflicts(rowsForConflicts);
  const duplicatePlayerKey = duplicatePlayerConflictsKey(rowsForConflicts);
  const effectiveAcknowledgeDuplicatePlayers =
    state.acknowledgeDuplicatePlayers &&
    state.acknowledgedForKey !== null &&
    state.acknowledgedForKey === duplicatePlayerKey &&
    duplicatePlayerConflicts.length > 0;

  const title =
    diagnosis.recommendation === "fix-read"
      ? "This read needs a check before confirming"
      : diagnosis.direction === "more"
        ? `This read found ${diagnosis.extracted} squads — the session has ${diagnosis.expected} teams`
        : `Only ${diagnosis.extracted} of ${diagnosis.expected} squads were read`;

  const evidenceLines: string[] = [
    diagnosis.placementsContinuous
      ? `Placements run cleanly 1..${diagnosis.extracted}.`
      : `Placements do not run cleanly 1..${diagnosis.extracted} — check for missing or duplicated placements in the rows below.`,
    `${diagnosis.knownMatchCount} of ${diagnosis.expected} registered teams were matched by suggestions.`,
  ];
  if (diagnosis.direction === "more") {
    evidenceLines.push(
      `${diagnosis.unknownPlacements.length} read squad${diagnosis.unknownPlacements.length === 1 ? "" : "s"} did not match a registered team.`,
    );
  }
  if (diagnosis.duplicatePlayers.length > 0) {
    evidenceLines.push(
      `The same player name appears in more than one squad (${diagnosis.duplicatePlayers.join(", ")}) — this read may have duplicated a squad.`,
    );
  }
  for (const pair of diagnosis.duplicateSquads) {
    evidenceLines.push(
      `Possible duplicate squad: placements ${pair.a} and ${pair.b} look like the same squad read twice (${pair.confidence}; ${pair.evidence.join(", ")}).`,
    );
  }

  const canFixSession =
    diagnosis.direction === "more" &&
    diagnosis.placementsContinuous &&
    diagnosis.duplicatePlayers.length === 0 &&
    diagnosis.duplicateSquads.length === 0 &&
    diagnosis.extracted <= 25;
  const extras = Math.max(0, diagnosis.extracted - diagnosis.expected);
  const fixLabelsConfident = diagnosis.unknownPlacements.length === extras;

  const prefilled = prefillNewTeamNames(diagnosis, squads);
  const displayNames =
    extras > 0
      ? Array.from({ length: extras }, (_, i) => {
          const placement = diagnosis.unknownPlacements[i];
          // Typed names follow the SQUAD (stable row key), so a later
          // delete/merge renumbering can never reattach a typed name to
          // a different squad. Squads carrying no rowKey fall back to
          // the placement key (pure callers without form rows).
          const squad =
            placement !== undefined
              ? squads.find((s) => s.placement === placement)
              : undefined;
          const typed =
            squad?.rowKey !== undefined
              ? state.typedNamesByRowKey[squad.rowKey]
              : placement !== undefined
                ? state.typedNamesByRowKey[String(placement)]
                : undefined;
          return typed ?? prefilled[i] ?? "";
        })
      : [];

  const primaryAction: ReviewCardPrimaryAction =
    diagnosis.recommendation === "fix-session"
      ? "fix-session"
      : diagnosis.recommendation === "replace-pictures"
        ? "replace-pictures"
        : diagnosis.recommendation === "fix-read"
          ? "fix-rows"
          : diagnosis.recommendation === "add-rows-or-screenshots"
            ? "add-row"
            : "none";

  // Once absent marks complete the coverage of a fewer-read, the
  // "add the missing rows" card has nothing left to ask — the confirm
  // gate (validateMapping) is what now judges the shape. A
  // replace-pictures verdict is deliberately NOT suppressed: marking
  // teams absent must never hide evidence these are the wrong pictures.
  const coveredByAbsentMarks =
    diagnosis.recommendation === "add-rows-or-screenshots" &&
    coveredCount === diagnosis.expected;

  return {
    visible:
      squads.length > 0 &&
      diagnosis.recommendation !== "none" &&
      !coveredByAbsentMarks,
    absentCount,
    coveredCount,
    diagnosis,
    recommendation: diagnosis.recommendation,
    title,
    evidenceLines,
    duplicateSquads: diagnosis.duplicateSquads,
    duplicatePlayerConflicts,
    duplicatePlayerKey,
    showDuplicatePlayerAcknowledge: duplicatePlayerConflicts.length > 0,
    effectiveAcknowledgeDuplicatePlayers,
    canFixSession,
    fixSessionOffered: canFixSession,
    fixLabelsConfident,
    displayNames,
    fixNamesIncomplete: displayNames.some((name) => name.trim() === ""),
    primaryAction,
  };
}
