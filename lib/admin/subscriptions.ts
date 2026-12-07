import { sql, type SQL } from "drizzle-orm";

import type { SubscriptionPlan } from "@/lib/db/schema";

import { getAdminDb } from "./admin-db";
import { insertAuditRow } from "./audit";
import {
  computeRenewal,
  InvalidDurationInputError,
  InvalidPlanInputError,
  InvalidQuotaInputError,
  type RenewalAction,
} from "@/lib/subscriptions/renewal";
import {
  deriveSubscriptionStatus,
  type DerivedSubscriptionStatus,
} from "@/lib/subscriptions/entitlement";

/**
 * S1 subscription ADMIN server layer (D2/D5/D6). EVERY subscription write
 * lives here and ONLY here: this module runs on the service-role admin
 * client (getAdminDb) and is importable from app/admin/** + app/api/admin/**
 * alone (the existing ESLint perimeter — no new exceptions). Callers MUST
 * have passed requireAdmin() first (real identity); the module performs no
 * authorization of its own.
 *
 * Every write is: load row (service client) → compute usedCalls as a live
 * COUNT over usage_events (no aggregate columns — ERD §5) → call the PURE
 * computeRenewal (lib/subscriptions/renewal.ts) → write the row → append the
 * audit event with the carried metadata. 'expired' is never written (D4):
 * the derived status drives which action applies, never a stored flag.
 *
 * Audit actions (the five new append-only vocabulary):
 *   admin.subscription.grant / .continue / .resume / .revoke
 *     — actor = admin, target = user, metadata carries quota, expiresAt,
 *       note, carriedUnusedCalls, restoredDays.
 *   subscription.expired — cron-written (scripts/subscription-expiry-audit.mjs),
 *     actor null, dedup on action + target + metadata->>'expiresAt'. NOT
 *     written by this module.
 */

export type SubscriptionFilter =
  | "all"
  | "active"
  | "expiring"
  | "expired"
  | "revoked"
  | "free-never-subscribed";

export const SUBSCRIPTION_FILTERS: readonly SubscriptionFilter[] = [
  "all",
  "active",
  "expiring",
  "expired",
  "revoked",
  "free-never-subscribed",
];

export function parseSubscriptionFilter(value: unknown): SubscriptionFilter {
  return SUBSCRIPTION_FILTERS.includes(value as SubscriptionFilter)
    ? (value as SubscriptionFilter)
    : "all";
}

export type SubscriptionListRow = {
  userId: string;
  email: string | null;
  userCreatedAt: string;
  plan: SubscriptionPlan | null;
  storedStatus: "active" | "revoked" | null;
  derivedStatus: DerivedSubscriptionStatus;
  periodStartedAt: string | null;
  expiresAt: string | null;
  ocrQuota: number | null;
  creditDays: number | null;
  creditOcr: number | null;
  /** Live COUNT(usage_events) since period_started_at (0 without a row). */
  usedCalls: number;
  note: string | null;
  /** Operator follow-up details — admin perimeter ONLY (never member-facing). */
  contactName: string | null;
  contactPhone: string | null;
};

type Rows = Array<Record<string, unknown>>;

async function query(stmt: SQL): Promise<Rows> {
  const db = getAdminDb();
  const res = (await db.execute(stmt)) as unknown as Rows | { rows?: Rows };
  return Array.isArray(res) ? res : res.rows ?? [];
}

const num = (v: unknown, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * The subscriptions console listing: LEFT JOIN subscriptions onto auth.users
 * so never-subscribed users are listable (the D9 "free-never-subscribed"
 * filter), searched by email/id substring (mirrors getTenantList). The
 * derived status is computed in TS from the stored row via
 * deriveSubscriptionStatus — the DB never stores 'expired'.
 */
export async function listSubscriptions(input: {
  q: string;
  status: SubscriptionFilter;
}): Promise<SubscriptionListRow[]> {
  const needle = input.q.trim();
  // The filters are pure SQL predicates over the STORED row + now(); the
  // derived 'expiring'/'expired' states map onto expires_at windows (D4).
  const statusPredicate: Record<SubscriptionFilter, string> = {
    all: "s.user_id is not null",
    active:
      "s.status = 'active' and s.expires_at > now() and s.expires_at > now() + interval '7 days'",
    expiring:
      "s.status = 'active' and s.expires_at > now() and s.expires_at <= now() + interval '7 days'",
    expired: "s.status = 'active' and s.expires_at <= now()",
    revoked: "s.status = 'revoked'",
    "free-never-subscribed": "s.user_id is null",
  };
  const rows = await query(sql`
    select u.id, u.email, u.created_at,
           s.plan, s.status, s.period_started_at, s.expires_at,
           s.ocr_quota, s.credit_days, s.credit_ocr, s.note,
           s.contact_name, s.contact_phone,
           (select count(*)::int from usage_events ue
              where ue.user_id = u.id
                and ue.kind = 'ocr'
                and s.period_started_at is not null
                and ue.created_at >= s.period_started_at) as used_calls
    from auth.users u
    left join subscriptions s on s.user_id = u.id
    where (${needle}::text = ''
       or u.email ilike ${"%" + needle + "%"}
       or u.id::text = ${needle})
      and ${sql.raw(statusPredicate[input.status])}
    order by s.expires_at desc nulls last, u.created_at desc
    limit 200
  `);
  const now = new Date();
  return rows.map((r) => {
    // The row carries subscription fields only when the LEFT JOIN matched
    // (the SELECT exposes u.id, not s.user_id — presence of the stored
    // status is the hasRow signal).
    const hasRow = r.status != null && r.expires_at != null;
    const storedStatus = hasRow ? (String(r.status) as "active" | "revoked") : null;
    const row = hasRow
      ? {
          status: storedStatus!,
          expiresAt: String(r.expires_at),
        }
      : null;
    return {
      userId: String(r.id),
      email: (r.email as string | null) ?? null,
      userCreatedAt: new Date(r.created_at as string).toISOString(),
      plan: hasRow ? (String(r.plan) as SubscriptionPlan) : null,
      storedStatus,
      derivedStatus: deriveSubscriptionStatus(row, now),
      periodStartedAt: hasRow
        ? new Date(r.period_started_at as string).toISOString()
        : null,
      expiresAt: hasRow ? new Date(r.expires_at as string).toISOString() : null,
      ocrQuota: hasRow ? num(r.ocr_quota) : null,
      creditDays: hasRow && r.credit_days != null ? num(r.credit_days) : null,
      creditOcr: hasRow && r.credit_ocr != null ? num(r.credit_ocr) : null,
      usedCalls: num(r.used_calls),
      note: hasRow ? ((r.note as string | null) ?? null) : null,
      contactName: hasRow ? ((r.contact_name as string | null) ?? null) : null,
      contactPhone: hasRow ? ((r.contact_phone as string | null) ?? null) : null,
    };
  });
}

export class SubscriptionUserMissingError extends Error {
  constructor() {
    super("target user does not exist");
    this.name = "SubscriptionUserMissingError";
  }
}

export type SubscriptionWriteResult = {
  userId: string;
  plan: SubscriptionPlan;
  expiresAt: string;
  ocrQuota: number;
  carriedUnusedCalls: number;
  restoredDays: number;
};

const ACTION_AUDIT: Record<RenewalAction, string> = {
  grant: "admin.subscription.grant",
  continue: "admin.subscription.continue",
  resume: "admin.subscription.resume",
  revoke: "admin.subscription.revoke",
};

/**
 * The shared write pipeline for all four admin actions (QA m2: ONE
 * transaction — target check, row lock (FOR UPDATE), usage COUNT,
 * computeRenewal, upsert and the audit append commit atomically, so a
 * failure can never leave a mutated row without its audit event, and two
 * concurrent actions serialize on the row instead of racing their
 * computations). `now` is injected so tests pin the clock.
 */
async function applySubscriptionAction(input: {
  action: RenewalAction;
  adminUserId: string;
  userId: string;
  quotaInput: number;
  /** GRANT only: chosen plan + explicit term length (S2). */
  plan?: SubscriptionPlan;
  durationDays?: number;
  /** GRANT only: operator follow-up details (admin perimeter). */
  contactName?: string | null;
  contactPhone?: string | null;
  note: string | null;
  now: Date;
}): Promise<SubscriptionWriteResult> {
  const db = getAdminDb();

  return db.transaction(async (tx) => {
    const q = async (stmt: SQL): Promise<Rows> => {
      const res = (await tx.execute(stmt)) as unknown as Rows | { rows?: Rows };
      return Array.isArray(res) ? res : res.rows ?? [];
    };

    // Target existence: a clean typed error (the FK would reject anyway) —
    // never trust client input for the target.
    const target = await q(
      sql`select id from auth.users where id = ${input.userId}::uuid limit 1`,
    );
    if (target.length === 0) throw new SubscriptionUserMissingError();

    // Serialize concurrent admin actions on this user's row (QA m2); grants
    // for a not-yet-existing row serialize on the PK via ON CONFLICT.
    const rowRows = await q(
      sql`select user_id, plan, status, period_started_at, expires_at, ocr_quota,
                 credit_days, credit_ocr, granted_by, note,
                 contact_name, contact_phone, updated_at
          from subscriptions where user_id = ${input.userId}::uuid limit 1
          for update`,
    );
    const existing = rowRows[0];
    const sub = existing
      ? {
          userId: String(existing.user_id),
          plan: String(existing.plan) as SubscriptionPlan,
          status: String(existing.status) as "active" | "revoked",
          periodStartedAt: new Date(existing.period_started_at as string).toISOString(),
          expiresAt: new Date(existing.expires_at as string).toISOString(),
          ocrQuota: num(existing.ocr_quota),
          creditDays: existing.credit_days != null ? num(existing.credit_days) : null,
          creditOcr: existing.credit_ocr != null ? num(existing.credit_ocr) : null,
          grantedBy: String(existing.granted_by),
          note: (existing.note as string | null) ?? null,
          contactName: (existing.contact_name as string | null) ?? null,
          contactPhone: (existing.contact_phone as string | null) ?? null,
          updatedAt: new Date(existing.updated_at as string).toISOString(),
        }
      : null;

    // Live usage meter since the CURRENT period start (0 without a row).
    const usedRows = sub
      ? await q(
          sql`select count(*)::int as n from usage_events
              where user_id = ${input.userId}::uuid and kind = 'ocr'
                and created_at >= ${sub.periodStartedAt}::timestamptz`,
        )
      : [];
    const usedCalls = usedRows[0] ? num(usedRows[0].n) : 0;

    const { row, carried } = computeRenewal({
      action: input.action,
      sub,
      usedCalls,
      now: input.now,
      quotaInput: input.quotaInput,
      plan: input.plan,
      durationDays: input.durationDays,
      note: input.note,
    });

    // Contact details are editable on a GRANT and preserved on every other
    // action (continue/resume/revoke do not carry a contact form).
    const contactName =
      input.action === "grant"
        ? (input.contactName ?? null)
        : (sub?.contactName ?? null);
    const contactPhone =
      input.action === "grant"
        ? (input.contactPhone ?? null)
        : (sub?.contactPhone ?? null);

    await q(sql`
      insert into subscriptions
        (user_id, plan, status, period_started_at, expires_at, ocr_quota,
         credit_days, credit_ocr, granted_by, note,
         contact_name, contact_phone, updated_at)
      values (
        ${input.userId}::uuid, ${row.plan}, ${row.status},
        ${row.periodStartedAt.toISOString()}::timestamptz,
        ${row.expiresAt.toISOString()}::timestamptz,
        ${row.ocrQuota}, ${row.creditDays}, ${row.creditOcr},
        ${input.adminUserId}::uuid, ${row.note},
        ${contactName}, ${contactPhone},
        ${row.updatedAt.toISOString()}::timestamptz
      )
      on conflict (user_id) do update set
        plan = excluded.plan,
        status = excluded.status,
        period_started_at = excluded.period_started_at,
        expires_at = excluded.expires_at,
        ocr_quota = excluded.ocr_quota,
        credit_days = excluded.credit_days,
        credit_ocr = excluded.credit_ocr,
        granted_by = excluded.granted_by,
        note = excluded.note,
        contact_name = excluded.contact_name,
        contact_phone = excluded.contact_phone,
        updated_at = excluded.updated_at
    `);

    // The audit append joins the SAME transaction (append-only audit law —
    // QA m2): the row and its audit event commit together or not at all.
    await insertAuditRow(
      {
        actorUserId: input.adminUserId,
        action: ACTION_AUDIT[input.action],
        targetType: "user",
        targetId: input.userId,
        metadata: {
          quota: row.ocrQuota,
          expiresAt: row.expiresAt.toISOString(),
          note: row.note,
          carriedUnusedCalls: carried.unusedCalls,
          restoredDays: carried.restoredDays,
          action: input.action,
          plan: row.plan,
        },
      },
      tx,
    );

    return {
      userId: input.userId,
      plan: row.plan,
      expiresAt: row.expiresAt.toISOString(),
      ocrQuota: row.ocrQuota,
      carriedUnusedCalls: carried.unusedCalls,
      restoredDays: carried.restoredDays,
    };
  });
}

export {
  InvalidDurationInputError,
  InvalidPlanInputError,
  InvalidQuotaInputError,
};

export async function grantSubscription(input: {
  adminUserId: string;
  userId: string;
  quotaInput: number;
  plan?: SubscriptionPlan;
  durationDays?: number;
  contactName?: string | null;
  contactPhone?: string | null;
  note?: string | null;
  now: Date;
}): Promise<SubscriptionWriteResult> {
  return applySubscriptionAction({ ...input, action: "grant", note: input.note ?? null });
}

export async function continueSubscription(input: {
  adminUserId: string;
  userId: string;
  quotaInput: number;
  note?: string | null;
  now: Date;
}): Promise<SubscriptionWriteResult> {
  return applySubscriptionAction({ ...input, action: "continue", note: input.note ?? null });
}

export async function resumeSubscription(input: {
  adminUserId: string;
  userId: string;
  quotaInput: number;
  note?: string | null;
  now: Date;
}): Promise<SubscriptionWriteResult> {
  return applySubscriptionAction({ ...input, action: "resume", note: input.note ?? null });
}

export async function revokeSubscription(input: {
  adminUserId: string;
  userId: string;
  note?: string | null;
  now: Date;
}): Promise<SubscriptionWriteResult> {
  // Revoke freezes credits; the quota input is not part of a revoke — pass
  // the row's current quota so the freeze math sees it. computeRenewal
  // validates the input; the row quota is already within bounds.
  const rows = await query(
    sql`select ocr_quota from subscriptions where user_id = ${input.userId}::uuid limit 1`,
  );
  const quotaInput = rows[0] ? num(rows[0].ocr_quota, 500) : 500;
  return applySubscriptionAction({
    action: "revoke",
    adminUserId: input.adminUserId,
    userId: input.userId,
    quotaInput,
    note: input.note ?? null,
    now: input.now,
  });
}
