import Link from "next/link";
import { notFound } from "next/navigation";

import {
  ButtonLink,
  EmptyState,
  PageHeader,
  StatusChip,
} from "@/components/app/ui";
import { FolderIcon } from "@/components/dashboard/icons";
import { requireUser } from "@/lib/auth/action-guard";
import { withUserDb } from "@/lib/db/user";
import { resolveActiveOrg } from "@/lib/dashboard/org";
import { ensurePersonalOrg } from "@/lib/orgs/orgs";
import {
  SESSIONS_LIST_CAP,
  listSessionsForOrg,
} from "@/lib/sessions/queries";

export const dynamic = "force-dynamic";

function createdDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Every session in the active org, newest first (active and completed) —
 * so creating a new session never makes an older one disappear behind the
 * dashboard's newest-only featured card. Reads follow the dashboard law:
 * requireUser → ensurePersonalOrg → resolveActiveOrg, all tenant reads
 * inside withUserDb with the membership predicate belt in the query.
 */
export default async function SessionsPage({
  searchParams,
}: {
  searchParams: Promise<{ org?: string }>;
}) {
  const user = await requireUser();
  const { org: orgParam } = await searchParams;

  const { active } = await withUserDb({ sub: user.id }, async (userDb) => {
    await ensurePersonalOrg(userDb, user.id);
    return resolveActiveOrg(userDb, user.id, orgParam);
  });
  // A foreign/malformed ?org= is indistinguishable from not-found (404 law,
  // same as the dashboard).
  if (orgParam !== undefined && !active) notFound();
  // ensurePersonalOrg guarantees the anchor — defensive only.
  if (!active) notFound();

  // Fetch one past the cap so the page can say honestly when the list is
  // truncated (the sidebar badge is the uncapped org total).
  const fetched = await withUserDb({ sub: user.id }, (userDb) =>
    listSessionsForOrg(userDb, active.id, user.id, SESSIONS_LIST_CAP + 1),
  );
  const capped = fetched.length > SESSIONS_LIST_CAP;
  const sessions = capped ? fetched.slice(0, SESSIONS_LIST_CAP) : fetched;

  return (
    <main className="mx-auto w-full max-w-[1120px] px-4 py-6 sm:px-6 lg:py-8">
      <PageHeader
        backHref="/dashboard"
        backLabel="Dashboard"
        title="Sessions"
        description="Every scrim in this workspace, newest first — active and completed alike."
        actions={<ButtonLink href="/sessions/new">New scrim</ButtonLink>}
      />

      {sessions.length === 0 ? (
        <div className="mt-6">
          <EmptyState
            icon={<FolderIcon width="22" height="22" />}
            title="No sessions yet"
            description="Create your first scrim and it will show up here alongside every later one."
            action={<ButtonLink href="/sessions/new">Create a session</ButtonLink>}
          />
        </div>
      ) : (
        <ul className="mt-6 flex flex-col gap-2.5">
          {sessions.map((session) => (
            <li
              key={session.id}
              className="rounded-dash bg-dash-surface px-4 py-3.5 sm:px-5"
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <Link
                  href={`/sessions/${session.id}`}
                  className="min-h-11 min-w-0 flex-1 truncate text-base font-bold text-dash-ink hover:underline sm:text-lg"
                >
                  {session.name}
                </Link>
                <StatusChip tone={session.status === "completed" ? "complete" : "live"}>
                  {session.status === "completed" ? "Completed" : "Active"}
                </StatusChip>
              </div>
              <p className="mt-0.5 text-[13px] text-dash-ink3">
                {createdDate(session.createdAt)} · {session.teamCount} teams ·{" "}
                {session.plannedMatches} planned · {session.confirmedCount} confirmed
              </p>
            </li>
          ))}
        </ul>
      )}
      {capped ? (
        <p className="mt-4 text-[13px] text-dash-ink3">
          Showing the {SESSIONS_LIST_CAP} most recent sessions.
        </p>
      ) : null}
    </main>
  );
}
