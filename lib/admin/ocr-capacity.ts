import { sql } from "drizzle-orm";

import { getAdminDb } from "./admin-db";

/**
 * S2 OCR-capacity card data module (read-only).
 *
 * Every active subscription carries an OCR allowance. Monthly plans are
 * already monthly; weekly and trial-weekly plans are 7-day terms, so their
 * quota is normalized to a 30-day equivalent (`weekly × 30/7`) before it is
 * added to the monthly total. The whole fleet rides ONE free Gemini pool, so
 * the SUM of allocated allowances can quietly outgrow what the pool can
 * actually serve. This module computes that sum and hands it to the
 * dashboard card. There is no trial term: no row means no allocation.
 *
 * Confinement + law compliance (mirrors ./dashboard-queries.ts exactly):
 * - runs on the admin service client (getAdminDb) — callers have passed
 *   requireAdmin() on the page that renders the card;
 * - SELECT-only: nothing here writes to subscriptions, quotas, or usage —
 *   the card informs, it never gates;
 * - aggregate only: counts and sums, no user rows, no emails, no names.
 */

/** The sustainable monthly scan budget of the shared free pool (C1). */
export const DEFAULT_OCR_POOL_MONTHLY_CAPACITY = 20_800;

/** Allocated ≥ this percent of capacity puts the card in alert state (C2). */
export const DEFAULT_OCR_CAPACITY_ALERT_PCT = 80;

/** Days in the capacity normalization month for weekly plans (S2). */
export const CAPACITY_MONTH_DAYS = 30;
export const CAPACITY_WEEK_DAYS = 7;

/* ============================== Pure math (C1) ============================ */

export type OcrCapacityInput = {
  /** Σ ocr_quota over ACTIVE monthly subscriptions (expires_at > now). */
  monthlyQuotaSum: number;
  /** Σ ocr_quota over ACTIVE weekly + trial-weekly subscriptions. */
  weeklyQuotaSum: number;
  /** Monthly scans the shared pool can serve (OCR_POOL_MONTHLY_CAPACITY). */
  capacity: number;
  /** Alert threshold percent (OCR_CAPACITY_ALERT_PCT). */
  alertPct: number;
};

export type OcrCapacityAllocated = {
  /** Monthly-plan allocation (already a monthly number). */
  monthlyQuotaSum: number;
  /** Raw weekly-plan quota Σ (per 7-day term). */
  weeklyQuotaSum: number;
  /** weeklyQuotaSum × 30/7, rounded — the weekly plans' monthly equivalent. */
  weeklyMonthlyEquivalent: number;
  /** The headline number: monthlyQuotaSum + weeklyMonthlyEquivalent. */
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
  const weeklyMonthlyEquivalent = Math.round(
    (input.weeklyQuotaSum * CAPACITY_MONTH_DAYS) / CAPACITY_WEEK_DAYS,
  );
  const allocated = input.monthlyQuotaSum + weeklyMonthlyEquivalent;
  const computable = input.capacity > 0;
  const pct = computable ? (allocated / input.capacity) * 100 : null;
  const alert =
    computable &&
    allocated >= (input.capacity * input.alertPct) / 100;
  return {
    monthlyQuotaSum: input.monthlyQuotaSum,
    weeklyQuotaSum: input.weeklyQuotaSum,
    weeklyMonthlyEquivalent,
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
  monthlyQuotaSum: number;
  weeklyQuotaSum: number;
};

type Rows = Array<Record<string, unknown>>;

/**
 * Two scalar subqueries, one round trip (the getAdminNavData shape):
 * - monthly Σ: status 'active' AND expires_at > now AND plan 'monthly' —
 *   EXACTLY the isActiveAt branch of resolveEntitlement ('expired' is never
 *   stored, D4).
 * - weekly Σ: the same active predicate for plan 'weekly' or 'trial-weekly'
 *   (trial-weekly is mechanically a weekly plan — ERD §8). Revoked/expired
 *   rows and row-less users contribute 0.
 */
export async function getOcrCapacityCounts(): Promise<OcrCapacityCounts> {
  const db = getAdminDb();
  const res = (await db.execute(sql`
    select
      (select coalesce(sum(s.ocr_quota), 0)::int from subscriptions s
        where s.status = 'active' and s.expires_at > now()
          and s.plan = 'monthly') as monthly_quota_sum,
      (select coalesce(sum(s.ocr_quota), 0)::int from subscriptions s
        where s.status = 'active' and s.expires_at > now()
          and s.plan in ('weekly', 'trial-weekly')) as weekly_quota_sum
  `)) as unknown as Rows | { rows?: Rows };
  const row = (Array.isArray(res) ? res : res.rows ?? [])[0] ?? {};
  const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    monthlyQuotaSum: num(row.monthly_quota_sum),
    weeklyQuotaSum: num(row.weekly_quota_sum),
  };
}

/**
 * The card's data pass: DB sums feed the pure math; capacity + alert
 * threshold from the env (defaults per C1/C2).
 */
export async function getOcrCapacityData(): Promise<OcrCapacityAllocated> {
  const counts = await getOcrCapacityCounts();
  const config = ocrCapacityConfig();
  return computeOcrCapacityAllocated({
    monthlyQuotaSum: counts.monthlyQuotaSum,
    weeklyQuotaSum: counts.weeklyQuotaSum,
    capacity: config.capacity,
    alertPct: config.alertPct,
  });
}
