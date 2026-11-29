import type { subscriptions, SubscriptionStatus as StoredSubscriptionStatus } from "@/lib/db/schema";

/**
 * S1 entitlement core (ERD §8) — PURE: no DB, no env, `now` injected.
 * `lib/subscriptions/**` contains only pure functions and withUserDb
 * readers and imports nothing from lib/admin (the ESLint perimeter).
 *
 * Entitlement precedence chain (D12 → D2/D3 → D7 → D8):
 *   platform-admin override (unlimited) → paid (active row,
 *   expires_at > now) → trial (now < TRIAL_ENDS_AT) → free.
 */

/** The drizzle row shape (`lib/db/schema.ts`). */
export type SubscriptionRow = typeof subscriptions.$inferSelect;

/**
 * Trial anchor: 2027-01-01T00:00:00+05:00 (Asia/Karachi) — D7. Stored as a
 * fixed instant; all comparisons happen in UTC against this instant.
 */
export const TRIAL_ENDS_AT = new Date("2027-01-01T00:00:00+05:00");

/** Trial users get 500 successful OCR calls per CALENDAR month (D7). */
export const TRIAL_OCR_QUOTA = 500;

/** Admin-set quota default (D6). */
export const DEFAULT_OCR_QUOTA = 500;

/** Server-side bounds for the admin quota input (D6). */
export const OCR_QUOTA_MIN = 1;
export const OCR_QUOTA_MAX = 10_000;

export type EntitlementTier = "trial" | "paid" | "free" | "admin";

export type Entitlement = {
  tier: EntitlementTier;
  aiEnabled: boolean;
  /** null = unlimited (platform admin only). */
  ocrAllowance: number | null;
  /** Usage is counted from here (live COUNT over usage_events). */
  ocrWindowStart: Date | null;
  /** Paid expiry or trial end — null for free/admin. */
  expiringAt: Date | null;
  /** false → FREE_AESTHETIC_IDS only (non-free skins stay visible, dimmed,
   *  with a PRO badge). */
  allGraphics: boolean;
};

/** Whole-UTC-day constant for the day math below. */
const DAY_MS = 86_400_000;

/** The subscribed-tier check: row active AND not yet past its expiry. */
function isActiveAt(sub: SubscriptionRow, now: Date): boolean {
  return sub.status === "active" && new Date(sub.expiresAt).getTime() > now.getTime();
}

/**
 * Resolve the caller's entitlement. Pure — the caller supplies `now` and
 * the server-verified platform-admin bit (isPlatformAdmin(userId),
 * lib/auth/platform-role.ts — never a cookie/header/client state).
 *
 * - admin override: unlimited AI, all graphics, no subscription needed (D12).
 *   The override keys on the EFFECTIVE identity: an impersonating admin sees
 *   the TARGET member's true plan because callers pass the effective user's
 *   own isPlatformAdmin result (identity law).
 * - paid: status 'active' AND expires_at > now. The allowance is the row's
 *   ocr_quota (TOTAL, carry-in included); usage counts from period_started_at.
 * - trial: NO subscription row AND before the Karachi midnight anchor
 *   (D7) — 500 calls per calendar month. A user WITH a lapsed row never
 *   falls back to the trial: D4's cancel law ("silence at expiry = cancel —
 *   the user becomes free") and the revoke action only mean something if
 *   cancelling actually removes access; the §5 acceptance matrix pins this
 *   (paid expired-by-1ms → 403 SUBSCRIPTION_REQUIRED). Resume/renew restores.
 * - free: post-trial with no row, OR any non-active row (expired/revoked) —
 *   no AI, free graphics only (D8).
 */
export function resolveEntitlement(input: {
  sub: SubscriptionRow | null;
  now: Date;
  isPlatformAdmin: boolean;
}): Entitlement {
  const { sub, now, isPlatformAdmin } = input;

  if (isPlatformAdmin) {
    return {
      tier: "admin",
      aiEnabled: true,
      ocrAllowance: null,
      ocrWindowStart: null,
      expiringAt: null,
      allGraphics: true,
    };
  }

  if (sub && isActiveAt(sub, now)) {
    return {
      tier: "paid",
      aiEnabled: true,
      ocrAllowance: sub.ocrQuota,
      ocrWindowStart: new Date(sub.periodStartedAt),
      expiringAt: new Date(sub.expiresAt),
      allGraphics: true,
    };
  }

  // Trial is the never-subscribed experience (D7). Any existing row that is
  // not active-and-future is a CANCEL (D4) — expired or revoked rows land
  // here as free, never as trial.
  if (!sub && now.getTime() < TRIAL_ENDS_AT.getTime()) {
    return {
      tier: "trial",
      aiEnabled: true,
      ocrAllowance: TRIAL_OCR_QUOTA,
      ocrWindowStart: monthStart(now),
      expiringAt: TRIAL_ENDS_AT,
      allGraphics: true,
    };
  }

  return {
    tier: "free",
    aiEnabled: false,
    ocrAllowance: null,
    ocrWindowStart: null,
    expiringAt: null,
    allGraphics: false,
  };
}

/**
 * Admin-console subscription state, DERIVED (D4): 'expired' is never stored.
 *   none     — no row (never subscribed)
 *   active   — row active, more than 7 days left
 *   expiring — row active, ≤ 7 days left (still > now)
 *   expired  — row active but expires_at ≤ now (silence = cancel)
 *   revoked  — row status 'revoked'
 */
export type DerivedSubscriptionStatus =
  | "none"
  | "active"
  | "expiring"
  | "expired"
  | "revoked";

/** The expiring window boundary (D9): exactly 7 days counts as expiring. */
export const EXPIRING_WINDOW_DAYS = 7;

export function deriveSubscriptionStatus(
  sub: Pick<SubscriptionRow, "status" | "expiresAt"> | null,
  now: Date,
): DerivedSubscriptionStatus {
  if (!sub) return "none";
  const stored: StoredSubscriptionStatus = sub.status;
  if (stored === "revoked") return "revoked";
  const expiresMs = new Date(sub.expiresAt).getTime();
  if (expiresMs <= now.getTime()) return "expired";
  if (expiresMs - now.getTime() <= EXPIRING_WINDOW_DAYS * DAY_MS) {
    return "expiring";
  }
  return "active";
}

/** Whole UTC days left in the trial, floored at 0 (D7/D11). */
export function trialDaysLeft(now: Date): number {
  const raw = (TRIAL_ENDS_AT.getTime() - now.getTime()) / DAY_MS;
  return Math.max(0, Math.ceil(raw));
}

/**
 * Calendar-month window start for the trial meter (UTC): usage counted from
 * the first instant of the current UTC month.
 */
export function monthStart(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
  );
}

/**
 * Calendar-month addition with month-end clamping (D3): Jan 31 + 1 month =
 * Feb 28 (or Feb 29 in a leap year); Nov 30 + 1 = Dec 30; Feb 29 + 1 = Mar 29.
 * Time-of-day is preserved. Hand-rolled — no date-fns (zero new deps).
 */
export function addMonths(instant: Date, months: number): Date {
  const y = instant.getUTCFullYear();
  const m = instant.getUTCMonth();
  const d = instant.getUTCDate();
  const targetMonthIndex = m + months;
  const targetYear = y + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;
  // Day 0 of the NEXT month = last day of the target month (clamps 31→28/29).
  const daysInTargetMonth = new Date(
    Date.UTC(targetYear, normalizedMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(d, daysInTargetMonth);
  return new Date(
    Date.UTC(
      targetYear,
      normalizedMonth,
      clampedDay,
      instant.getUTCHours(),
      instant.getUTCMinutes(),
      instant.getUTCSeconds(),
      instant.getUTCMilliseconds(),
    ),
  );
}
