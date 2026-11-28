import Link from "next/link";

/**
 * S1/D7+D11 trial banner — the member dashboard ONLY (locked copy §4H).
 * Rendered only while the viewer's tier is "trial"; after 2027-01-01
 * (Asia/Karachi) the entitlement resolves to free/paid and the banner is
 * auto-gone with no deploy needed (server-computed on every request).
 * Static accent — no animation (reduced-motion safe).
 */
export function TrialBanner({ daysLeft }: { daysLeft: number }) {
  return (
    <section
      aria-label="Free trial"
      className="flex flex-col gap-2 rounded-dash border border-dash-line bg-dash-surface p-4 sm:flex-row sm:items-center sm:justify-between"
      style={{
        boxShadow:
          "0 0 0 1px var(--color-dash-neon-cyan), 0 0 14px rgba(34,211,238,0.25)",
      }}
    >
      <div className="min-w-0">
        <p className="text-sm font-bold text-dash-ink">
          {daysLeft === 1
            ? "1 day of full access left"
            : `${daysLeft} days of full access left`}
        </p>
        <p className="mt-0.5 text-[13px] leading-5 text-dash-ink3">
          Enjoy every aesthetic and AI scanning during the free trial. Your
          sessions and graphics stay yours afterwards.
        </p>
      </div>
      <Link
        href="/dashboard#plan"
        className="inline-flex min-h-11 shrink-0 items-center justify-center rounded-full bg-dash-ink px-5 text-sm font-semibold text-white hover:opacity-90"
      >
        View plan
      </Link>
    </section>
  );
}
