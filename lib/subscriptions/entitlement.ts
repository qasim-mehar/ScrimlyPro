import type {
  subscriptions,
  SubscriptionPlan,
  SubscriptionStatus as StoredSubscriptionStatus,
} from "@/lib/db/schema";

/**
 * S2 entitlement core (ERD §8) — PURE: no DB, no env, `now` injected.
 * `lib/subscriptions/**` contains only pure functions and withUserDb
 * readers and imports nothing from lib/admin (the ESLint perimeter).
 *
 * Entitlement precedence chain (S2, replaces S1's global free-access window):
 *   platform-admin override (unlimited) → active subscription (any plan,
 *   expires_at > now) → free (no access — there is NO fallback free tier).
 */

/** The drizzle row shape (`lib/db/schema.ts`). */
export type SubscriptionRow = typeof subscriptions.$inferSelect;

/** Admin-set quota default for a monthly grant (S2). */
export const DEFAULT_OCR_QUOTA = 600;

/** S2 plan catalogue + per-plan OCR defaults (admin-editable on every grant). */
export const SUBSCRIPTION_PLANS: readonly SubscriptionPlan[] = [
  "monthly",
  "weekly",
  "trial-weekly",
];

export const PLAN_DEFAULT_OCR_QUOTA: Record<SubscriptionPlan, number> = {
  monthly: 600,
  weekly: 150,
  "trial-weekly": 150,
};

/** Default grant term per plan: monthly is 30 days, weekly plans 7. */
export function defaultGrantDurationDays(plan: SubscriptionPlan): number {
  return plan === "monthly" ? 30 : 7;
}

/** Admin-granted term bounds (days) — 7d / 30d presets, custom in between. */
export const GRANT_DURATION_MIN_DAYS = 1;
export const GRANT_DURATION_MAX_DAYS = 3650;

/** Server-side bounds for the admin quota input (D6). */
export const OCR_QUOTA_MIN = 1;
export const OCR_QUOTA_MAX = 10_000;

export type EntitlementTier = "paid" | "free" | "admin";

export type Entitlement = {
  tier: EntitlementTier;
  aiEnabled: boolean;
  /** null = unlimited (platform admin only). */
  ocrAllowance: number | null;
  /** Usage is counted from here (live COUNT over usage_events). */
  ocrWindowStart: Date | null;
  /** Subscription expiry — null for free/admin. */
  expiringAt: Date | null;
  /** LEGACY reporting field, renamed from `allGraphics` for clarity —
   *  graphics are NO LONGER gated on entitlement (owner decision
   *  superseding S1/D8: every graphic is free for everyone, premium designs
   *  first). AI scans remain the paid difference. Nothing may consult this
   *  field to decide what a user can generate. */
  legacyAllGraphics: boolean;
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
 * - admin override: unlimited AI, no subscription needed (D12).
 *   The override keys on the EFFECTIVE identity: an impersonating admin sees
 *   the TARGET member's true plan because callers pass the effective user's
 *   own isPlatformAdmin result (identity law).
 * - paid: status 'active' AND expires_at > now, for ANY plan (monthly /
 *   weekly / trial-weekly). The allowance is the row's ocr_quota (TOTAL,
 *   carry-in included); usage counts from period_started_at.
 * - free: no row OR any non-active row (expired/revoked) — no AI (every
 *   graphic is nonetheless free for everyone). There is no global
 *   free-access fallback for AI: a user without an active subscription
 *   simply has no AI access.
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
      legacyAllGraphics: true,
    };
  }

  if (sub && isActiveAt(sub, now)) {
    return {
      tier: "paid",
      aiEnabled: true,
      ocrAllowance: sub.ocrQuota,
      ocrWindowStart: new Date(sub.periodStartedAt),
      expiringAt: new Date(sub.expiresAt),
      legacyAllGraphics: true,
    };
  }

  return {
    tier: "free",
    aiEnabled: false,
    ocrAllowance: null,
    ocrWindowStart: null,
    expiringAt: null,
    legacyAllGraphics: false,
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

/**
 * Whole-day addition with UTC field preservation (S2 weekly term). Unlike
 * addMonths there is no calendar clamp to apply — adding a fixed number of
 * days always lands on a real date (Feb 26 2028 + 7 = Mar 4 2028). Whole days
 * only: a fractional input is truncated so the term stays deterministic.
 */
export function addDays(instant: Date, days: number): Date {
  const wholeDays = Math.trunc(days);
  return new Date(instant.getTime() + wholeDays * DAY_MS);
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
