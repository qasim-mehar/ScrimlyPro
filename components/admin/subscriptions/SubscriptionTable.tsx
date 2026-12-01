import type { SubscriptionListRow } from "@/lib/admin/subscriptions";
import type { SubscriptionPlan } from "@/lib/db/schema";
import { formatUtcDate } from "@/components/admin/utc-date";

import { SubscriptionActions } from "./SubscriptionActions";

/**
 * S2 console table (server component — renders, never computes). Columns:
 * email, plan badge (monthly / weekly / weekly trial), derived status chip,
 * period + expiry (UTC dates), admin-only contact details, used-of-quota,
 * row actions. The derived status chip maps the never-stored 'expired'
 * state honestly.
 */

const PLAN_LABEL: Record<SubscriptionPlan, string> = {
  monthly: "Monthly",
  weekly: "Weekly",
  "trial-weekly": "Weekly trial",
};

function planBadgeClass(plan: SubscriptionPlan): string {
  switch (plan) {
    case "monthly":
      return "bg-[var(--hq-lime)] text-[var(--hq-ink)]";
    case "weekly":
      return "bg-[var(--hq-bg)] text-[var(--hq-ink-2)]";
    case "trial-weekly":
      return "bg-[var(--hq-amber-bg)] text-[var(--hq-amber-ink)]";
  }
}

const STATUS_CHIP: Record<SubscriptionListRow["derivedStatus"], { label: string; className: string }> = {
  none: { label: "Never subscribed", className: "bg-[var(--hq-bg)] text-[var(--hq-ink-3)]" },
  active: { label: "Active", className: "bg-[var(--hq-lime)] text-[var(--hq-ink)]" },
  expiring: { label: "Expiring ≤7d", className: "bg-[var(--hq-amber-bg)] text-[var(--hq-amber-ink)]" },
  expired: { label: "Expired", className: "bg-[var(--hq-amber-bg)] text-[var(--hq-amber-ink)]" },
  revoked: { label: "Revoked", className: "bg-[var(--hq-danger-bg)] text-[var(--hq-danger-ink)]" },
};

function utcDate(iso: string | null): string {
  return formatUtcDate(iso);
}

export function SubscriptionTable({ rows }: { rows: SubscriptionListRow[] }) {
  if (rows.length === 0) {
    return (
      <section className="hq-card overflow-hidden" aria-label="Subscriptions">
        <div className="px-6 py-10 text-sm text-[var(--hq-ink-3)]">
          No users match this filter.
        </div>
      </section>
    );
  }

  return (
    <section className="hq-card overflow-hidden" aria-label="Subscriptions">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1040px] text-left">
          <thead>
            <tr className="hq-table-head">
              <th scope="col" className="px-6 py-2.5 font-medium">
                User
              </th>
              <th scope="col" className="py-2.5 pr-4 font-medium">
                Plan
              </th>
              <th scope="col" className="py-2.5 pr-4 font-medium">
                Status
              </th>
              <th scope="col" className="py-2.5 pr-4 font-medium">
                Period
              </th>
              <th scope="col" className="py-2.5 pr-4 font-medium">
                Contact
              </th>
              <th scope="col" className="py-2.5 pr-4 font-medium">
                OCR quota
              </th>
              <th scope="col" className="px-6 py-2.5 text-right font-medium">
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const chip = STATUS_CHIP[row.derivedStatus];
              const allowance = row.ocrQuota ?? null;
              return (
                <tr key={row.userId} className="hq-table-row">
                  <td className="max-w-[240px] px-6 py-4">
                    <span className="block truncate text-[14px] font-semibold text-[var(--hq-ink)]">
                      {row.email ?? "(no email)"}
                    </span>
                    <span className="mt-0.5 block font-mono text-[12px] text-[var(--hq-ink-3)]">
                      {row.userId.slice(0, 8)}…
                    </span>
                  </td>
                  <td className="py-4 pr-4">
                    {row.plan ? (
                      <span className={`hq-chip ${planBadgeClass(row.plan)}`}>
                        {PLAN_LABEL[row.plan]}
                      </span>
                    ) : (
                      <span className="text-[var(--hq-ink-3)]">—</span>
                    )}
                  </td>
                  <td className="py-4 pr-4">
                    <span className={`hq-chip ${chip.className}`}>{chip.label}</span>
                    {row.derivedStatus === "revoked" &&
                    ((row.creditDays ?? 0) > 0 || (row.creditOcr ?? 0) > 0) ? (
                      <span className="mt-1 block text-[12px] text-[var(--hq-ink-3)]">
                        Frozen: {row.creditDays ?? 0}d · {row.creditOcr ?? 0} scans
                      </span>
                    ) : null}
                  </td>
                  <td className="py-4 pr-4 text-[13px] leading-5 text-[var(--hq-ink-2)]">
                    {utcDate(row.periodStartedAt)} → {utcDate(row.expiresAt)}
                  </td>
                  <td className="py-4 pr-4 text-[13px] leading-5 text-[var(--hq-ink-2)]">
                    {row.contactName || row.contactPhone ? (
                      <>
                        {row.contactName ? (
                          <span className="block font-semibold text-[var(--hq-ink)]">
                            {row.contactName}
                          </span>
                        ) : null}
                        {row.contactPhone ? (
                          <span className="block text-[var(--hq-ink-3)]">
                            {row.contactPhone}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span className="text-[var(--hq-ink-3)]">—</span>
                    )}
                  </td>
                  <td className="py-4 pr-4 text-[14px] text-[var(--hq-ink)]">
                    {allowance === null ? (
                      <span className="text-[var(--hq-ink-3)]">—</span>
                    ) : (
                      <span>
                        <span className="font-semibold tabular-nums">{row.usedCalls}</span>
                        <span className="text-[var(--hq-ink-3)]"> of {allowance}</span>
                      </span>
                    )}
                  </td>
                  <td className="px-6 py-4 text-right">
                    <SubscriptionActions row={row} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
