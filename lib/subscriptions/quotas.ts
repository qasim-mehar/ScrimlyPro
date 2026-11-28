import { and, eq, gte, sql } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import { usageEvents } from "@/lib/db/schema";
import { QuotaExceededError } from "@/lib/orgs/quotas";
import type { Entitlement } from "./entitlement";

/**
 * The entitlement-driven OCR quota gate (S1/D6). Supersedes
 * lib/orgs/quotas.assertOcrQuota for the AI gate: the LIMIT is the caller's
 * subscription allowance (admin-authored ocr_quota, or the trial's 500), the
 * COUNT is still the per-USER meter over usage_events (0014 law — counting
 * per-user across ALL orgs, tamper-proof under append-only RLS) — but the
 * window is the entitlement's `ocrWindowStart` (the subscription period
 * start for paid users, the calendar-month start for trial users) instead of
 * `date_trunc('month', now())`.
 *
 * `recordUsage` stays in lib/orgs/quotas: usage rows keep carrying org_id
 * for analytics. org_quotas.monthly_ocr_calls is vestigial (ERD §8);
 * org max_sessions enforcement is untouched.
 */

/**
 * Successful OCR calls for ONE USER since the entitlement window start.
 * Generalization of monthlyOcrCount (same shape, injected window).
 */
export async function countUserOcrSince(
  db: Db,
  userId: string,
  since: Date,
): Promise<number> {
  const rows = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(usageEvents)
    .where(
      and(
        eq(usageEvents.userId, userId),
        eq(usageEvents.kind, "ocr"),
        // timestamptz columns are drizzle mode:"string" — compare as ISO.
        gte(usageEvents.createdAt, since.toISOString()),
      ),
    );
  return rows[0]?.n ?? 0;
}

/**
 * The gate consumed by /api/ocr inside tx1. Unlimited callers (platform
 * admin, ocrAllowance = null) pass uncounted. Everyone else rejects at the
 * allowance with the SAME QuotaExceededError shape the route already maps
 * to the 409 QUOTA_EXCEEDED envelope (quota field intact).
 */
export async function assertEntitledOcrQuota(
  db: Db,
  userId: string,
  entitlement: Entitlement,
): Promise<void> {
  if (entitlement.ocrAllowance === null) return; // admin override (D12)
  const windowStart = entitlement.ocrWindowStart;
  if (!windowStart) return; // defensive: free tier never reaches the gate
  const used = await countUserOcrSince(db, userId, windowStart);
  if (used >= entitlement.ocrAllowance) {
    throw new QuotaExceededError("monthly_ocr_calls");
  }
}
