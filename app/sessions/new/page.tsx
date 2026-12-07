import CreateSessionWizard from "@/components/forms/CreateSessionWizard";
import { PageHeader } from "@/components/app/ui";
import { requireUser } from "@/lib/auth/action-guard";
import { withUserDb } from "@/lib/db/user";
import { ensurePersonalOrg } from "@/lib/orgs/orgs";

/**
 * WP6: authenticated users only (defense in depth — createSessionAction
 * re-verifies via requireUser before any write).
 *
 * One-user-one-org: the page resolves (bootstrapping if needed) the
 * caller's Personal org server-side and hands ONLY its id to the wizard,
 * which submits it invisibly in the draft — the member UI has no org
 * picker. The selection is still re-verified server-side on submit
 * (fetchOrgRole membership check) — the client value is convenience,
 * never authorization.
 *
 * Owner decision: no aesthetic choice at creation — the wizard stores an
 * internal default silently and users pick per graphic inside the session.
 * Every graphic is free for everyone, so no entitlement input is needed here.
 */
export default async function NewSessionPage() {
  const user = await requireUser();
  const orgId = await withUserDb({ sub: user.id }, async (userDb) =>
    ensurePersonalOrg(userDb, user.id),
  );

  return (
    <main className="mx-auto w-full max-w-[1120px] px-4 py-6 sm:px-6 lg:py-8">
      <PageHeader
        backHref="/dashboard"
        backLabel="Dashboard"
        title="New scrim"
        description="Set the format, add the teams, and ScrimlyPro will turn each screenshot into confirmed standings."
      />
      <CreateSessionWizard orgId={orgId} />
    </main>
  );
}
