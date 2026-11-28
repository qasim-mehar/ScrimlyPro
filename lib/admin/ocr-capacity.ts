import { sql } from "drizzle-orm";

import {
  TRIAL_ENDS_AT,
  TRIAL_OCR_QUOTA,
} from "@/lib/subscriptions/entitlement";

import { getAdminDb } from "./admin-db";

/**
 * S1 OCR-capacity card data module (read-only).
 *
 * Every user now carries a monthly OCR allowance (paid: the admin-authored
 * subscriptions.ocr_quota; trial: TRIAL_OCR_QUOTA until the Karachi-midnight
 * anchor; lapsed: none — D4/resolveEntitlement). The whole fleet rides ONE
 * free Gemini pool, so the SUM of allocated allowances can quietly outgrow
 * what the pool can actually serve. This module computes that sum and hands
 * it to the dashboard card.
 *
 * Confinement + law compliance (mirrors ./dashboard-queries.ts exactly):
 * - runs on the admin service client (getAdminDb) — callers have passed
 *   requireAdmin() on the page that renders the card;
 * - SELECT-only: nothing here writes to subscriptions, quotas, or usage —
 *   the card informs, it never gates;
 * - aggregate only: counts and sums, no user rows, no emails, no names;
 * - the allowance constants are IMPORTED from lib/subscriptions/entitlement
 *   (TRIAL_OCR_QUOTA, TRIAL_ENDS_AT) — never restated here (one source of
 *   truth; lib/subscriptions never imports lib/admin, the perimeter is
 *   one-way).
 */

/** The sustainable monthly scan budget of the shared free pool (C1). */
export const DEFAULT_OCR_POOL_MONTHLY_CAPACITY = 20_800;

/** Allocated ≥ this percent of capacity puts the card in alert state (C2). */
export const DEFAULT_OCR_CAPACITY_ALERT_PCT = 80;

/* ============================== Pure math (C1) ============================ */

export type OcrCapacityInput = {
  /** Σ ocr_quota over ACTIVE paid subscriptions (expires_at > now). */
  paidQuotaSum: number;
  /** Users with NO subscription row, before the trial boundary, not
   *  platform admins (the resolveEntitlement trial tier, aggregated). */
  eligibleTrialUsers: number;
  /** Per-trial-user allowance — the caller passes TRIAL_OCR_QUOTA. */
  trialAllowance: number;
  /** Monthly scans the shared pool can serve (OCR_POOL_MONTHLY_CAPACITY). */
  capacity: number;
  /** Alert threshold percent (OCR_CAPACITY_ALERT_PCT). */
  alertPct: number;
};

export type OcrCapacityAllocated = {
  /** Per-tier breakdown (C2): paid Σ and trial count × allowance. */
  paidQuotaSum: number;
  trialUsers: number;
  trialAllowance: number;
  /** The headline number: paidQuotaSum + trialUsers × trialAllowance. */
  allocated: number;
  capacity: number;
  /** allocated / capacity × 100 — null when capacity ≤ 0 (misconfiguration:
   *  the percent is NOT computable, so it is never invented — the same
   *  honesty rule as the gauge's successRateComputable). */
  pct: number | null;
  /** True at/above the threshold, integer-safe: compares against
   *  (capacity × alertPct / 100) so "exactly 80% → alert ON" holds without
   *  float noise (16640/20800 renders as 80 but alerts via this branch).
   *  Never true while pct is null — a misconfigured capacity cannot alert. */
  alert: boolean;
  /** The configured threshold, echoed for the card's footnote. */
  alertPct: number;
};

export function computeOcrCapacityAllocated(
  input: OcrCapacityInput,
): OcrCapacityAllocated {
  const allocated = input.paidQuotaSum + input.eligibleTrialUsers * input.trialAllowance;
  const computable = input.capacity > 0;
  const pct = computable ? (allocated / input.capacity) * 100 : null;
  const alert =
    computable &&
    allocated >= (input.capacity * input.alertPct) / 100;
  return {
    paidQuotaSum: input.paidQuotaSum,
    trialUsers: input.eligibleTrialUsers,
    trialAllowance: input.trialAllowance,
    allocated,
    capacity: input.capacity,
    pct,
    alert,
    alertPct: input.alertPct,
  };
}

/* ================================ Config ================================== */

/**
 * env float ≥ 0 with an honest fallback: missing/garbage falls back to the
 * default rather than NaN-poisoning the card.
 */
function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function ocrCapacityConfig(): { capacity: number; alertPct: number } {
  return {
    capacity: envNumber("OCR_POOL_MONTHLY_CAPACITY", DEFAULT_OCR_POOL_MONTHLY_CAPACITY),
    alertPct: envNumber("OCR_CAPACITY_ALERT_PCT", DEFAULT_OCR_CAPACITY_ALERT_PCT),
  };
}

/* ============================ DB aggregate (C3) =========================== */

export type OcrCapacityCounts = {
  paidQuotaSum: number;
  eligibleTrialUsers: number;
};

type Rows = Array<Record<string, unknown>>;

/**
 * Two scalar subqueries, one round trip (the getAdminNavData shape):
 * - paid Σ: status 'active' AND expires_at > now — EXACTLY the isActiveAt
 *   branch of resolveEntitlement ('expired' is never stored, D4).
 * - eligible trial users: NO subscription row AT ALL (resolveEntitlement's
 *   trial tier is `!sub` — a lapsed/revoked row means FREE, never trial, so
 *   lapsed users contribute 0, not their phantom allowance), before the
 *   TRIAL_ENDS_AT anchor (imported constant — single source of truth), and
 *   not platform admins (the D12 override tier is unlimited, not trial).
 * The subscriptions PK is user_id, and the trial predicate is a NOT EXISTS
 * on that same column — one user can never land in both buckets.
 */
export async function getOcrCapacityCounts(): Promise<OcrCapacityCounts> {
  const db = getAdminDb();
  const res = (await db.execute(sql`
    select
      (select coalesce(sum(s.ocr_quota), 0)::int from subscriptions s
        where s.status = 'active' and s.expires_at > now()) as paid_quota_sum,
      (select count(*)::int from auth.users u
        where now() < ${TRIAL_ENDS_AT.toISOString()}::timestamptz
          and not exists (select 1 from subscriptions sub where sub.user_id = u.id)
          and not exists (
            select 1 from profiles p where p.id = u.id and p.role = 'admin'
          )) as eligible_trial_users
  `)) as unknown as Rows | { rows?: Rows };
  const row = (Array.isArray(res) ? res : res.rows ?? [])[0] ?? {};
  const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    paidQuotaSum: num(row.paid_quota_sum),
    eligibleTrialUsers: num(row.eligible_trial_users),
  };
}

/**
 * The card's data pass: DB counts feed the pure math; the trial allowance
 * comes from the entitlement module (TRIAL_OCR_QUOTA), capacity + alert
 * threshold from the env (defaults per C1/C2).
 */
export async function getOcrCapacityData(): Promise<OcrCapacityAllocated> {
  const counts = await getOcrCapacityCounts();
  const config = ocrCapacityConfig();
  return computeOcrCapacityAllocated({
    paidQuotaSum: counts.paidQuotaSum,
    eligibleTrialUsers: counts.eligibleTrialUsers,
    trialAllowance: TRIAL_OCR_QUOTA,
    capacity: config.capacity,
    alertPct: config.alertPct,
  });
}
