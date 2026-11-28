"use client";

import { useActionState, useEffect, useRef, useState } from "react";

import type { SubscriptionListRow } from "@/lib/admin/subscriptions";
import type { SubscriptionActionState } from "@/app/admin/subscriptions/actions";
import {
  continueSubscriptionAction,
  grantSubscriptionAction,
  initialState,
  resumeSubscriptionAction,
  revokeSubscriptionAction,
} from "@/app/admin/subscriptions/actions";
import { DEFAULT_OCR_QUOTA } from "@/lib/subscriptions/entitlement";

/**
 * S1 row-action dialogs (client). Which actions are offered follows the
 * DERIVED status (D4): none → Grant · active/expiring → Continue + Revoke ·
 * expired → Resume · revoked → Resume (restores frozen credits). The quota
 * input is prefilled with the current allowance; every POST is a server
 * action that re-gates requireAdmin and audit-logs in lib/admin/subscriptions.
 */

type Mode = "grant" | "continue" | "resume" | "revoke" | null;

const ACTION_BY_STATE: Record<
  SubscriptionListRow["derivedStatus"],
  { primary: Exclude<Mode, null> | null; secondary: Exclude<Mode, null> | null }
> = {
  none: { primary: "grant", secondary: null },
  active: { primary: "continue", secondary: "revoke" },
  expiring: { primary: "continue", secondary: "revoke" },
  expired: { primary: "resume", secondary: null },
  revoked: { primary: "resume", secondary: null },
};

const DIALOG_COPY: Record<
  Exclude<Mode, null>,
  { title: string; submit: string; hint: string }
> = {
  grant: {
    title: "Grant subscription",
    submit: "Grant 1 month",
    hint: "One calendar month from today. The user's trial usage does not count against this period.",
  },
  continue: {
    title: "Continue subscription",
    submit: "Renew +1 month",
    hint: "Stacks one month on the current expiry — remaining days are preserved. Unused scans carry over.",
  },
  resume: {
    title: "Resume subscription",
    submit: "Resume 1 month",
    hint: "Starts a fresh month now. Unused scans (and frozen days, if any) are restored into the new allowance.",
  },
  revoke: {
    title: "Revoke subscription",
    submit: "Revoke",
    hint: "Ends access immediately. Unused scans and leftover days are frozen and restored if you resume later.",
  },
};

function carryHint(row: SubscriptionListRow): string | null {
  const { derivedStatus, ocrQuota, usedCalls, creditDays, creditOcr } = row;
  if (derivedStatus === "revoked") {
    const days = creditDays ?? 0;
    const calls = creditOcr ?? 0;
    if (days === 0 && calls === 0) {
      return "No credits were frozen for this row.";
    }
    const bits: string[] = [];
    if (calls > 0) bits.push(`+${calls.toLocaleString()} scans restored`);
    if (days > 0) bits.push(`+${days} day${days === 1 ? "" : "s"} restored`);
    return bits.join(" · ");
  }
  if (ocrQuota === null) return null;
  const carried = Math.max(0, ocrQuota - usedCalls);
  if (carried <= 0) return null;
  return `+${carried.toLocaleString()} unused scans will carry over`;
}

export function SubscriptionActions({ row }: { row: SubscriptionListRow }) {
  const [mode, setMode] = useState<Mode>(null);
  const quotaRef = useRef<HTMLInputElement>(null);

  const actions = ACTION_BY_STATE[row.derivedStatus];

  const [grantState, grantFormAction, grantPending] = useActionState(
    grantSubscriptionAction,
    initialState,
  );
  const [continueState, continueFormAction, continuePending] = useActionState(
    continueSubscriptionAction,
    initialState,
  );
  const [resumeState, resumeFormAction, resumePending] = useActionState(
    resumeSubscriptionAction,
    initialState,
  );
  const [revokeState, revokeFormAction, revokePending] = useActionState(
    revokeSubscriptionAction,
    initialState,
  );

  const stateByMode: Record<Exclude<Mode, null>, SubscriptionActionState> = {
    grant: grantState,
    continue: continueState,
    resume: resumeState,
    revoke: revokeState,
  };
  const pendingByMode: Record<Exclude<Mode, null>, boolean> = {
    grant: grantPending,
    continue: continuePending,
    resume: resumePending,
    revoke: revokePending,
  };
  const formActionByMode: Record<Exclude<Mode, null>, typeof grantFormAction> = {
    grant: grantFormAction,
    continue: continueFormAction,
    resume: resumeFormAction,
    revoke: revokeFormAction,
  };

  // Focus the quota field when a dialog opens (a11y).
  useEffect(() => {
    if (mode) quotaRef.current?.focus();
  }, [mode]);

  // Escape closes the open dialog.
  useEffect(() => {
    if (!mode) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setMode(null);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mode]);

  const activeState = mode ? stateByMode[mode] : null;
  const activePending = mode ? pendingByMode[mode] : false;

  // A successful action closes the dialog (the table revalidates server-side).
  // One frame later — setState must not run synchronously inside effects
  // (react-hooks/set-state-in-effect), mirroring NotificationsBell.
  useEffect(() => {
    if (activeState?.kind !== "ok") return;
    const id = requestAnimationFrame(() => setMode(null));
    return () => cancelAnimationFrame(id);
  }, [activeState]);

  if (!actions.primary && !actions.secondary) return null;

  return (
    <div className="flex justify-end gap-1.5">
      {actions.primary ? (
        <button
          type="button"
          onClick={() => setMode(actions.primary)}
          className="min-h-9 rounded-full bg-[var(--hq-ink)] px-3.5 text-xs font-semibold text-white hover:opacity-90"
        >
          {actions.primary === "grant"
            ? "Grant"
            : actions.primary === "continue"
              ? "Renew +1 month"
              : "Resume"}
        </button>
      ) : null}
      {actions.secondary ? (
        <button
          type="button"
          onClick={() => setMode(actions.secondary)}
          className="min-h-9 rounded-full bg-[var(--hq-danger-bg)] px-3.5 text-xs font-semibold text-[var(--hq-danger-ink)] hover:opacity-90"
        >
          Revoke
        </button>
      ) : null}

      {mode ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <button
            type="button"
            aria-label="Close dialog"
            className="absolute inset-0 bg-black/40"
            onClick={() => setMode(null)}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={DIALOG_COPY[mode].title}
            className="relative w-full max-w-md rounded-[20px] bg-[var(--hq-surface)] p-6 shadow-[0_8px_30px_rgba(0,0,0,0.18)]"
          >
            <h2 className="text-[16px] font-bold text-[var(--hq-ink)]">
              {DIALOG_COPY[mode].title}
            </h2>
            <p className="mt-1 text-[13px] text-[var(--hq-ink-3)]">
              {row.email ?? row.userId.slice(0, 8)} · {DIALOG_COPY[mode].hint}
            </p>
            <form action={formActionByMode[mode]}>
              <input type="hidden" name="userId" value={row.userId} />
              {mode === "revoke" ? null : (
                <div className="mt-4">
                  <label
                    htmlFor="sub-quota"
                    className="block text-[13px] font-semibold text-[var(--hq-ink-2)]"
                  >
                    AI scans per month
                  </label>
                  <input
                    ref={quotaRef}
                    id="sub-quota"
                    name="quota"
                    type="number"
                    min={1}
                    max={10000}
                    defaultValue={row.ocrQuota ?? DEFAULT_OCR_QUOTA}
                    className="mt-1.5 h-11 w-full rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none focus:border-[var(--hq-ink-4)]"
                  />
                </div>
              )}
              {carryHint(row) ? (
                <p className="mt-2 rounded-[10px] bg-[var(--hq-lime)] px-3 py-2 text-[12px] font-semibold text-[var(--hq-lime-ink)]">
                  {carryHint(row)}
                </p>
              ) : null}
              <div className="mt-4">
                <label
                  htmlFor="sub-note"
                  className="block text-[13px] font-semibold text-[var(--hq-ink-2)]"
                >
                  Note (optional, audited)
                </label>
                <input
                  id="sub-note"
                  name="note"
                  type="text"
                  maxLength={500}
                  placeholder="e.g. bank transfer ref"
                  className="mt-1.5 h-11 w-full rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none placeholder:text-[var(--hq-ink-3)] focus:border-[var(--hq-ink-4)]"
                />
              </div>

              {activeState?.kind === "error" ? (
                <p role="alert" className="mt-3 text-[13px] font-semibold text-[var(--hq-danger-ink)]">
                  {activeState.message}
                </p>
              ) : null}

              <div className="mt-5 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setMode(null)}
                  className="min-h-10 rounded-full border border-[var(--hq-line)] px-4 text-sm font-semibold text-[var(--hq-ink-2)] hover:bg-[var(--hq-bg)]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={activePending}
                  className={`min-h-10 rounded-full px-4 text-sm font-semibold text-white disabled:opacity-40 ${
                    mode === "revoke" ? "bg-red-600" : "bg-[var(--hq-ink)]"
                  }`}
                >
                  {activePending ? "Working…" : DIALOG_COPY[mode].submit}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
