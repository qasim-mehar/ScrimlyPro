import { and, eq, gte, sql } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import { orgQuotas, sessions, usageEvents } from "@/lib/db/schema";

/**
 * Per-org quotas (M2). Advisory-HARD: enforced on write paths only, never on
 * a read path. Both checkers are cheap COUNTs meant to run INSIDE the
 * caller's withUserDb request transaction — no long transactions, no
 * external calls anywhere near them.
 *
 * OCR meter choice: a `usage_events` row per /api/ocr invocation (NOT a
 * match count). Rondo lobby exports inflate matches without OCR calls, and
 * re-OCR of the same draft match re-invokes the paid Gemini API — the route
 * invocation is the thing being limited. The meter is per-USER (month-total
 * across all orgs); the LIMIT is read from the org that owns the resource.
 * See M2 report §6 and the 0014 hardening migration.
 *
 * The session cap is a CALENDAR-MONTH cap (200/month by default), mirroring
 * the OCR meter's window: gte(createdAt, date_trunc('month', now())) on the
 * server clock, COUNTed at check time — no aggregate columns (ERD §5).
 * Still per-org, write-path-only; last month's sessions never count.
 * Migration 0041 bumps only untouched 100-defaults to 200.
 */

export type QuotaName = "max_sessions" | "monthly_ocr_calls";

/** Pilot upgrade copy (M2 brief): friendly, non-blocking, support contact. */
export const QUOTA_UPGRADE_COPY =
  "You've reached this organization's scrim limit for this month. Contact support to raise limits.";

export class QuotaExceededError extends Error {
  constructor(public quota: QuotaName) {
    super(`quota exceeded: ${quota}`);
  }
}

export type OrgQuota = {
  maxSessions: number;
  monthlyOcrCalls: number;
};

const DEFAULTS: OrgQuota = { maxSessions: 200, monthlyOcrCalls: 300 };

/**
 * The org's quota row (defaults when missing — pilot quotas are uniform;
 * owners/support raise them per org).
 */
export async function getOrgQuota(db: Db, orgId: string): Promise<OrgQuota> {
  const row = (
    await db
      .select({
        maxSessions: orgQuotas.maxSessions,
        monthlyOcrCalls: orgQuotas.monthlyOcrCalls,
      })
      .from(orgQuotas)
      .where(eq(orgQuotas.orgId, orgId))
      .limit(1)
  )[0];
  return row ?? { ...DEFAULTS };
}

/** Session-create gate: COUNT this calendar month's sessions for the org, reject at the limit. */
export async function assertSessionQuota(
  db: Db,
  orgId: string,
): Promise<OrgQuota> {
  const quota = await getOrgQuota(db, orgId);
  const rows = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(sessions)
    .where(
      and(
        eq(sessions.orgId, orgId),
        gte(sessions.createdAt, sql`date_trunc('month', now())`),
      ),
    );
  if ((rows[0]?.n ?? 0) >= quota.maxSessions) {
    throw new QuotaExceededError("max_sessions");
  }
  return quota;
}

/**
 * S1: the per-user calendar-month OCR gate that used to live here
 * (assertOcrQuota + monthlyOcrCount) is SUPERSEDED by
 * lib/subscriptions/quotas.ts (assertEntitledOcrQuota — per-subscription
 * allowance, entitlement-windowed count, still per-USER across orgs).
 * org_quotas.monthly_ocr_calls is vestigial for enforcement (ERD §8);
 * max_sessions stays live below.
 */

/** Append one usage row (the OCR meter). Runs in the caller's tx. */
export async function recordUsage(
  db: Db,
  orgId: string,
  userId: string,
  kind = "ocr",
): Promise<void> {
  await db.insert(usageEvents).values({ id: crypto.randomUUID(), orgId, userId, kind });
}
