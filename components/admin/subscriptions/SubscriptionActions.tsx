"use client";

import { useActionState, useEffect, useRef, useState } from "react";

import type { SubscriptionListRow } from "@/lib/admin/subscriptions";
import {
  initialState,
  type SubscriptionActionState,
} from "@/app/admin/subscriptions/state";
import {
  continueSubscriptionAction,
  grantSubscriptionAction,
  resumeSubscriptionAction,
  revokeSubscriptionAction,
} from "@/app/admin/subscriptions/actions";
import type { SubscriptionPlan } from "@/lib/db/schema";
import {
  DEFAULT_OCR_QUOTA,
  defaultGrantDurationDays,
  PLAN_DEFAULT_OCR_QUOTA,
  SUBSCRIPTION_PLANS,
} from "@/lib/subscriptions/entitlement";

/**
 * S2 row-action dialogs (client). Which actions are offered follows the
 * DERIVED status (D4): none → Grant · active/expiring → Continue + Revoke ·
 * expired → Resume · revoked → Resume (restores frozen credits).
 *
 * Grants carry the S2 plan picker (monthly / weekly / weekly trial), an
 * editable OCR quota prefilled per plan (600 / 150 / 150), a term of
 * 7d / 30d / custom, and the admin-only contact details. Every POST is a
 * server action that re-gates requireAdmin and audit-logs in
 * lib/admin/subscriptions.
 */

type Mode = "grant" | "continue" | "resume" | "revoke" | null;

type DurationChoice = "7" | "30" | "custom";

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
    submit: "Grant subscription",
    hint: "Choose a plan and term. The OCR quota is editable — defaults are 600 monthly / 150 weekly.",
  },
  continue: {
    title: "Continue subscription",
    submit: "Renew subscription",
    hint: "Stacks one plan term on the current expiry — remaining days are preserved. Unused scans carry over.",
  },
  resume: {
    title: "Resume subscription",
    submit: "Resume subscription",
    hint: "Starts a fresh plan term now. Unused scans (and frozen days, if any) are restored into the new allowance.",
  },
  revoke: {
    title: "Revoke subscription",
    submit: "Revoke",
    hint: "Ends access immediately. Unused scans and leftover days are frozen and restored if you resume later.",
  },
};

function planLabel(plan: SubscriptionPlan): string {
  switch (plan) {
    case "monthly":
      return "Monthly";
    case "weekly":
      return "Weekly";
    case "trial-weekly":
      return "Weekly trial";
  }
}

function termLabel(plan: SubscriptionPlan): string {
  return plan === "monthly" ? "1 month" : "7 days";
}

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

  const [plan, setPlan] = useState<SubscriptionPlan>(row.plan ?? "monthly");
  const [quota, setQuota] = useState(
    String(row.ocrQuota ?? PLAN_DEFAULT_OCR_QUOTA[row.plan ?? "monthly"]),
  );
  const [duration, setDuration] = useState<DurationChoice>(
    defaultGrantDurationDays(row.plan ?? "monthly") === 7 ? "7" : "30",
  );
  const [customDays, setCustomDays] = useState("14");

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

  function choosePlan(next: SubscriptionPlan) {
    setPlan(next);
    setQuota(String(PLAN_DEFAULT_OCR_QUOTA[next]));
    setDuration(defaultGrantDurationDays(next) === 7 ? "7" : "30");
  }

  function openMode(next: Exclude<Mode, null>) {
    if (next === "grant") {
      const initialPlan = row.plan ?? "monthly";
      setPlan(initialPlan);
      setQuota(String(row.ocrQuota ?? PLAN_DEFAULT_OCR_QUOTA[initialPlan]));
      setDuration(defaultGrantDurationDays(initialPlan) === 7 ? "7" : "30");
      setCustomDays("14");
    }
    setMode(next);
  }

  function primaryLabel(action: Exclude<Mode, null>): string {
    if (action === "grant") return "Grant";
    if (action === "continue") return `Renew +${termLabel(row.plan ?? "monthly")}`;
    return "Resume";
  }

  if (!actions.primary && !actions.secondary) return null;

  return (
    <div className="flex justify-end gap-1.5">
      {actions.primary ? (
        <button
          type="button"
          onClick={() => openMode(actions.primary!)}
          className="min-h-9 rounded-full bg-[var(--hq-ink)] px-3.5 text-xs font-semibold text-white hover:opacity-90"
        >
          {primaryLabel(actions.primary)}
        </button>
      ) : null}
      {actions.secondary ? (
        <button
          type="button"
          onClick={() => openMode(actions.secondary!)}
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

              {mode === "grant" ? (
                <>
                  <div className="mt-4">
                    <label
                      htmlFor="sub-plan"
                      className="block text-[13px] font-semibold text-[var(--hq-ink-2)]"
                    >
                      Plan
                    </label>
                    <select
                      id="sub-plan"
                      name="plan"
                      value={plan}
                      onChange={(e) =>
                        choosePlan(e.target.value as SubscriptionPlan)
                      }
                      className="mt-1.5 h-11 w-full rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none focus:border-[var(--hq-ink-4)]"
                    >
                      {SUBSCRIPTION_PLANS.map((p) => (
                        <option key={p} value={p}>
                          {planLabel(p)} · default {PLAN_DEFAULT_OCR_QUOTA[p]}{" "}
                          scans
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="mt-4">
                    <label
                      htmlFor="sub-duration"
                      className="block text-[13px] font-semibold text-[var(--hq-ink-2)]"
                    >
                      Duration
                    </label>
                    <select
                      id="sub-duration"
                      name="duration"
                      value={duration}
                      onChange={(e) =>
                        setDuration(e.target.value as DurationChoice)
                      }
                      className="mt-1.5 h-11 w-full rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none focus:border-[var(--hq-ink-4)]"
                    >
                      <option value="7">7 days</option>
                      <option value="30">30 days</option>
                      <option value="custom">Custom…</option>
                    </select>
                    {duration === "custom" ? (
                      <input
                        name="customDays"
                        type="number"
                        min={1}
                        max={3650}
                        value={customDays}
                        onChange={(e) => setCustomDays(e.target.value)}
                        aria-label="Custom duration in days"
                        placeholder="Days"
                        className="mt-2 h-11 w-full rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none focus:border-[var(--hq-ink-4)]"
                      />
                    ) : null}
                  </div>
                </>
              ) : null}

              {mode === "revoke" ? null : (
                <div className="mt-4">
                  <label
                    htmlFor="sub-quota"
                    className="block text-[13px] font-semibold text-[var(--hq-ink-2)]"
                  >
                    OCR quota
                  </label>
                  <input
                    ref={quotaRef}
                    id="sub-quota"
                    name="quota"
                    type="text"
                    inputMode="numeric"
                    value={mode === "grant" ? quota : undefined}
                    defaultValue={
                      mode === "grant" ? undefined : row.ocrQuota ?? DEFAULT_OCR_QUOTA
                    }
                    onChange={
                      mode === "grant"
                        ? (e) => setQuota(e.target.value)
                        : undefined
                    }
                    className="mt-1.5 h-11 w-full rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none focus:border-[var(--hq-ink-4)]"
                  />
                </div>
              )}

              {mode === "grant" ? (
                <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="sub-contact-name"
                      className="block text-[13px] font-semibold text-[var(--hq-ink-2)]"
                    >
                      Contact name
                    </label>
                    <input
                      id="sub-contact-name"
                      name="contactName"
                      type="text"
                      maxLength={120}
                      defaultValue={row.contactName ?? ""}
                      className="mt-1.5 h-11 w-full rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none focus:border-[var(--hq-ink-4)]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="sub-contact-phone"
                      className="block text-[13px] font-semibold text-[var(--hq-ink-2)]"
                    >
                      Contact phone
                    </label>
                    <input
                      id="sub-contact-phone"
                      name="contactPhone"
                      type="tel"
                      maxLength={40}
                      defaultValue={row.contactPhone ?? ""}
                      className="mt-1.5 h-11 w-full rounded-[12px] border border-[var(--hq-line)] bg-[var(--hq-surface)] px-3 text-sm text-[var(--hq-ink)] outline-none focus:border-[var(--hq-ink-4)]"
                    />
                  </div>
                  <p className="text-[12px] text-[var(--hq-ink-3)] sm:col-span-2">
                    Contact details are admin-only — never shown to the member
                    or included in member-facing APIs.
                  </p>
                </div>
              ) : null}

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
