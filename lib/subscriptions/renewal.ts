import type { SubscriptionPlan } from "@/lib/db/schema";

import {
  addDays,
  addMonths,
  GRANT_DURATION_MAX_DAYS,
  GRANT_DURATION_MIN_DAYS,
  OCR_QUOTA_MAX,
  OCR_QUOTA_MIN,
  SUBSCRIPTION_PLANS,
  type SubscriptionRow,
} from "./entitlement";

/**
 * S1 renewal math (D5/D6) — PURE and pinned by tests. The admin server layer
 * (lib/admin/subscriptions.ts) computes `usedCalls` from usage_events, calls
 * this function, then writes the row + the audit event with the carried
 * numbers. Nothing here touches the DB, the clock, or the request.
 *
 * The semantics table lives in the S1 brief §4C and ERD §8:
 *
 * | action            | semantics                                                       |
 * |-------------------|-----------------------------------------------------------------|
 * | grant             | fresh term: expires = addMonths(now,1) for monthly, addDays(now,7) for weekly/trial-weekly; quota = input, period = now |
 * | continue (active) | expires' = addTerm(expires_at, plan) (stack — remaining days preserved); quota' = input + max(0, quota − used) |
 * | resume (expired)  | expires' = addTerm(now, plan); quota' = input + max(0, quota − used) |
 * | resume (revoked)  | expires' = addTerm(now, plan) + credit_days; quota' = input + credit_ocr; credits cleared |
 * | revoke            | status revoked; freeze credit_days = max(0, floor(days left)), credit_ocr = max(0, quota − used); expires_at kept for history |
 */

export type RenewalAction = "grant" | "continue" | "resume" | "revoke";

export type RenewalInput = {
  action: RenewalAction;
  /** The current row (null on grant). */
  sub: SubscriptionRow | null;
  /** COUNT(usage_events) since sub.period_started_at (0 on grant). */
  usedCalls: number;
  now: Date;
  /** Validated to [OCR_QUOTA_MIN, OCR_QUOTA_MAX]. */
  quotaInput: number;
  /** S2: the plan chosen on a GRANT; other actions inherit the row's plan. */
  plan?: SubscriptionPlan;
  /**
   * S2: explicit GRANT term length (7d / 30d / custom). When omitted the
   * plan's natural term applies (calendar month / 7 days). Continue/resume
   * always stack the plan term — this only defines a fresh grant.
   */
  durationDays?: number;
  note?: string | null;
};

export type RenewalCarried = {
  unusedCalls: number;
  restoredDays: number;
};

export type RenewalResult = {
  /** The writable columns (userId/grantedBy are set by the caller). */
  row: {
    plan: SubscriptionPlan;
    status: "active" | "revoked";
    periodStartedAt: Date;
    expiresAt: Date;
    ocrQuota: number;
    creditDays: number | null;
    creditOcr: number | null;
    note: string | null;
    updatedAt: Date;
  };
  carried: RenewalCarried;
};

/** Thrown when the admin quota input is outside [1, 10,000] or non-integer. */
export class InvalidQuotaInputError extends Error {
  constructor() {
    super(
      `quota must be a whole number between ${OCR_QUOTA_MIN} and ${OCR_QUOTA_MAX}`,
    );
    this.name = "InvalidQuotaInputError";
  }
}

/**
 * Thrown when "continue" targets a row past its expiry (QA m1): continue is
 * defined for ACTIVE rows only (§4C semantics table) — stacking a month onto
 * a past date would mint a broken row whose expiry is already behind us. The
 * expired path is RESUME.
 */
export class LapsedSubscriptionError extends Error {
  constructor() {
    super("subscription already expired — use resume instead of continue");
    this.name = "LapsedSubscriptionError";
  }
}

/** Thrown when an explicit grant term is non-integer or out of bounds. */
export class InvalidDurationInputError extends Error {
  constructor() {
    super(
      `duration must be a whole number of days between ${GRANT_DURATION_MIN_DAYS} and ${GRANT_DURATION_MAX_DAYS}`,
    );
    this.name = "InvalidDurationInputError";
  }
}

/** Thrown when an unknown subscription plan is passed to a grant. */
export class InvalidPlanInputError extends Error {
  constructor() {
    super(`plan must be one of ${SUBSCRIPTION_PLANS.join(", ")}`);
    this.name = "InvalidPlanInputError";
  }
}

const DAY_MS = 86_400_000;

function validatePlanInput(plan: SubscriptionPlan): void {
  if (!SUBSCRIPTION_PLANS.includes(plan)) {
    throw new InvalidPlanInputError();
  }
}

function validateQuotaInput(quotaInput: number): void {
  if (
    !Number.isInteger(quotaInput) ||
    quotaInput < OCR_QUOTA_MIN ||
    quotaInput > OCR_QUOTA_MAX
  ) {
    throw new InvalidQuotaInputError();
  }
}

function validateDurationInput(durationDays: number): void {
  if (
    !Number.isInteger(durationDays) ||
    durationDays < GRANT_DURATION_MIN_DAYS ||
    durationDays > GRANT_DURATION_MAX_DAYS
  ) {
    throw new InvalidDurationInputError();
  }
}

/** max(0, quota − used): the previous period's unused successful calls. */
function unusedCalls(quota: number, used: number): number {
  return Math.max(0, quota - used);
}

/**
 * One plan term from `from` (S2): monthly = calendar month (clamped by
 * addMonths); weekly / trial-weekly = exactly 7 days (addDays).
 */
function addTerm(from: Date, plan: SubscriptionPlan): Date {
  return plan === "monthly" ? addMonths(from, 1) : addDays(from, 7);
}

/**
 * Whole UTC days remaining at revoke, floored at 0 (negative = already
 * expired — nothing left to freeze).
 */
function leftoverDays(expiresAt: Date, now: Date): number {
  return Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / DAY_MS));
}

export function computeRenewal(input: RenewalInput): RenewalResult {
  const { action, sub, usedCalls, now, quotaInput } = input;
  validateQuotaInput(quotaInput);
  const updatedAt = now;
  const note = input.note?.trim() ? input.note.trim() : null;

  if (action === "grant") {
    // Fresh period. Prior usage does NOT count: the new meter starts at
    // period_started_at. Plan chooses the natural term; an explicit admin
    // duration (7d / 30d / custom) overrides it for this grant (S2).
    const plan = input.plan ?? "monthly";
    validatePlanInput(plan);
    if (input.durationDays !== undefined) validateDurationInput(input.durationDays);
    const expiresAt =
      input.durationDays !== undefined
        ? addDays(now, input.durationDays)
        : addTerm(now, plan);
    return {
      row: {
        plan,
        status: "active",
        periodStartedAt: now,
        expiresAt,
        ocrQuota: quotaInput,
        creditDays: null,
        creditOcr: null,
        note,
        updatedAt,
      },
      carried: { unusedCalls: 0, restoredDays: 0 },
    };
  }

  if (!sub) {
    throw new Error(`${action} requires an existing subscription row`);
  }

  if (action === "continue") {
    // Continue is defined for ACTIVE rows only: a lapsed row would stack a
    // month onto a past date (QA m1). Expired rows go through resume.
    if (new Date(sub.expiresAt).getTime() <= now.getTime()) {
      throw new LapsedSubscriptionError();
    }
    // Stack the term onto expires_at — remaining days are preserved. The
    // previous period's unused calls carry into the new allowance.
    const carried = unusedCalls(sub.ocrQuota, usedCalls);
    return {
      row: {
        plan: sub.plan,
        status: "active",
        periodStartedAt: now,
        expiresAt: addTerm(new Date(sub.expiresAt), sub.plan),
        ocrQuota: quotaInput + carried,
        creditDays: null,
        creditOcr: null,
        note,
        updatedAt,
      },
      carried: { unusedCalls: carried, restoredDays: 0 },
    };
  }

  if (action === "resume") {
    if (sub.status === "revoked") {
      // Restore the frozen leftover days + frozen unused calls, then clear
      // both credits (they are consumed, not copied).
      const days = Math.max(0, sub.creditDays ?? 0);
      const calls = Math.max(0, sub.creditOcr ?? 0);
      const base = addTerm(now, sub.plan);
      return {
        row: {
          plan: sub.plan,
          status: "active",
          periodStartedAt: now,
          expiresAt: new Date(base.getTime() + days * DAY_MS),
          ocrQuota: quotaInput + calls,
          creditDays: null,
          creditOcr: null,
          note,
          updatedAt,
        },
        carried: { unusedCalls: calls, restoredDays: days },
      };
    }
    // Expired (derived status) — the row is still stored 'active'. Unused
    // calls are computed LIVE from the row quota vs usage since the period
    // start; an expired row carries no stored credits (only a revoke freezes).
    const carried = unusedCalls(sub.ocrQuota, usedCalls);
    return {
      row: {
        plan: sub.plan,
        status: "active",
        periodStartedAt: now,
        expiresAt: addTerm(now, sub.plan),
        ocrQuota: quotaInput + carried,
        creditDays: null,
        creditOcr: null,
        note,
        updatedAt,
      },
      carried: { unusedCalls: carried, restoredDays: 0 },
    };
  }

  // revoke — freeze the credits (D5), keep expires_at for history.
  const days = leftoverDays(new Date(sub.expiresAt), now);
  const calls = unusedCalls(sub.ocrQuota, usedCalls);
  return {
    row: {
      plan: sub.plan,
      status: "revoked",
      periodStartedAt: new Date(sub.periodStartedAt),
      expiresAt: new Date(sub.expiresAt),
      ocrQuota: sub.ocrQuota,
      creditDays: days,
      creditOcr: calls,
      note,
      updatedAt,
    },
    carried: { unusedCalls: calls, restoredDays: days },
  };
}
