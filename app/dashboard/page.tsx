import { notFound } from "next/navigation";

import { AiCard } from "@/components/dashboard/ai-card";
import { AttentionTable } from "@/components/dashboard/attention-table";
import { FeaturedCard } from "@/components/dashboard/featured-card";
import { NoSessionsCard } from "@/components/dashboard/onboarding";
import { Pipeline, AttentionList } from "@/components/dashboard/pipeline";
import { GreetingRow } from "@/components/dashboard/greeting-row";
import { PlanCard } from "@/components/dashboard/PlanCard";
import { ReadinessGauge } from "@/components/dashboard/readiness-gauge";
import { RangeFilter, StatCards } from "@/components/dashboard/stat-cards";
import { SidebarDrawer } from "@/components/dashboard/sidebar-drawer";
import { Sidebar, type NavCounts } from "@/components/dashboard/sidebar";
import { TopBar } from "@/components/dashboard/top-bar";
import { TrialBanner } from "@/components/dashboard/TrialBanner";
import type { AccountPlan } from "@/components/app/AccountMenu";
import { requireUser } from "@/lib/auth/action-guard";
import { withUserDb } from "@/lib/db/user";
import { ensurePersonalOrg } from "@/lib/orgs/orgs";
import { resolveActiveOrg } from "@/lib/dashboard/org";
import { getDashboardData, parseRange } from "@/lib/dashboard/queries";
import { countUserOcrSince } from "@/lib/subscriptions/quotas";
import { getViewerEntitlement } from "@/lib/subscriptions/queries";
import { trialDaysLeft } from "@/lib/subscriptions/entitlement";

export const dynamic = "force-dynamic";

/**
 * Member dashboard (M5). Guarded by the one true requireUser path; all data
 * reads run through withUserDb (org-scoped RLS). A `?org=` param that is not
 * one of the caller's memberships renders the 404 page — foreign and
 * not-found are indistinguishable (404 law). `?range=` scopes the stat
 * cards + pipeline (today / 7d / 30d).
 *
 * S1/D10 one-user-one-org: ensurePersonalOrg is the AUTOMATIC tenancy anchor
 * here — every member gets exactly one "Personal" org, so the old
 * CreateOrgCard onboarding state is gone (along with the org switcher in the
 * sidebar). Existing multi-org users are untouched: their oldest membership
 * stays the default active org.
 */
export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ org?: string; range?: string }>;
}) {
  const user = await requireUser();
  const { org: orgParam } = await searchParams;
  const range = parseRange((await searchParams).range);
  // D10: ensurePersonalOrg anchors tenancy; the returned orgs list is no
  // longer rendered (the switcher is gone) — only `active` drives the page.
  const { active } = await withUserDb({ sub: user.id }, async (userDb) => {
    await ensurePersonalOrg(userDb, user.id);
    return resolveActiveOrg(userDb, user.id, orgParam);
  });
  if (orgParam !== undefined && !active) notFound();
  // ensurePersonalOrg guarantees the anchor — defensive only.
  if (!active) notFound();

  const data = await withUserDb({ sub: user.id }, (userDb) =>
    getDashboardData(userDb, active.id, user.id, range),
  );

  // S1/D11: server-computed viewer plan — trial banner, unified plan card,
  // and the neon-ringed account menu. Two short withUserDb reads (the own
  // subscription row + the live usage meter); the client never fetches
  // entitlement state.
  const entitlement = await getViewerEntitlement(user);
  const usedCalls =
    entitlement?.ocrWindowStart != null && entitlement.aiEnabled
      ? await withUserDb({ sub: user.id }, (userDb) =>
          countUserOcrSince(userDb, user.id, entitlement.ocrWindowStart!),
        )
      : null;
  const plan: AccountPlan | null = entitlement
    ? {
        tier: entitlement.tier,
        label:
          entitlement.tier === "paid"
            ? "Pro"
            : entitlement.tier === "trial"
              ? "Trial"
              : entitlement.tier === "admin"
                ? "Admin"
                : "Free",
        detail:
          entitlement.tier === "paid" && entitlement.expiringAt
            ? `until ${entitlement.expiringAt.toLocaleDateString("en-GB", { timeZone: "UTC" })}`
            : entitlement.tier === "trial"
              ? `${trialDaysLeft(new Date())}d left`
              : null,
        callsLeft:
          entitlement.ocrAllowance !== null && usedCalls !== null
            ? Math.max(0, entitlement.ocrAllowance - usedCalls)
            : null,
      }
    : null;
  // QA M2: the sidebar's AI card now reads from the ENTITLEMENT (allowance −
  // period usage) — the superseded org_quotas.monthlyOcrCalls number is no
  // longer displayed anywhere. Admin (unlimited) and locked (free) tiers
  // carry no count.
  const readsLeft =
    entitlement && entitlement.aiEnabled && entitlement.ocrAllowance !== null && usedCalls !== null
      ? Math.max(0, entitlement.ocrAllowance - usedCalls)
      : null;
  const aiLocked = entitlement ? !entitlement.aiEnabled : false;

  const counts: NavCounts = {
    sessions: data.nav.sessions,
    matches: data.nav.matchesWeek,
    drafts: data.nav.drafts,
    attention: data.nav.attention,
  };

  return (
    <div className="mx-auto flex gap-6 p-4 lg:p-6">
      <Sidebar
        counts={counts}
        readsLeft={readsLeft}
        aiLocked={aiLocked}
        className="hidden lg:flex"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-6">
        <TopBar
          orgParam={orgParam}
          notifications={data.notifications}
          email={user.email}
          plan={plan}
          drawer={
            <SidebarDrawer>
              <Sidebar counts={counts} readsLeft={readsLeft} aiLocked={aiLocked} />
            </SidebarDrawer>
          }
        />

        {entitlement?.tier === "trial" ? (
          <TrialBanner daysLeft={trialDaysLeft(new Date())} />
        ) : null}

        <GreetingRow
          email={user.email}
          needsAttention={data.stats.needsAttention}
          nowHour={new Date().getHours()}
        />

        <main className="grid grid-cols-1 gap-6 lg:grid-cols-[3fr_2fr]">
          <div className="flex flex-col gap-6">
            {data.featured ? (
              <FeaturedCard session={data.featured} />
            ) : (
              <NoSessionsCard />
            )}
            {/* WP6 needs-attention table. */}
            <AttentionTable
              rows={data.attentionSessions}
              renderedAt={new Date()}
            />
          </div>
          <div className="flex flex-col gap-6">
            <RangeFilter active={range} orgParam={orgParam} />
            {entitlement ? (
              <PlanCard
                entitlement={entitlement}
                daysLeft={trialDaysLeft(new Date())}
                usedCalls={usedCalls ?? 0}
              />
            ) : null}
            <StatCards stats={data.stats} />
            <Pipeline
              counts={data.pipeline}
              avgProcessingSeconds={data.avgProcessingSeconds}
              featuredSessionId={data.featured?.id}
            />
            <AttentionList items={data.attentionList} />
            <AiCard data={data} />
            {data.featured && <ReadinessGauge session={data.featured} />}
          </div>
        </main>
      </div>
    </div>
  );
}
