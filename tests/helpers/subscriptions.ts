import type { subscriptions } from "@/lib/db/schema";

/**
 * S1 subscription fixtures (fixtures BEFORE behavior tests). Pure builders +
 * five canonical states and fixed `now` constants — no fake timers anywhere:
 * every pure function under lib/subscriptions takes `now` as a parameter.
 */

export type SubscriptionRow = typeof subscriptions.$inferSelect;

/** Fixed clock for every pure-math pin (UTC). */
export const NOW = new Date("2026-06-15T10:30:00.000Z");

export const DAY_MS = 86_400_000;

export function iso(msFromNow: number): string {
  return new Date(NOW.getTime() + msFromNow).toISOString();
}

export const USER_A = "a1000000-0000-4000-8000-000000000001";
export const USER_B = "b2000000-0000-4000-8000-000000000002";
export const ADMIN_ID = "c3000000-0000-4000-8000-000000000003";

type Overrides = Partial<Omit<SubscriptionRow, "userId">> & {
  userId?: string;
};

/** Full-row builder: every field explicit, S1 defaults applied. */
export function makeSubscription(overrides: Overrides = {}): SubscriptionRow {
  const {
    userId = USER_A,
    plan = "monthly",
    status = "active",
    periodStartedAt = iso(-30 * DAY_MS),
    expiresAt = iso(30 * DAY_MS),
    ocrQuota = 500,
    creditDays = null,
    creditOcr = null,
    grantedBy = ADMIN_ID,
    note = null,
    contactName = null,
    contactPhone = null,
    updatedAt = NOW.toISOString(),
  } = overrides;
  return {
    userId,
    plan,
    status,
    periodStartedAt,
    expiresAt,
    ocrQuota,
    creditDays,
    creditOcr,
    grantedBy,
    note,
    contactName,
    contactPhone,
    updatedAt,
  };
}

/* The five canonical states (S1 test-plan fixtures). */

/** Row active with a comfortable month left. */
export function activeSubscription(overrides: Overrides = {}): SubscriptionRow {
  return makeSubscription({
    periodStartedAt: iso(-2 * DAY_MS),
    expiresAt: iso(30 * DAY_MS),
    ...overrides,
  });
}

/** Row active inside the 7-day expiring window (3 days left). */
export function expiringSubscription(overrides: Overrides = {}): SubscriptionRow {
  return makeSubscription({
    periodStartedAt: iso(-27 * DAY_MS),
    expiresAt: iso(3 * DAY_MS),
    ...overrides,
  });
}

/** Row still stored 'active' but expired one second ago (D4: derived, never
 *  stored). */
export function expiredSubscription(overrides: Overrides = {}): SubscriptionRow {
  return makeSubscription({
    periodStartedAt: iso(-31 * DAY_MS),
    expiresAt: iso(-1_000),
    ...overrides,
  });
}

/** Revoked row carrying frozen credits (the resume-restore fixture). */
export function revokedWithCredits(overrides: Overrides = {}): SubscriptionRow {
  return makeSubscription({
    status: "revoked",
    periodStartedAt: iso(-20 * DAY_MS),
    expiresAt: iso(10 * DAY_MS),
    creditDays: 10,
    creditOcr: 137,
    ...overrides,
  });
}

export const NO_SUBSCRIPTION: null = null;
