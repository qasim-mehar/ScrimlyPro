import { notFound } from "next/navigation";

import { requireUser } from "@/lib/auth/action-guard";
import SessionView from "@/components/session/SessionView";
import { withUserDb } from "@/lib/db/user";
import { listShareLinks } from "@/lib/share/links";
import { standingsSubtitle, withRanks } from "@/lib/graphics/standings";
import { lockedAestheticIds as lockedAestheticsFor } from "@/lib/graphics/availability";
import { getViewerEntitlement } from "@/lib/subscriptions/queries";
import { computeStandings } from "@/lib/scoring";
import { getSessionPageData, nextMatchNumber, sessionNudge } from "@/lib/sessions/queries";

export const dynamic = "force-dynamic";

export default async function SessionPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  // WP6: verified user or /login (defense in depth — the proxy gates too).
  const user = await requireUser();
  const { id } = await params;

  // Tenant read under RLS + explicit ownership predicate; a missing or
  // foreign session is indistinguishable — both render the 404 page.
  const data = await withUserDb({ sub: user.id }, (userDb) =>
    getSessionPageData(userDb, id, user.id),
  );
  if (!data) notFound();

  // S1/D8: the Graphics picker locks non-free aesthetics for a free-tier
  // viewer (server-computed; the client never fetches entitlement state).
  // Existing sessions with paid skins keep rendering forever (legacy-row law).
  const entitlement = await getViewerEntitlement(user);
  const lockedAestheticIds =
    entitlement && !entitlement.allGraphics ? lockedAestheticsFor(undefined, "free") : undefined;

  // Share links for this session (member-visible; hashes never selected).
  // Kept while the panel is parked in SessionView (SHOW_SHARE_PANEL) so the
  // workflow can be restored without another data-layer change.
  const shareLinks = await withUserDb({ sub: user.id }, (userDb) =>
    listShareLinks(userDb, id),
  );

  const standings = withRanks(
    computeStandings(data.results, data.teams, data.session.scoringRules),
  );
  const subtitle = standingsSubtitle(
    data.confirmedCount,
    data.session.status === "completed",
  );
  const next = nextMatchNumber(
    data.matches.length,
    data.session.plannedMatches,
  );
  const nudge = sessionNudge(
    data.session.status,
    data.confirmedCount,
    data.session.plannedMatches,
    data.mvp.locked,
  );

  return (
    <SessionView
      session={data.session}
      teams={data.teams}
      matches={data.matches}
      confirmedCount={data.confirmedCount}
      standings={standings}
      subtitle={subtitle}
      nextMatch={next}
      mvp={data.mvp}
      nudge={nudge}
      shareLinks={shareLinks}
      lockedAestheticIds={lockedAestheticIds}
    />
  );
}
