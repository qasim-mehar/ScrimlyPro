"use client";

import { useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";

import {
  confirmMatchAction,
  fixSessionTeamCountAction,
  reparseAction,
} from "@/app/sessions/[id]/matches/[matchNo]/actions";
import {
  markTeamAbsent,
  unmarkTeamAbsent,
  validateMapping,
  type SquadRowDraft,
} from "@/lib/matches/mapping";
import {
  canMerge,
  deleteRow,
  mergeRows,
  toggleMergeSelection,
} from "@/lib/matches/row-edits";
import {
  buildReviewCard,
  initialReviewCardState,
  reviewCardReducer,
} from "@/lib/matches/review-card";
import type { ReadWarning } from "@/lib/db/schema";
import type { SuggestionTier } from "@/lib/matching";
import { AlertIcon, PlusIcon } from "@/components/dashboard/icons";
import { CheckIcon, ChevronUpIcon, XIcon } from "@/components/app/icons";
import {
  buttonStyles,
  compactButtonStyles,
  ProgressBar,
  StatusChip,
} from "@/components/app/ui";

export type ReviewSquad = {
  placement: number;
  squadTag: string;
  confidence: "high" | "low";
  players: Array<{ name: string; kills: number; confidence?: "high" | "low" }>;
  /** Best-effort 1-based screenshot numbers this squad was read from. */
  sourceScreenshots?: number[];
};

export type ReviewTeam = { id: string; name: string };

export type ReviewSuggestion = { teamId: string | null; tier: SuggestionTier };

type PlayerDraft = { key: string; name: string; kills: number; low: boolean };

type RowState = {
  key: string;
  placement: number;
  squadTag: string;
  teamId: string | null;
  /** Guest squad — doesn't count in standings (organizer's toggle). */
  isGuest: boolean;
  /** Best-effort screenshot attribution from the read (display-only). */
  sourceScreenshots?: number[];
  players: PlayerDraft[];
  tier: SuggestionTier;
  /**
   * The server suggestion FOR THIS ROW, carried on the row itself (not
   * re-derived by index) so deleting/merging rows can never misalign
   * suggestions onto the wrong squads in the diagnosis or accept-all.
   */
  suggestedTeamId: string | null;
  low: boolean;
  open: boolean;
};

const LOBBY_KILLS_WARN_AT = 99;

function rowKills(row: RowState): number {
  return row.players.reduce((sum, player) => sum + player.kills, 0);
}

function toDraft(row: RowState): SquadRowDraft {
  return {
    placement: row.placement,
    squadTag: row.squadTag,
    teamId: row.teamId,
    // Only a ticked guest box rides into the confirm payload; an unticked
    // row is exactly the pre-guest draft shape.
    ...(row.isGuest ? { isGuest: true } : {}),
    players: row.players.map((player) => ({
      name: player.name.trim(),
      kills: player.kills,
    })),
  };
}

function buildRows(
  squads: ReviewSquad[],
  suggestions: ReviewSuggestion[],
  absentTeamIds: ReadonlySet<string> = new Set(),
  guestPlacements: ReadonlySet<number> = new Set(),
): RowState[] {
  return [...squads]
    .sort((a, b) => a.placement - b.placement)
    .map((squad, i) => {
      const suggestion = suggestions[i];
      const tier = suggestion ? suggestion.tier : "none";
      // A team stored as absent from a previous confirm+unlock is never
      // preselected — the organizer resolves it (map a squad, or undo
      // the absent mark) instead of meeting a both-mapped-and-absent row.
      const preselected =
        (tier === "strong" || tier === "weak") &&
        suggestion?.teamId &&
        !absentTeamIds.has(suggestion.teamId)
          ? suggestion.teamId
          : null;
      const low =
        squad.confidence === "low" ||
        squad.players.some((p) => p.confidence === "low");
      return {
        key: `sq-${i}`,
        placement: squad.placement,
        squadTag: squad.squadTag,
        teamId: preselected,
        // Stored guest ticks from a previous confirm+unlock reload by
        // placement — an unticked reopen must never silently promote a
        // guest squad back to competitive on reconfirm.
        isGuest: guestPlacements.has(squad.placement),
        sourceScreenshots: squad.sourceScreenshots,
        players: squad.players.map((player, j) => ({
          key: `sq-${i}-p-${j}`,
          name: player.name,
          kills: player.kills,
          low: player.confidence === "low",
        })),
        tier,
        suggestedTeamId: suggestion?.teamId ?? null,
        low,
        open: preselected === null || low,
      };
    });
}

/** Small inline alert used for row-level validation state. */
function InlineAlert({
  children,
  tone = "danger",
}: {
  children: ReactNode;
  tone?: "danger" | "warning";
}) {
  return (
    <p
      role="alert"
      className={clsx(
        "flex items-start gap-2 rounded-dash-sm px-3 py-2.5 text-[13px] leading-5",
        tone === "danger"
          ? "bg-dash-danger-bg text-dash-danger-ink"
          : "bg-dash-amber-bg text-dash-amber-ink",
      )}
    >
      <AlertIcon width="16" height="16" className="mt-0.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

export function ReviewForm({
  sessionId,
  matchNo,
  teamCount,
  teams,
  initialSquads,
  suggestions,
  initialAbsentTeamIds = [],
  initialReadWarnings = [],
  initialGuestPlacements = [],
}: {
  sessionId: string;
  matchNo: number;
  teamCount: number;
  teams: ReviewTeam[];
  initialSquads: ReviewSquad[];
  suggestions: ReviewSuggestion[];
  /** Stored "did not play" marks (previous confirm + unlock); optional. */
  initialAbsentTeamIds?: string[];
  /** Persisted consensus double-check outcome(s) from ingest; optional. */
  initialReadWarnings?: ReadWarning[];
  /** Placements ticked guest at a previous confirm (survives unlock). */
  initialGuestPlacements?: number[];
}) {
  const router = useRouter();
  // Runtime-added keys live far above the `sq-*` initial namespace.
  const keySeq = useRef(100000);
  const makeKey = (): string => {
    keySeq.current += 1;
    return `r${keySeq.current}`;
  };
  // Absent marks are sanitized to this session's teams, de-duplicated —
  // a stale stored id can never ride into a confirm payload.
  const [absentTeamIds, setAbsentTeamIds] = useState<string[]>(() => {
    const known = new Set(teams.map((team) => team.id));
    return [...new Set(initialAbsentTeamIds)].filter((id) => known.has(id));
  });
  const [rows, setRows] = useState<RowState[]>(() =>
    buildRows(
      initialSquads,
      suggestions,
      new Set(absentTeamIds),
      new Set(initialGuestPlacements),
    ),
  );
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeSelection, setMergeSelection] = useState<string[]>([]);
  // Two-step delete (house destructive pattern, cf. re-parse): the first
  // tap arms "Confirm delete?" on that row only; the second deletes.
  const [pendingDeleteKey, setPendingDeleteKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingReparse, setConfirmingReparse] = useState(false);

  // Team-count decision card: model + reducer live in
  // lib/matches/review-card.ts (pure, unit-tested). The model is built
  // from the CURRENT rows — live as the organizer edits placements/
  // players/teams or adds rows (repairing a duplicated player can unlock
  // fix-session; hand-adding missing rows clears the fewer card).
  // Suggestions travel ON each row (suggestedTeamId/tier), so deleting or
  // merging rows keeps every squad aligned with its own suggestion;
  // appended rows carry none. Zero-row manual drafts never show the card.
  const [cardState, dispatchCard] = useReducer(
    reviewCardReducer,
    initialReviewCardState,
  );
  const cardModel = useMemo(
    () =>
      buildReviewCard({
        squads: rows.map((row) => ({
          placement: row.placement,
          rowKey: row.key,
          squadTag: row.squadTag,
          players: row.players,
          teamId: row.teamId,
          // Guest rows are excluded from duplicate-player conflicts on the
          // server; the card must see the same flag or it demands an
          // acknowledgement for a conflict the gate doesn't recognize.
          isGuest: row.isGuest,
        })),
        teams,
        suggestions: rows.map((row) => ({
          teamId: row.suggestedTeamId,
          tier: row.tier,
        })),
        absentTeamIds,
        state: cardState,
      }),
    [rows, teams, cardState, absentTeamIds],
  );
  const diagnosis = cardModel.diagnosis;
  const showDiagnosisCard = initialSquads.length > 0 && cardModel.visible;

  const teamNameById = useMemo(
    () => new Map(teams.map((team) => [team.id, team.name])),
    [teams],
  );

  const drafts = useMemo(() => rows.map(toDraft), [rows]);
  const issues = useMemo(
    () =>
      validateMapping(drafts, teamCount, teamNameById, {
        acknowledgeDuplicatePlayers:
          cardModel.effectiveAcknowledgeDuplicatePlayers,
        absentTeamIds,
      }),
    [
      drafts,
      teamCount,
      teamNameById,
      cardModel.effectiveAcknowledgeDuplicatePlayers,
      absentTeamIds,
    ],
  );
  const blockingIssues = issues.filter((issue) => !issue.acknowledged);
  const hasBlankName = useMemo(
    () => rows.some((row) => row.players.some((p) => p.name.trim() === "")),
    [rows],
  );
  const lobbyKills = useMemo(
    () => rows.reduce((sum, row) => sum + rowKills(row), 0),
    [rows],
  );
  const mappedCount = useMemo(
    () => rows.filter((row) => row.teamId !== null).length,
    [rows],
  );
  const unmappedCount = rows.length - mappedCount;
  const absentSet = useMemo(() => new Set(absentTeamIds), [absentTeamIds]);
  const mappedTeamIdSet = useMemo(
    () =>
      new Set(
        rows
          .map((row) => row.teamId)
          .filter((id): id is string => id !== null),
      ),
    [rows],
  );
  // Teams that can still be marked "did not play": neither mapped nor absent.
  const markableAbsentTeams = teams.filter(
    (team) => !mappedTeamIdSet.has(team.id) && !absentSet.has(team.id),
  );
  const absentTeams = teams.filter((team) => absentSet.has(team.id));
  const coveredCount = rows.length + absentTeamIds.length;
  // Unmapped rows pin to the top; the rest stay in placement order.
  const ordered = useMemo(
    () =>
      [...rows].sort((a, b) => {
        if ((a.teamId === null) !== (b.teamId === null)) {
          return a.teamId === null ? -1 : 1;
        }
        return a.placement - b.placement;
      }),
    [rows],
  );

  const blockerCount = blockingIssues.length + (hasBlankName ? 1 : 0);
  const canConfirm =
    rows.length > 0 && blockingIssues.length === 0 && !hasBlankName && !busy;

  function patchRow(key: string, patch: (row: RowState) => RowState): void {
    setRows((prev) => prev.map((row) => (row.key === key ? patch(row) : row)));
  }

  /** Kills-total edits redistribute onto the last player (confirm stores the player sum). */
  function setKillsTotal(key: string, total: number): void {
    if (!Number.isFinite(total) || total < 0) return;
    patchRow(key, (row) => {
      const delta = Math.round(total) - rowKills(row);
      if (row.players.length === 0) {
        return {
          ...row,
          players: [
            { key: makeKey(), name: "", kills: Math.round(total), low: false },
          ],
        };
      }
      const players = row.players.map((player) => ({ ...player }));
      const last = players[players.length - 1];
      if (!last) return row;
      last.kills = Math.max(0, last.kills + delta);
      return { ...row, players };
    });
  }

  function acceptAll(): void {
    setRows((prev) => {
      const taken = new Set(
        prev.map((row) => row.teamId).filter((id) => id !== null),
      );
      return prev.map((row) => {
        if (row.teamId !== null) return row;
        // Each row carries its own suggestion, so this stays correct
        // after deletes/merges; absent teams are never auto-assigned.
        const suggested = row.suggestedTeamId;
        if (suggested && !taken.has(suggested) && !absentSet.has(suggested)) {
          taken.add(suggested);
          return { ...row, teamId: suggested };
        }
        const free = teams.find(
          (team) => !taken.has(team.id) && !absentSet.has(team.id),
        );
        if (free) {
          taken.add(free.id);
          return { ...row, teamId: free.id };
        }
        return row;
      });
    });
  }

  function addSquadRow(): void {
    const maxPlacement = rows.reduce((m, row) => Math.max(m, row.placement), 0);
    setRows((prev) => [
      ...prev,
      {
        key: makeKey(),
        placement: maxPlacement + 1,
        squadTag: "",
        teamId: null,
        isGuest: false,
        players: [{ key: makeKey(), name: "", kills: 0, low: false }],
        tier: "none",
        suggestedTeamId: null,
        low: false,
        open: true,
      },
    ]);
  }

  /** Placement order (stable for ties) — the order delete/merge renumber along. */
  function placementOrdered(prev: RowState[]): RowState[] {
    return [...prev].sort((a, b) => a.placement - b.placement);
  }

  function handleDeleteRow(key: string): void {
    if (pendingDeleteKey !== key) {
      setPendingDeleteKey(key);
      return;
    }
    setPendingDeleteKey(null);
    setRows((prev) => deleteRow(placementOrdered(prev), key));
    setMergeSelection((prev) => prev.filter((k) => k !== key));
    // The clicked button unmounts with its row — move focus to the squad
    // list itself so keyboard/screen-reader users keep their place
    // instead of being dropped at the top of the page.
    requestAnimationFrame(() => {
      document.getElementById("review-squads")?.focus();
    });
  }

  function handleMergeSelected(): void {
    if (!canMerge(mergeSelection)) return;
    const [aKey, bKey] = mergeSelection;
    if (!aKey || !bKey) return;
    setRows((prev) => mergeRows(placementOrdered(prev), aKey, bKey));
    setMergeSelection([]);
    setMergeMode(false);
  }

  function toggleMergeMode(): void {
    setMergeMode((prev) => !prev);
    setMergeSelection([]);
  }

  async function handleConfirm(): Promise<void> {
    if (!canConfirm) return;
    setBusy(true);
    setError(null);
    try {
      const result = await confirmMatchAction(
        sessionId,
        matchNo,
        drafts,
        cardModel.effectiveAcknowledgeDuplicatePlayers,
        cardModel.duplicatePlayerKey,
        absentTeamIds,
      );
      if (result.ok) {
        router.push(`/sessions/${sessionId}`);
        return;
      }
      setError(result.message);
    } catch {
      setError("Couldn't reach the server to confirm. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function handleReparse(): Promise<void> {
    setBusy(true);
    try {
      const result = await reparseAction(sessionId, matchNo);
      if (result.ok) {
        setConfirmingReparse(false);
        router.refresh();
      } else {
        setError(result.message);
      }
    } catch {
      setError("Couldn't reach the server to discard this read. Try again.");
    } finally {
      setBusy(false);
    }
  }

  /**
   * Fix-session: name the extra teams, grow the session, keep this draft.
   * On refusal the typed names stay in the inputs and the reason shows in
   * the card — nothing is re-read and no quota is charged either way.
   */
  async function handleFixSession(): Promise<void> {
    if (cardState.fixBusy) return;
    dispatchCard({ type: "fix-started" });
    try {
      const result = await fixSessionTeamCountAction(
        sessionId,
        matchNo,
        cardModel.displayNames,
      );
      if (result.ok) {
        dispatchCard({ type: "fix-succeeded" });
        router.refresh();
      } else {
        dispatchCard({ type: "fix-failed", message: result.message });
      }
    } catch {
      // A thrown action (transport/server hiccup) must never latch the
      // card busy with typed names stranded — surface it and re-enable.
      dispatchCard({
        type: "fix-failed",
        message:
          "Couldn't reach the server to add those teams. Your typed names are still here — try again.",
      });
    } finally {
      dispatchCard({ type: "fix-busy-reset" });
    }
  }

  function scrollToRows(): void {
    document
      .getElementById("review-squads")
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const missingTeamNames = diagnosis.missingTeamIds.map(
    (id) => teamNameById.get(id) ?? id,
  );

  return (
    <div className="flex flex-col gap-4">
      {showDiagnosisCard ? (
        <section
          aria-labelledby="team-count-diagnosis-title"
          className="rounded-dash border border-dash-amber/40 bg-dash-amber-bg/60 p-4 sm:p-5"
        >
          <div className="flex items-start gap-2.5">
            <AlertIcon
              width="18"
              height="18"
              className="mt-0.5 shrink-0 text-dash-amber-ink"
            />
            <div className="min-w-0 flex-1">
              <h2
                id="team-count-diagnosis-title"
                className="text-sm font-semibold text-dash-amber-ink"
              >
                {cardModel.title}
              </h2>
              <p className="mt-1 text-[13px] leading-5 text-dash-amber-ink/90">
                {cardModel.evidenceLines.join(" ")}
              </p>

              {cardModel.canFixSession ? (
                <>
                  <p className="mt-2 text-[13px] leading-5 text-dash-amber-ink/90">
                    {diagnosis.recommendation === "fix-session"
                      ? "These pictures look like this lobby with extra teams."
                      : "If these pictures ARE this lobby — tag-less teams and substitutes often get no suggestion — name the extra teams instead."}{" "}
                    Name the {cardModel.displayNames.length} extra team
                    {cardModel.displayNames.length === 1 ? "" : "s"} and the session grows
                    to {diagnosis.extracted} teams — this same read is kept,
                    nothing is re-read.
                    {!cardModel.fixLabelsConfident
                      ? " We couldn't tell exactly which read squads are the new teams, so check the prefilled names against the pictures."
                      : null}
                  </p>
                  <div className="mt-3 flex flex-col gap-2.5">
                    {cardModel.displayNames.map((name, i) => {
                      const placement = diagnosis.unknownPlacements[i];
                      // Typed names key on the stable ROW key, never the
                      // placement number — delete/merge renumber
                      // placements, and a placement-keyed name would
                      // silently move to a different squad.
                      const targetRow =
                        placement !== undefined
                          ? rows.find((r) => r.placement === placement)
                          : undefined;
                      const typedRowKey =
                        targetRow?.key ??
                        (placement !== undefined
                          ? String(placement)
                          : `unknown-${i}`);
                      const inputId = `new-team-name-${i}`;
                      return (
                        <div key={i} className="min-w-0">
                          <label
                            htmlFor={inputId}
                            className="mb-1 block text-[11px] font-semibold tracking-wide text-dash-amber-ink uppercase"
                          >
                            {placement !== undefined && cardModel.fixLabelsConfident
                              ? `New team name for placement ${placement} squad`
                              : `New team name ${i + 1}`}
                          </label>
                          <input
                            id={inputId}
                            type="text"
                            value={name}
                            disabled={cardState.fixBusy}
                            onChange={(e) => {
                              dispatchCard({
                                type: "type-name",
                                rowKey: typedRowKey,
                                value: e.target.value,
                              });
                            }}
                            className="min-h-11 w-full rounded-[12px] border border-dash-line bg-dash-surface px-3.5 text-base font-semibold text-dash-ink outline-none focus:border-dash-ink focus:ring-2 focus:ring-dash-lime disabled:opacity-50"
                          />
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : null}

              {diagnosis.recommendation === "replace-pictures" ? (
                <p className="mt-2 text-[13px] leading-5 text-dash-amber-ink/90">
                  Most of this lobby does not match the session&apos;s teams,
                  so these pictures are probably from a different match.
                  Replace them with this match&apos;s result screenshots.
                </p>
              ) : null}

              {diagnosis.recommendation === "fix-read" ? (
                <p className="mt-2 text-[13px] leading-5 text-dash-amber-ink/90">
                  Fix the placements and players in the rows below, or
                  replace the pictures and read them again.
                </p>
              ) : null}

              {diagnosis.recommendation === "add-rows-or-screenshots" ? (
                <p className="mt-2 text-[13px] leading-5 text-dash-amber-ink/90">
                  Placements run cleanly to {diagnosis.extracted}, so the
                  missing squads are likely the tail of the results — a
                  screenshot may be missing. Replace the pictures if one is,
                  or add the missing rows by hand.
                  {missingTeamNames.length > 0
                    ? ` Still unmatched: ${missingTeamNames.join(", ")}.`
                    : null}
                </p>
              ) : null}

              {cardState.fixError ? (
                <div className="mt-3">
                  <InlineAlert>{cardState.fixError}</InlineAlert>
                </div>
              ) : null}

              <div className="mt-3 flex flex-wrap items-center gap-2">
                {cardModel.primaryAction === "fix-session" ? (
                  <button
                    type="button"
                    disabled={cardState.fixBusy || cardModel.fixNamesIncomplete}
                    onClick={() => {
                      void handleFixSession();
                    }}
                    className={compactButtonStyles.primary}
                  >
                    {cardState.fixBusy
                      ? "Adding teams…"
                      : `Fix this session to ${diagnosis.extracted} teams`}
                  </button>
                ) : cardModel.primaryAction === "replace-pictures" ? (
                  <button
                    type="button"
                    disabled={busy || cardState.fixBusy}
                    onClick={() => setConfirmingReparse(true)}
                    className={compactButtonStyles.primary}
                  >
                    Replace pictures
                  </button>
                ) : cardModel.primaryAction === "fix-rows" ? (
                  <button
                    type="button"
                    onClick={scrollToRows}
                    className={compactButtonStyles.primary}
                  >
                    Fix the rows by hand
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy || cardState.fixBusy}
                    onClick={addSquadRow}
                    className={compactButtonStyles.primary}
                  >
                    Add missing squad row
                  </button>
                )}
                {cardModel.primaryAction !== "replace-pictures" ? (
                  <button
                    type="button"
                    disabled={busy || cardState.fixBusy}
                    onClick={() => setConfirmingReparse(true)}
                    className={compactButtonStyles.secondary}
                  >
                    Replace pictures
                  </button>
                ) : null}
                {cardModel.primaryAction === "replace-pictures" &&
                cardModel.canFixSession ? (
                  <button
                    type="button"
                    disabled={cardState.fixBusy || cardModel.fixNamesIncomplete}
                    onClick={() => {
                      void handleFixSession();
                    }}
                    className={compactButtonStyles.secondary}
                  >
                    {cardState.fixBusy
                      ? "Adding teams…"
                      : `Fix this session to ${diagnosis.extracted} teams`}
                  </button>
                ) : null}
                {diagnosis.recommendation === "fix-session" ||
                diagnosis.recommendation === "replace-pictures" ? (
                  <button
                    type="button"
                    onClick={scrollToRows}
                    className={compactButtonStyles.quiet}
                  >
                    Fix the rows by hand
                  </button>
                ) : null}
              </div>
              {diagnosis.recommendation === "replace-pictures" ? (
                <p className="mt-2 text-[12px] leading-5 text-dash-amber-ink/80">
                  Replacing discards this read (confirm it with “Confirm
                  re-parse” below) and lets you upload different screenshots.
                </p>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}

      {initialReadWarnings.length > 0 ? (
        <section
          aria-label="Double-check result"
          className="flex flex-col gap-2"
        >
          {initialReadWarnings.map((warning, i) =>
            warning.code === "CONSENSUS_AGREED" ? (
              <p
                key={i}
                className="rounded-dash-sm bg-dash-lime/25 px-3 py-2.5 text-[13px] leading-5 text-dash-ink"
              >
                Double-check: the second AI read agreed with this one.
              </p>
            ) : warning.code === "CONSENSUS_DISAGREEMENT" ? (
              <div
                key={i}
                role="alert"
                className="rounded-dash border border-dash-amber/40 bg-dash-amber-bg/60 p-3.5"
              >
                <p className="text-[13px] leading-5 font-semibold text-dash-amber-ink">
                  Double-check: the second AI read disagreed with this one.
                </p>
                {warning.differences && warning.differences.length > 0 ? (
                  <>
                    <div className="mt-2 overflow-x-auto">
                      <table className="w-full border-collapse text-left text-[13px] leading-5 text-dash-amber-ink">
                        <thead>
                          <tr>
                            <th scope="col" className="px-2 py-1 font-semibold">
                              Placement
                            </th>
                            <th scope="col" className="px-2 py-1 font-semibold">
                              What
                            </th>
                            <th scope="col" className="px-2 py-1 font-semibold">
                              First read
                            </th>
                            <th scope="col" className="px-2 py-1 font-semibold">
                              Second read
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {warning.differences.map((difference, j) => (
                            <tr
                              key={`${difference.placement}-${difference.what}-${j}`}
                              className="border-t border-dash-amber/25"
                            >
                              <td className="px-2 py-1 tabular-nums">
                                {difference.placement}
                              </td>
                              <td className="px-2 py-1">{difference.what}</td>
                              <td className="px-2 py-1">{difference.first}</td>
                              <td className="px-2 py-1">{difference.second}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {warning.omitted && warning.omitted > 0 ? (
                      <p className="mt-1 text-[13px] leading-5 text-dash-amber-ink/90">
                        +{warning.omitted} more differences
                      </p>
                    ) : null}
                    <p className="mt-1 text-[13px] leading-5 text-dash-amber-ink/90">
                      This draft is the first read — nothing was merged.
                      Check these spots against the screenshots before
                      confirming.
                    </p>
                  </>
                ) : (
                  <p className="mt-1 text-[13px] leading-5 text-dash-amber-ink/90">
                    {warning.summary} This draft is the first read — nothing
                    was merged. Check these spots against the screenshots
                    before confirming.
                  </p>
                )}
              </div>
            ) : (
              <p
                key={i}
                role="alert"
                className="rounded-dash-sm bg-dash-amber-bg px-3 py-2.5 text-[13px] leading-5 text-dash-amber-ink"
              >
                Double-check: the second AI read couldn&apos;t be completed,
                so this read wasn&apos;t double-checked.
              </p>
            ),
          )}
        </section>
      ) : null}

      {/* Mapping summary + bulk actions */}
      <section className="rounded-dash bg-dash-surface p-4 sm:p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold tracking-wide text-dash-ink3 uppercase">
              Squad mapping
            </p>
            <p className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-2xl font-bold tracking-[-0.02em] text-dash-ink">
              {mappedCount} of {rows.length}
              <span className="text-sm font-semibold text-dash-ink3">
                squads mapped
              </span>
            </p>
            <p className="mt-1 text-[13px] leading-5 text-dash-ink3">
              {unmappedCount > 0
                ? `${unmappedCount} read squad${unmappedCount === 1 ? "" : "s"} still need a team.`
                : "Every squad has a team. Confirm when the numbers look right."}
              {absentTeamIds.length > 0
                ? ` ${absentTeamIds.length} team${absentTeamIds.length === 1 ? "" : "s"} marked absent (did not play).`
                : null}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <button
              type="button"
              onClick={acceptAll}
              className={compactButtonStyles.secondary}
            >
              Accept all suggestions
            </button>
            <button
              type="button"
              aria-pressed={mergeMode}
              onClick={toggleMergeMode}
              disabled={rows.length < 2}
              className={
                mergeMode ? buttonStyles.primary : buttonStyles.secondary
              }
            >
              {mergeMode ? "Cancel merge" : "Merge two rows"}
            </button>
            {confirmingReparse ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  void handleReparse();
                }}
                className={compactButtonStyles.danger}
              >
                {busy ? "Discarding…" : "Confirm re-parse"}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingReparse(true)}
                className={compactButtonStyles.quiet}
              >
                Re-parse
              </button>
            )}
          </div>
        </div>

        <div className="mt-4 flex items-center gap-3">
          <ProgressBar
            value={rows.length === 0 ? 0 : (mappedCount / rows.length) * 100}
            label={`${mappedCount} of ${rows.length} squads mapped`}
            className="flex-1"
          />
          <span className="shrink-0 text-xs font-bold tabular-nums text-dash-ink2">
            {mappedCount}/{rows.length}
          </span>
        </div>

        {confirmingReparse ? (
          <p className="mt-3 rounded-dash-sm bg-dash-amber-bg px-3 py-2 text-[13px] leading-5 text-dash-amber-ink">
            Re-parsing discards your current mapping and reads the screenshots
            again. Confirm re-parse above only if you mean it.
          </p>
        ) : null}
      </section>

      {mergeMode ? (
        <section
          aria-label="Merge two rows"
          className="rounded-dash border border-dash-line bg-dash-surface p-4"
        >
          <p className="text-sm font-semibold text-dash-ink">
            Merge two rows that are one squad
          </p>
          <p className="mt-0.5 text-[13px] leading-5 text-dash-ink3">
            Tick exactly two squads below, then merge. Players are unioned
            by name keeping the higher kills — a duplicated read is never
            double-counted. {mergeSelection.length} of 2 selected.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!canMerge(mergeSelection)}
              onClick={handleMergeSelected}
              className={buttonStyles.primary}
            >
              Merge selected rows
            </button>
            <button
              type="button"
              onClick={toggleMergeMode}
              className={buttonStyles.quiet}
            >
              Cancel
            </button>
          </div>
        </section>
      ) : null}

      {lobbyKills > LOBBY_KILLS_WARN_AT ? (
        <InlineAlert tone="warning">
          Lobby kills total {lobbyKills} — check for double-counted squads
          before confirming. If this is a Rondo recall match, the total can be
          legitimately higher.
        </InlineAlert>
      ) : null}

      {coveredCount < teamCount ? (
        <section className="rounded-dash border border-dash-amber/40 bg-dash-amber-bg/60 p-4">
          <div className="flex items-start gap-2.5">
            <AlertIcon
              width="18"
              height="18"
              className="mt-0.5 shrink-0 text-dash-amber-ink"
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-dash-amber-ink">
                Only {rows.length} of {teamCount} squads were read
              </p>
              <p className="mt-0.5 text-[13px] leading-5 text-dash-amber-ink/85">
                Add the missing rows by hand so every team gets a result —
                or mark the teams that did not play below.
              </p>
            </div>
            <button
              type="button"
              onClick={addSquadRow}
              className={compactButtonStyles.primary}
            >
              Add squad row
            </button>
          </div>
        </section>
      ) : null}

      <ul
        id="review-squads"
        tabIndex={-1}
        aria-label="Squads"
        className="flex flex-col gap-3 outline-none"
      >
        {ordered.map((row) => {
          const takenElsewhere = new Set(
            rows
              .filter((r) => r.key !== row.key)
              .map((r) => r.teamId)
              .filter((id) => id !== null),
          );
          const options = teams.filter(
            (team) =>
              team.id === row.teamId ||
              (!takenElsewhere.has(team.id) && !absentSet.has(team.id)),
          );
          const isUnmapped = row.teamId === null;
          const isWeak = !isUnmapped && row.tier === "weak";
          const rowKillTotal = rowKills(row);
          const playersPanelId = `players-${row.key}`;

          return (
            <li
              key={row.key}
              className={clsx(
                "rounded-dash bg-dash-surface p-4 transition-colors sm:p-5",
                isUnmapped
                  ? "border border-dash-danger-dot/35"
                  : isWeak
                    ? "border border-dash-amber/45"
                    : "border border-transparent",
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-2">
                  <span className="sr-only">
                    Placement for this squad
                  </span>
                  <input
                    type="number"
                    min={1}
                    value={row.placement}
                    onChange={(e) =>
                      patchRow(row.key, (r) => ({
                        ...r,
                        placement: Number(e.target.value),
                      }))
                    }
                    className="min-h-9 w-14 rounded-[10px] border border-dash-line bg-dash-bg px-2 text-center text-sm font-bold tabular-nums text-dash-ink outline-none focus:border-dash-ink focus:ring-2 focus:ring-dash-lime"
                  />
                </label>

                {row.squadTag ? (
                  <span className="rounded-dash-chip bg-dash-bg px-2 py-1 font-mono text-[11px] font-medium text-dash-ink3">
                    {row.squadTag}
                  </span>
                ) : null}

                {isUnmapped ? (
                  <StatusChip tone="danger">Needs a team</StatusChip>
                ) : isWeak ? (
                  <StatusChip tone="draft">Possible match</StatusChip>
                ) : row.tier === "strong" ? (
                  <StatusChip tone="live">Suggested</StatusChip>
                ) : (
                  <StatusChip>Mapped</StatusChip>
                )}

                {row.low ? (
                  <StatusChip tone="draft">Low-confidence read</StatusChip>
                ) : null}

                {mergeMode ? (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-semibold text-dash-ink2">
                    <input
                      type="checkbox"
                      checked={mergeSelection.includes(row.key)}
                      disabled={
                        !mergeSelection.includes(row.key) &&
                        mergeSelection.length >= 2
                      }
                      onChange={() =>
                        setMergeSelection((prev) =>
                          toggleMergeSelection(prev, row.key),
                        )
                      }
                      aria-label={`Select placement ${row.placement} squad for merging`}
                      className="size-5 shrink-0 accent-dash-ink"
                    />
                    Merge
                  </label>
                ) : null}

                <button
                  type="button"
                  aria-label={
                    pendingDeleteKey === row.key
                      ? `Confirm delete placement ${row.placement} squad`
                      : `Delete placement ${row.placement} squad`
                  }
                  onClick={() => handleDeleteRow(row.key)}
                  className="inline-flex min-h-11 items-center justify-center rounded-full bg-dash-danger-bg px-3.5 text-xs font-semibold text-dash-danger-ink transition-colors hover:bg-red-200"
                >
                  {pendingDeleteKey === row.key ? "Confirm delete?" : "Delete"}
                </button>

                <button
                  type="button"
                  aria-expanded={row.open}
                  aria-controls={playersPanelId}
                  aria-label={`${row.open ? "Hide" : "Show"} players for placement ${row.placement}`}
                  onClick={() =>
                    patchRow(row.key, (r) => ({ ...r, open: !r.open }))
                  }
                  className="ml-auto inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-dash-ink2 hover:bg-dash-bg hover:text-dash-ink"
                >
                  {row.open ? "Hide players" : "Edit players"}
                  <ChevronUpIcon
                    width="15"
                    height="15"
                    className={clsx("transition-transform", !row.open && "rotate-180")}
                  />
                </button>
              </div>

              {row.sourceScreenshots && row.sourceScreenshots.length > 0 ? (
                <p className="mt-1.5 text-[12px] leading-5 text-dash-ink3">
                  From screenshot {row.sourceScreenshots.join(", ")}
                </p>
              ) : null}

              <div className="mt-3 grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_128px]">
                <label className="flex min-w-0 flex-col gap-1">
                  <span className="text-[11px] font-semibold tracking-wide text-dash-ink3 uppercase">
                    Team
                  </span>
                  <select
                    aria-label={`Team for placement ${row.placement}`}
                    value={row.teamId ?? ""}
                    onChange={(e) =>
                      patchRow(row.key, (r) => ({
                        ...r,
                        teamId: e.target.value === "" ? null : e.target.value,
                      }))
                    }
                    className={clsx(
                      "min-h-11 w-full rounded-[12px] border bg-dash-surface px-3.5 text-base font-semibold outline-none transition-colors focus:border-dash-ink focus:ring-2 focus:ring-dash-lime",
                      isUnmapped
                        ? "border-dash-danger-dot/50 text-dash-danger-ink"
                        : "border-dash-line text-dash-ink",
                    )}
                  >
                    <option value="">— pick a team —</option>
                    {options.map((team) => (
                      <option key={team.id} value={team.id}>
                        {team.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex min-w-0 flex-col gap-1">
                  <span className="text-[11px] font-semibold tracking-wide text-dash-ink3 uppercase">
                    Squad kills
                  </span>
                  <input
                    type="number"
                    min={0}
                    value={rowKillTotal}
                    onChange={(e) => setKillsTotal(row.key, Number(e.target.value))}
                    className="min-h-11 w-full rounded-[12px] border border-dash-line bg-dash-bg px-3 text-center text-base font-bold tabular-nums text-dash-ink outline-none transition-colors hover:border-dash-ink4 focus:border-dash-ink focus:ring-2 focus:ring-dash-lime"
                  />
                </label>
              </div>

              <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-2.5 text-[13px] font-semibold text-dash-ink2">
                <input
                  type="checkbox"
                  checked={row.isGuest}
                  onChange={(e) =>
                    patchRow(row.key, (r) => ({
                      ...r,
                      isGuest: e.target.checked,
                    }))
                  }
                  aria-label={`Guest squad for placement ${row.placement}`}
                  className="size-5 shrink-0 accent-dash-ink"
                />
                Guest squad — doesn&apos;t count in standings
              </label>

              <div id={playersPanelId}>
                {row.open ? (
                  <div className="mt-4 border-t border-dash-bg pt-4">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <p className="text-[11px] font-semibold tracking-wide text-dash-ink3 uppercase">
                        Players
                      </p>
                      <p className="text-[12px] text-dash-ink3">
                        {row.players.length}/4 · {rowKillTotal} kills
                      </p>
                    </div>

                    {row.players.length > 0 ? (
                      <ul className="flex flex-col gap-2">
                        {row.players.map((player, pi) => (
                          <li
                            key={player.key}
                            className="grid grid-cols-[minmax(0,1fr)_72px_44px] items-center gap-2"
                          >
                            <div className="min-w-0">
                              <label className="sr-only" htmlFor={`player-name-${player.key}`}>
                                Player {pi + 1} name, placement {row.placement}
                              </label>
                              <input
                                id={`player-name-${player.key}`}
                                type="text"
                                value={player.name}
                                onChange={(e) =>
                                  patchRow(row.key, (r) => ({
                                    ...r,
                                    players: r.players.map((p) =>
                                      p.key === player.key
                                        ? { ...p, name: e.target.value }
                                        : p,
                                    ),
                                  }))
                                }
                                placeholder={
                                  player.low ? "Check the spelling" : "Player name"
                                }
                                className={clsx(
                                  "min-h-11 w-full rounded-[10px] border bg-dash-surface px-3 text-sm text-dash-ink outline-none transition-colors placeholder:text-dash-ink4 focus:border-dash-ink focus:ring-2 focus:ring-dash-lime",
                                  player.low
                                    ? "border-dash-amber/60"
                                    : "border-dash-line",
                                )}
                              />
                            </div>
                            <div>
                              <label className="sr-only" htmlFor={`player-kills-${player.key}`}>
                                Player {pi + 1} kills, placement {row.placement}
                              </label>
                              <input
                                id={`player-kills-${player.key}`}
                                type="number"
                                min={0}
                                value={player.kills}
                                onChange={(e) =>
                                  patchRow(row.key, (r) => ({
                                    ...r,
                                    players: r.players.map((p) =>
                                      p.key === player.key
                                        ? {
                                            ...p,
                                            kills: Math.max(
                                              0,
                                              Math.round(Number(e.target.value)),
                                            ),
                                          }
                                        : p,
                                    ),
                                  }))
                                }
                                className={clsx(
                                  "min-h-11 w-full rounded-[10px] border bg-dash-bg px-2 text-center text-sm font-semibold tabular-nums text-dash-ink outline-none focus:border-dash-ink focus:ring-2 focus:ring-dash-lime",
                                  player.low
                                    ? "border-dash-amber/60"
                                    : "border-dash-line",
                                )}
                              />
                            </div>
                            <button
                              type="button"
                              aria-label={`Remove player ${pi + 1}, placement ${row.placement}`}
                              onClick={() =>
                                patchRow(row.key, (r) => ({
                                  ...r,
                                  players: r.players.filter(
                                    (p) => p.key !== player.key,
                                  ),
                                }))
                              }
                              className="inline-flex size-11 items-center justify-center rounded-full text-dash-ink4 transition-colors hover:bg-dash-danger-bg hover:text-dash-danger-ink"
                            >
                              <XIcon width="16" height="16" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="rounded-dash-sm bg-dash-bg px-3 py-3 text-[13px] text-dash-ink3">
                        No players on this squad yet.
                      </p>
                    )}

                    <button
                      type="button"
                      disabled={row.players.length >= 4}
                      onClick={() =>
                        patchRow(row.key, (r) => ({
                          ...r,
                          players: [
                            ...r.players,
                            { key: makeKey(), name: "", kills: 0, low: false },
                          ],
                        }))
                      }
                      className="mt-2 inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-[10px] border border-dashed border-dash-line px-3 text-[13px] font-semibold text-dash-ink2 transition-colors hover:border-dash-ink4 hover:bg-dash-subtle disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <PlusIcon width="15" height="15" />
                      Add player
                    </button>
                  </div>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>

      <section
        aria-label="Teams that did not play"
        className="rounded-dash border border-dash-line bg-dash-surface p-4 sm:p-5"
      >
        <p className="text-[11px] font-semibold tracking-wide text-dash-ink3 uppercase">
          Teams that did not play
        </p>
        <p className="mt-1 text-[13px] leading-5 text-dash-ink3">
          A team that genuinely did not play needs no squad row — mark it
          absent and it gets no result for this match. Every other team
          still needs a squad.
        </p>
        {rows.length === 0 ? (
          <div className="mt-2">
            <p className="text-[13px] leading-5 text-dash-amber-ink">
              No squad rows left — at least one squad must remain to
              confirm. Undo an absent mark below and map a squad to it,
              or add a squad row back:
            </p>
            <button
              type="button"
              onClick={addSquadRow}
              className={`${buttonStyles.secondary} mt-2`}
            >
              Add squad row
            </button>
          </div>
        ) : null}

        {absentTeams.length > 0 ? (
          <ul className="mt-3 flex flex-col gap-2">
            {absentTeams.map((team) => (
              <li
                key={team.id}
                className="flex min-h-11 flex-wrap items-center gap-2 rounded-dash-sm bg-dash-bg px-3 py-1.5"
              >
                <span className="min-w-0 flex-1 text-sm font-semibold text-dash-ink">
                  {team.name}
                </span>
                <StatusChip>Did not play</StatusChip>
                <button
                  type="button"
                  aria-label={`Undo absent mark for ${team.name}`}
                  onClick={() =>
                    setAbsentTeamIds((prev) => unmarkTeamAbsent(prev, team.id))
                  }
                  className="inline-flex min-h-11 items-center justify-center rounded-full px-3.5 text-xs font-semibold text-dash-ink2 transition-colors hover:bg-dash-surface hover:text-dash-ink"
                >
                  Undo
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {markableAbsentTeams.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {markableAbsentTeams.map((team) => (
              <button
                key={team.id}
                type="button"
                aria-label={`Mark ${team.name} as did not play`}
                onClick={() =>
                  setAbsentTeamIds((prev) => markTeamAbsent(prev, team.id))
                }
                className={buttonStyles.secondary}
              >
                Mark {team.name} absent
              </button>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-[13px] leading-5 text-dash-ink3">
            No unmapped teams left to mark absent.
          </p>
        )}
      </section>

      {cardModel.showDuplicatePlayerAcknowledge ? (
        <section
          aria-label="Duplicate player acknowledgement"
          className="rounded-dash border border-dash-amber/40 bg-dash-amber-bg/60 p-4"
        >
          <label className="flex min-h-11 cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              checked={cardModel.effectiveAcknowledgeDuplicatePlayers}
              onChange={(e) =>
                dispatchCard({
                  type: "set-acknowledge-duplicate-players",
                  value: e.target.checked,
                  conflictsKey: cardModel.duplicatePlayerKey,
                })
              }
              className="mt-0.5 size-5 shrink-0 accent-dash-ink"
            />
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-dash-amber-ink">
                The same player appears on more than one team
              </span>
              <span className="mt-0.5 block text-[13px] leading-5 text-dash-amber-ink/90">
                {cardModel.duplicatePlayerConflicts
                  .map(
                    (conflict) =>
                      `${conflict.displayName} — ${conflict.teamIds
                        .map((id) => teamNameById.get(id) ?? id)
                        .join(", ")} (placements ${conflict.placements.join(", ")})`,
                  )
                  .join("; ")}
                . Tick this only if you have checked it is correct (for
                example a stand-in played for both teams) — confirming is
                blocked until you do.
              </span>
            </span>
          </label>
        </section>
      ) : null}

      {hasBlankName ? (
        <InlineAlert>Every player needs a name before confirming.</InlineAlert>
      ) : null}

      {issues.length > 0 ? (
        <section
          aria-label="Mapping issues"
          className="rounded-dash border border-dash-line bg-dash-surface p-4"
        >
          {blockingIssues.length > 0 ? (
            <p className="flex items-center gap-2 text-sm font-semibold text-dash-danger-ink">
              <AlertIcon width="18" height="18" />
              {blockingIssues.length} thing
              {blockingIssues.length === 1 ? "" : "s"} to fix before confirm
            </p>
          ) : (
            <p className="flex items-center gap-2 text-sm font-semibold text-dash-amber-ink">
              <AlertIcon width="18" height="18" />
              Acknowledged — the duplicate below will be recorded as-is
            </p>
          )}
          <ul className="mt-2 flex flex-col gap-1.5">
            {issues.map((issue, i) => (
              <li
                key={i}
                className={
                  issue.acknowledged
                    ? "text-[13px] leading-5 text-dash-amber-ink"
                    : "text-[13px] leading-5 text-dash-ink2"
                }
              >
                {issue.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {error ? <InlineAlert>{error}</InlineAlert> : null}

      {/* Sticky confirm bar: the last decision on the page stays reachable. */}
      <div className="sticky bottom-3 z-10 mt-1 rounded-dash-lg border border-dash-line bg-dash-surface/95 p-3 shadow-[0_12px_40px_-16px_rgba(17,24,39,0.35)] backdrop-blur sm:p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold text-dash-ink">
              {canConfirm ? (
                <>
                  <CheckIcon
                    width="16"
                    height="16"
                    className="text-dash-lime-ink"
                  />
                  {cardModel.visible &&
                  cardModel.recommendation === "fix-read"
                    ? `Ready to confirm match ${matchNo} — but this read looks duplicated; please check the warning above`
                    : `Ready to confirm match ${matchNo}`}
                </>
              ) : (
                <>
                  <AlertIcon
                    width="16"
                    height="16"
                    className="text-dash-amber-ink"
                  />
                  {blockerCount} blocker{blockerCount === 1 ? "" : "s"} left
                </>
              )}
            </p>
            <p className="mt-0.5 text-[12px] leading-5 text-dash-ink3">
              {lobbyKills} lobby kills · {mappedCount} teams mapped
              {absentTeamIds.length > 0
                ? ` · ${absentTeamIds.length} absent`
                : null}{" "}
              · {teamCount} teams
            </p>
          </div>
          <button
            type="button"
            disabled={!canConfirm}
            onClick={() => {
              void handleConfirm();
            }}
            className={clsx(buttonStyles.primary, "w-full sm:w-auto sm:min-w-[220px]")}
          >
            {busy ? "Confirming…" : `Confirm Match ${matchNo}`}
          </button>
        </div>
      </div>
    </div>
  );
}
