import Link from "next/link";

import {
  listSubscriptions,
  parseSubscriptionFilter,
  SUBSCRIPTION_FILTERS,
} from "@/lib/admin/subscriptions";
import { requireAdmin } from "@/lib/admin/require-admin";
import { SubscriptionTable } from "@/components/admin/subscriptions/SubscriptionTable";

export const dynamic = "force-dynamic";

/**
 * /admin/subscriptions — the S1 manual licensing console (D9). ALL
 * subscription actions live here; /admin/tenants only carries the read-only
 * plan chip. requireAdmin (REAL identity, 404 for non-admins) gates the page
 * AND every server action. Filter chips map onto stored status + derived
 * expiry windows (D4 — 'expired' is never stored).
 */
export default async function AdminSubscriptionsPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string }>;
}) {
  await requireAdmin();
  const { q, status: statusParam } = await searchParams;
  const query = q ?? "";
  const status = parseSubscriptionFilter(statusParam);
  const rows = await listSubscriptions({ q: query, status });

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/admin"
          className="mb-2 inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--hq-ink-3)] transition-colors hover:text-[var(--hq-ink)] lg:hidden"
        >
          ← Overview
        </Link>
        <h1 className="text-[24px] font-bold text-[var(--hq-ink)]">Subscriptions</h1>
        <p className="mt-1 text-[13px] text-[var(--hq-ink-3)]">
          Manual licensing · grant, renew, resume, revoke — every action is audited
        </p>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <form
          method="get"
          action="/admin/subscriptions"
          className="flex w-full max-w-md gap-2"
        >
          <input type="hidden" name="status" value={status} />
          <input
            type="search"
            name="q"
            defaultValue={query}
            placeholder="Search by email or user id…"
            className="h-10 min-w-0 flex-1 rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none placeholder:text-[var(--hq-ink-3)] focus:border-[var(--hq-ink-4)]"
          />
          <button
            type="submit"
            className="h-10 rounded-full bg-[var(--hq-ink)] px-5 text-sm font-semibold text-white"
          >
            Search
          </button>
        </form>
        <nav aria-label="Subscription filters" className="flex flex-wrap gap-1.5">
          {SUBSCRIPTION_FILTERS.map((f) => {
            const active = f === status;
            const params = new URLSearchParams();
            if (query) params.set("q", query);
            if (f !== "all") params.set("status", f);
            const qs = params.toString();
            return (
              <a
                key={f}
                href={qs ? `/admin/subscriptions?${qs}` : "/admin/subscriptions"}
                aria-current={active ? "page" : undefined}
                className={`min-h-9 rounded-full px-3.5 py-1.5 text-xs font-semibold capitalize transition-colors ${
                  active
                    ? "bg-[var(--hq-ink)] text-white"
                    : "bg-[var(--hq-bg)] text-[var(--hq-ink-2)] hover:text-[var(--hq-ink)]"
                }`}
              >
                {f.replace("-", " ")}
              </a>
            );
          })}
        </nav>
      </div>

      <SubscriptionTable rows={rows} />
    </div>
  );
}
