import { ProgressBar, StatusChip } from "@/components/app/ui";
import type { Entitlement } from "@/lib/subscriptions/entitlement";

/**
 * S1/D11 unified plan card (the locked strings §4H):
 * - trial: "{days} days of full access left"
 * - paid:  "Pro · Active until {date}" + "AI scans: {used} of {allowance} this period"
 * - free:  "Free plan" + "AI scanning is a Pro feature. Contact us at
 *           scrimlypro.com to upgrade."
 * Server-computed values only — the card renders, never computes. Admin
 * viewers render their own override line (D12, unlimited).
 */
export function PlanCard({
  entitlement,
  daysLeft,
  usedCalls,
}: {
  entitlement: Entitlement;
  /** Whole UTC days of trial left (trial tier only). */
  daysLeft: number;
  /** Live COUNT(usage_events) since the entitlement window (paid tier). */
  usedCalls: number;
}) {
  if (entitlement.tier === "admin") {
    return (
      <section
        id="plan"
        aria-label="Plan"
        className="rounded-dash bg-dash-surface p-5"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-dash-ink">Platform admin</h2>
          <StatusChip tone="live">Full access</StatusChip>
        </div>
        <p className="mt-1.5 text-[13px] leading-5 text-dash-ink3">
          Unlimited AI scans and every aesthetic — no subscription needed.
        </p>
      </section>
    );
  }

  if (entitlement.tier === "paid") {
    // Honest usage (QA m5): show the TRUE count — an overage from a race or
    // a lowered allowance must stay visible; only the bar's percentage clamps.
    const used = usedCalls;
    const rawPct =
      entitlement.ocrAllowance && entitlement.ocrAllowance > 0
        ? (used / entitlement.ocrAllowance) * 100
        : 0;
    const pct = Math.max(0, Math.min(100, Math.round(rawPct)));
    return (
      <section
        id="plan"
        aria-label="Plan"
        className="rounded-dash bg-dash-surface p-5"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-dash-ink">
            Pro · Active until{" "}
            {entitlement.expiringAt
              ? entitlement.expiringAt.toLocaleDateString("en-GB", {
                  timeZone: "UTC",
                })
              : "—"}
          </h2>
          <StatusChip tone="live">Pro</StatusChip>
        </div>
        <p className="mt-1.5 text-[13px] font-medium text-dash-ink2">
          AI scans: {used.toLocaleString()} of{" "}
          {(entitlement.ocrAllowance ?? 0).toLocaleString()} this period
        </p>
        <ProgressBar value={pct} label="AI scans used this period" />
        <p className="mt-2 text-[12px] leading-5 text-dash-ink3">
          Unused scans carry over when your subscription is renewed.
        </p>
      </section>
    );
  }

  if (entitlement.tier === "trial") {
    return (
      <section
        id="plan"
        aria-label="Plan"
        className="rounded-dash bg-dash-surface p-5"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-dash-ink">
            {daysLeft === 1
              ? "1 day of full access left"
              : `${daysLeft} days of full access left`}
          </h2>
          <StatusChip tone="draft">Free trial</StatusChip>
        </div>
        <p className="mt-1.5 text-[13px] leading-5 text-dash-ink3">
          Every aesthetic and AI scanning are unlocked until the trial ends.
        </p>
      </section>
    );
  }

  // free — post-trial, no active subscription.
  return (
    <section
      id="plan"
      aria-label="Plan"
      className="rounded-dash bg-dash-surface p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-dash-ink">Free plan</h2>
        <StatusChip>Free</StatusChip>
      </div>
      <p className="mt-1.5 text-[13px] leading-5 text-dash-ink3">
        AI scanning is a Pro feature. Contact us at scrimlypro.com to upgrade.
      </p>
    </section>
  );
}
