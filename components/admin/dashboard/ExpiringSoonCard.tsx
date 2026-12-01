import type { ExpiringSubscriptionRow } from "@/lib/admin/dashboard-queries";
import { formatUtcDate } from "@/components/admin/utc-date";

/**
 * S2/D9 dashboard card: active subscriptions within 7 days of expiry,
 * soonest first, with the plan badge and admin-only contact details. Honest
 * numbers only (used = live COUNT since the period start). D4 discipline:
 * this card nudges, it never blocks — silence at expiry = cancel, so there
 * is no "do this now" alarm here.
 */

const PLAN_LABEL: Record<string, string> = {
  monthly: "Monthly",
  weekly: "Weekly",
  "trial-weekly": "Weekly trial",
};
export function ExpiringSoonCard({ rows }: { rows: ExpiringSubscriptionRow[] }) {
  return (
    <section
      id="expiring-subscriptions"
      className="rounded-[20px] border border-[var(--hq-line)] bg-[var(--hq-surface)] p-5"
      aria-label="Expiring subscriptions"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-[14px] font-bold text-[var(--hq-ink)]">
          Expiring soon (≤7 days)
        </h2>
        <span className="text-[12px] text-[var(--hq-ink-3)]">
          renew on /admin/subscriptions
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="mt-3 text-[13px] text-[var(--hq-ink-3)]">
          No active subscription expires within 7 days.
        </p>
      ) : (
        <ul className="mt-3 flex flex-col">
          {rows.map((row) => (
            <li
              key={row.userId}
              className="flex items-center justify-between gap-3 border-b border-[var(--hq-bg)] py-2.5 last:border-b-0"
            >
              <span className="min-w-0">
                <span className="block truncate text-[13px] font-semibold text-[var(--hq-ink)]">
                  {row.email ?? "(no email)"}
                </span>
                <span className="block text-[12px] text-[var(--hq-ink-3)]">
                  {PLAN_LABEL[row.plan] ?? row.plan} ·{" "}
                  {formatUtcDate(row.expiresAt)} ·{" "}
                  {row.usedCalls.toLocaleString()} of{" "}
                  {row.ocrQuota.toLocaleString()} scans used
                </span>
                {row.contactName || row.contactPhone ? (
                  <span className="block truncate text-[12px] text-[var(--hq-ink-3)]">
                    Contact: {[row.contactName, row.contactPhone].filter(Boolean).join(" · ")}
                  </span>
                ) : null}
              </span>
              <span className="hq-chip shrink-0 bg-[var(--hq-amber-bg)] text-[var(--hq-amber-ink)]">
                {row.daysLeft === 0 ? "expires today" : `${row.daysLeft}d left`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
