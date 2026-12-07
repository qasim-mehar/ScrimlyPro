"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { LogOutIcon } from "@/components/app/icons";
import { StatusChip } from "@/components/app/ui";

/**
 * S2 viewer plan as the account menu receives it (server-computed — the
 * client never fetches entitlement state).
 */
export type AccountPlan = {
  tier: "paid" | "free" | "admin";
  label: string;
  /** Optional detail line (e.g. "until 12/24" or scans left). */
  detail?: string | null;
  /** Remaining scans this period (paid tier; null = unknown/unlimited). */
  callsLeft?: number | null;
};

/**
 * Neon ring styles per tier (D11): paid = neon lime glow, free/admin =
 * current style (no ring). STATIC box-shadow accents only — no animation, so
 * prefers-reduced-motion is respected by construction.
 */
const PLAN_RING: Record<AccountPlan["tier"], string> = {
  paid:
    "shadow-[0_0_0_2px_var(--color-dash-neon-lime),0_0_10px_rgba(163,230,53,0.55)]",
  free: "",
  admin: "",
};

/**
 * Avatar account menu for the app shells (dashboard top bar, admin shell).
 * The email is display-only (server-known wherever the shell is mounted);
 * sign-out posts to /api/auth/logout and returns to /login. Closes on
 * outside click and Escape, mirrors the dash-* light world, and sizes its
 * hit areas to the 40px touch floor.
 *
 * Anonymous/unknown identity is pinned honest: with no known email this
 * renders a neutral "Sign in" link — never a fabricated identity such as
 * a hardcoded "Account" label, and no sign-out affordance.
 */
export function AccountMenu({
  email,
  plan,
}: {
  email: string | null;
  /** Optional S1 plan chip (dashboard mounts it; the admin shell does not). */
  plan?: AccountPlan | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const displayEmail = email?.trim() ? email.trim() : null;
  if (!displayEmail) {
    return (
      <Link
        href="/login"
        className="inline-flex min-h-10 items-center rounded-full bg-dash-ink px-4 text-sm font-semibold text-white transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dash-ink"
      >
        Sign in
      </Link>
    );
  }

  const initial = displayEmail.charAt(0).toUpperCase();

  async function signOut() {
    setBusy(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      router.push("/login");
      router.refresh();
    }
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={open ? "Close account menu" : "Open account menu"}
        onClick={() => {
          setOpen((v) => !v);
        }}
        className={`flex size-10 items-center justify-center rounded-full bg-dash-ink text-sm font-bold text-white transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dash-ink ${
          plan ? PLAN_RING[plan.tier] : ""
        }`}
      >
        {initial}
      </button>

      {open ? (
        <div
          role="menu"
          aria-label="Account"
          className="absolute right-0 top-full z-40 mt-2 w-60 rounded-dash-sm border border-dash-line bg-dash-surface p-1.5 shadow-[0_8px_24px_rgba(0,0,0,0.12)]"
        >
          <div className="border-b border-dash-bg px-3 pb-2.5 pt-2">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-dash-ink3">
              Signed in as
            </p>
            <p className="mt-0.5 truncate text-sm font-semibold text-dash-ink">
              {displayEmail}
            </p>
            {/* S2 plan chip row: server-computed, display-only. */}
            {plan ? (
              <div className="mt-1.5 flex items-center gap-1.5">
                <StatusChip
                  tone={plan.tier === "paid" ? "live" : "neutral"}
                >
                  {plan.label}
                </StatusChip>
                {plan.detail ? (
                  <span className="truncate text-[11px] text-dash-ink3">
                    {plan.detail}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              void signOut();
            }}
            className="mt-1 flex min-h-10 w-full items-center gap-2 rounded-dash-chip px-3 text-sm font-semibold text-dash-ink2 transition-colors hover:bg-dash-bg hover:text-dash-ink disabled:opacity-40"
          >
            <LogOutIcon width="16" height="16" />
            {busy ? "Signing out…" : "Sign out"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
