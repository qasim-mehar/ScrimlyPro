import { notFound, redirect } from "next/navigation";
import { and, asc, eq, inArray } from "drizzle-orm";

import { PageHeader, StatusChip } from "@/components/app/ui";
import { requireUser } from "@/lib/auth/action-guard";
import { withUserDb } from "@/lib/db/user";
import {
  matches,
  rosters,
  sessions,
  teams,
  type RawSquad,
  type ReadWarning,
} from "@/lib/db/schema";
import { orgMemberPredicate } from "@/lib/orgs/orgs";
import { sanitizeSquads } from "@/lib/matches/mapping";
import { suggestMappings } from "@/lib/matching";
import { getViewerEntitlement } from "@/lib/subscriptions/queries";
import { ReviewForm, type ReviewSuggestion } from "@/components/matches/ReviewForm";
import { UploadPanel } from "@/components/matches/UploadPanel";

export const dynamic = "force-dynamic";

export default async function MatchPage({
  params,
}: {
  params: Promise<{ id: string; matchNo: string }>;
}) {
  // WP6: verified user or /login (defense in depth — the proxy gates too).
  const user = await requireUser();
  const { id: sessionId, matchNo: matchNoRaw } = await params;
  const matchNo = Number(matchNoRaw);

  // Tenant reads under RLS + explicit org-membership predicate (M2); a
  // missing or foreign session is indistinguishable — both render 404.
  const data = await withUserDb({ sub: user.id }, async (userDb) => {
    const session =
      (
        await userDb
          .select({
            id: sessions.id,
            name: sessions.name,
            plannedMatches: sessions.plannedMatches,
            teamCount: sessions.teamCount,
            status: sessions.status,
          })
          .from(sessions)
          .where(and(eq(sessions.id, sessionId), orgMemberPredicate(user.id)))
          .limit(1)
      )[0] ?? null;
    if (!session) return null;
    if (
      !Number.isInteger(matchNo) ||
      matchNo < 1 ||
      matchNo > session.plannedMatches
    ) {
      return null;
    }

    const match =
      (
        await userDb
          .select({
            id: matches.id,
            status: matches.status,
            rawSquadData: matches.rawSquadData,
            absentTeamIds: matches.absentTeamIds,
            readWarnings: matches.readWarnings,
            guestPlacements: matches.guestPlacements,
          })
          .from(matches)
          .where(and(eq(matches.sessionId, sessionId), eq(matches.matchNo, matchNo)))
          .limit(1)
      )[0] ?? null;

    // Confirmed matches are edited via Unlock on the session page.
    if (match && match.status === "confirmed") {
      return { kind: "confirmed" as const, session };
    }

    const squads = match?.rawSquadData ?? null;
    if (!squads) return { kind: "upload" as const, session, matchNo };

    const teamRows = await userDb
      .select({ id: teams.id, name: teams.name })
      .from(teams)
      .where(eq(teams.sessionId, sessionId))
      .orderBy(asc(teams.name));

    const teamIds = teamRows.map((team) => team.id);
    const rosterRows =
      teamIds.length > 0
        ? await userDb
            .select({
              teamId: rosters.teamId,
              playerNorm: rosters.playerNorm,
              displayName: rosters.displayName,
            })
            .from(rosters)
            .where(inArray(rosters.teamId, teamIds))
        : [];

    return {
      kind: "review" as const,
      session,
      matchNo,
      squads,
      teamRows,
      rosterRows,
      // Stored "did not play" marks from a previous confirm + unlock —
      // reopened drafts reload them instead of re-marking. Defensive
      // `?? []`: rows predating migration 0044 read back the default.
      absentTeamIds: match?.absentTeamIds ?? [],
      // Consensus double-check outcome, persisted at ingest so it survives
      // refresh/unlock-reopen exactly like the absent marks above.
      readWarnings: match?.readWarnings ?? [],
      // Guest placements ticked at the previous confirm — survives unlock
      // so a reopened draft reloads its guest ticks (never silently
      // promotes a guest squad back to competitive on reconfirm).
      guestPlacements: match?.guestPlacements ?? [],
    };
  });

  if (!data) notFound();

  if (data.kind === "confirmed") {
    redirect(`/sessions/${sessionId}`);
  }

  // S1/D8: server-computed AI lock — the drop zone is replaced (no fetch is
  // attempted) for a free-tier viewer; /api/ocr remains the real gate.
  const entitlement = await getViewerEntitlement(user);

  return (
    <main className="mx-auto w-full max-w-[920px] px-4 py-6 sm:px-6 lg:py-8">
      <PageHeader
        backHref={`/sessions/${sessionId}`}
        backLabel={data.session.name}
        title={`Match ${data.matchNo}`}
        description={
          data.kind === "review"
            ? data.squads.length === 0
              ? "Add each squad's placement, players and eliminations, then confirm."
              : "Check what the AI read, match each squad to a team, then confirm."
            : "Upload the result screenshots. ScrimlyPro reads placements, eliminations and player names."
        }
        badges={
          <>
            <StatusChip tone={data.kind === "review" ? "draft" : "neutral"}>
              {data.kind === "review" ? "Review draft" : "Not uploaded"}
            </StatusChip>
            <StatusChip>
              {data.session.teamCount} teams · {data.session.plannedMatches}{" "}
              matches
            </StatusChip>
          </>
        }
      />
      <div className="mt-6">
        {data.kind === "review" ? (
          <MatchReview
            sessionId={sessionId}
            matchNo={matchNo}
            teamCount={data.session.teamCount}
            squads={data.squads}
            teams={data.teamRows}
            rosters={data.rosterRows}
            absentTeamIds={data.absentTeamIds}
            readWarnings={data.readWarnings}
            guestPlacements={data.guestPlacements}
          />
        ) : (
          <UploadPanel
            sessionId={sessionId}
            matchNo={matchNo}
            aiLocked={entitlement ? !entitlement.aiEnabled : false}
          />
        )}
      </div>
    </main>
  );
}

/** Pure render block: all tenant data was fetched under withUserDb above. */
function MatchReview({
  sessionId,
  matchNo,
  teamCount,
  squads,
  teams: teamRows,
  rosters: rosterRows,
  absentTeamIds,
  readWarnings,
  guestPlacements,
}: {
  sessionId: string;
  matchNo: number;
  teamCount: number;
  squads: RawSquad[];
  teams: Array<{ id: string; name: string }>;
  rosters: Array<{ teamId: string; playerNorm: string; displayName: string }>;
  absentTeamIds: string[];
  readWarnings: ReadWarning[];
  guestPlacements: number[];
}) {
  const ordered = sanitizeSquads(squads);
  const suggestions: ReviewSuggestion[] = suggestMappings(
    ordered,
    teamRows,
    rosterRows,
  ).map((suggestion) => ({
    teamId: suggestion.teamId,
    tier: suggestion.tier,
  }));

  return (
    <ReviewForm
      sessionId={sessionId}
      matchNo={matchNo}
      teamCount={teamCount}
      teams={teamRows}
      initialSquads={ordered}
      suggestions={suggestions}
      initialAbsentTeamIds={absentTeamIds}
      initialReadWarnings={readWarnings}
      initialGuestPlacements={guestPlacements}
    />
  );
}
