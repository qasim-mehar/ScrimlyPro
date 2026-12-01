import type { OcrCapacityAllocated } from "@/lib/admin/ocr-capacity";

/**
 * S2 OCR-capacity card (read-only, C2): the SUM of allocated monthly scan
 * allowances vs the shared free Gemini pool's sustainable capacity. Weekly
 * plans are normalized to their 30-day equivalent (`weekly × 30/7`).
 *
 * Aggregate only (C4): counts and sums — no user rows, no emails, no names.
 * This card never gates anything (C3); it informs the owner before the
 * fleet outgrows the pool. Styling mirrors the sibling dashboard cards
 * (hq-card surface; NeedsAttentionTable's danger/amber chip conventions).
 */

const fmt = (n: number): string => n.toLocaleString("en-US");

function statusChip(data: OcrCapacityAllocated) {
  // Danger-tint at/above 100% · amber inside the alert band · neutral below
  // (the NeedsAttentionTable chip conventions). Unset capacity renders a
  // neutral dash-chip — the percent is not computable, never invented.
  if (data.pct === null) {
    return (
      <span className="hq-chip bg-[var(--hq-bg)] text-[var(--hq-ink-3)]">
        Capacity unset
      </span>
    );
  }
  if (data.alert && data.pct >= 100) {
    return (
      <span className="hq-chip bg-[var(--hq-danger-bg)] text-[var(--hq-danger-ink)]">
        Over pool
      </span>
    );
  }
  if (data.alert) {
    return (
      <span className="hq-chip bg-[var(--hq-amber-bg)] text-[var(--hq-amber-ink)]">
        Near capacity
      </span>
    );
  }
  return (
    <span className="hq-chip bg-[var(--hq-bg)] text-[var(--hq-ink-3)]">
      Normal
    </span>
  );
}

/** Banner tint follows the chip severity: amber inside the alert band,
 *  danger-tint at/above the pool itself. Only rendered while `alert` is
 *  set, so the pct is computable by construction. */
function alertTint(data: OcrCapacityAllocated): string {
  return data.pct !== null && data.pct >= 100
    ? "bg-[var(--hq-danger-bg)] text-[var(--hq-danger-ink)]"
    : "bg-[var(--hq-amber-bg)] text-[var(--hq-amber-ink)]";
}

export function OcrCapacityCard({ data }: { data: OcrCapacityAllocated }) {
  const alertLine =
    data.alert && data.pct !== null
      ? `Allocated monthly scans exceed ${Math.round(data.pct)}% of the free-tier pool — scans will start failing when Google's daily limits are hit.`
      : null;

  return (
    <section
      id="ocr-capacity"
      className="hq-card p-5"
      aria-label="OCR capacity"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="text-[14px] font-bold text-[var(--hq-ink)]">
          OCR capacity
        </h2>
        {statusChip(data)}
      </div>

      <p className="mt-3 text-[20px] font-bold leading-snug text-[var(--hq-ink)]">
        {fmt(data.allocated)} of {fmt(data.capacity)} scans allocated
        <span className="ml-2 text-[15px] font-semibold text-[var(--hq-ink-3)]">
          {data.pct === null ? "—" : `${Math.round(data.pct)}%`}
        </span>
      </p>

      {/* Per-plan breakdown (C2): monthly Σ + weekly Σ normalized × 30/7. */}
      <ul className="mt-3 flex flex-col">
        <li className="flex items-center justify-between gap-3 border-b border-[var(--hq-bg)] py-2">
          <span className="text-[13px] text-[var(--hq-ink-2)]">
            Monthly subscriptions
          </span>
          <span className="text-[13px] font-semibold text-[var(--hq-ink)]">
            {fmt(data.monthlyQuotaSum)} scans
          </span>
        </li>
        <li className="flex items-center justify-between gap-3 border-b border-[var(--hq-bg)] py-2">
          <span className="text-[13px] text-[var(--hq-ink-2)]">
            Weekly subscriptions
          </span>
          <span className="text-[13px] font-semibold text-[var(--hq-ink)]">
            {fmt(data.weeklyQuotaSum)}/wk → {fmt(data.weeklyMonthlyEquivalent)}/mo
          </span>
        </li>
      </ul>

      {alertLine ? (
        <p
          className={`mt-3 rounded-[12px] px-3 py-2.5 text-[13px] font-medium leading-snug ${alertTint}`}
        >
          {alertLine}
        </p>
      ) : (
        <p className="mt-3 text-[12px] text-[var(--hq-ink-3)]">
          Monthly quotas + weekly quotas × 30/7 vs the shared pool ·
          read-only, gates nothing
        </p>
      )}
    </section>
  );
}
