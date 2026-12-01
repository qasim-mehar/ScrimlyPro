"use client";

import { useEffect, useState } from "react";

import type { ExpiringSubscriptionRow } from "@/lib/admin/dashboard-queries";
import { formatUtcDate } from "@/components/admin/utc-date";

/**
 * S2/D9 attention modal: opens on load when expiring rows exist and this
 * browser session hasn't dismissed it (sessionStorage — "Remind me later"
 * re-shows on the NEXT browser session and on every reload within none).
 * It nudges, never blocks (D4: silence at expiry = cancel). Contact details
 * are admin-perimeter only.
 */

const DISMISS_KEY = "s1.subs.attentionDismissedAt";

const PLAN_LABEL: Record<string, string> = {
  monthly: "Monthly",
  weekly: "Weekly",
  "trial-weekly": "Weekly trial",
};

export function SubscriptionAttentionModal({
  rows,
}: {
  rows: ExpiringSubscriptionRow[];
}) {
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // One frame later — SSR renders closed; storage is browser-only.
    const id = requestAnimationFrame(() => {
      try {
        if (!window.sessionStorage.getItem(DISMISS_KEY)) setOpen(rows.length > 0);
      } catch {
        // storage unavailable — still show; dismissal just won't persist
        setOpen(rows.length > 0);
      }
      setReady(true);
    });
    return () => cancelAnimationFrame(id);
  }, [rows.length]);

  if (!ready || !open || rows.length === 0) return null;

  function dismiss() {
    setOpen(false);
    try {
      window.sessionStorage.setItem(DISMISS_KEY, new Date().toISOString());
    } catch {
      // storage unavailable — closes for this render only
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="Close subscription reminder"
        className="absolute inset-0 bg-black/40"
        onClick={dismiss}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Subscriptions expiring soon"
        className="relative w-full max-w-lg rounded-[20px] bg-[var(--hq-surface)] p-6 shadow-[0_8px_30px_rgba(0,0,0,0.18)]"
      >
        <h2 className="text-[16px] font-bold text-[var(--hq-ink)]">
          Subscriptions expiring soon
        </h2>
        <p className="mt-1 text-[13px] text-[var(--hq-ink-3)]">
          {rows.length === 1
            ? "1 subscription expires within 7 days. Renewing keeps their AI scans running."
            : `${rows.length} subscriptions expire within 7 days. Renewing keeps their AI scans running.`}{" "}
          Expiring without a renewal just ends the period — no data is lost.
        </p>
        <ul className="mt-4 max-h-[280px] overflow-y-auto rounded-[12px] border border-[var(--hq-line)]">
          {rows.map((row) => (
            <li
              key={row.userId}
              className="flex items-center justify-between gap-3 border-b border-[var(--hq-bg)] px-4 py-3 last:border-b-0"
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
              <a
                href="/admin/subscriptions?status=expiring"
                className="min-h-9 shrink-0 rounded-full bg-[var(--hq-ink)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90"
              >
                Renew
              </a>
            </li>
          ))}
        </ul>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={dismiss}
            className="min-h-10 rounded-full border border-[var(--hq-line)] px-4 text-sm font-semibold text-[var(--hq-ink-2)] hover:bg-[var(--hq-bg)]"
          >
            Remind me later
          </button>
        </div>
      </div>
    </div>
  );
}
