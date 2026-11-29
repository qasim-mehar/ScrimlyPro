import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";

import {
  computeOcrCapacityAllocated,
  DEFAULT_OCR_CAPACITY_ALERT_PCT,
  DEFAULT_OCR_POOL_MONTHLY_CAPACITY,
  getOcrCapacityCounts,
  getOcrCapacityData,
} from "@/lib/admin/ocr-capacity";
import {
  TRIAL_ENDS_AT,
  TRIAL_OCR_QUOTA,
} from "@/lib/subscriptions/entitlement";

import { testDb } from "./helpers/pg";

/**
 * OCR-capacity card (S1): the C1 pure math (allocated = paid Σ + eligible
 * trial users × the entitlement module's TRIAL_OCR_QUOTA, vs the pool
 * capacity, alert at/above the threshold percent) plus the read-only DB
 * aggregate that FEEDS it (active paid Σ, resolveEntitlement-exact trial
 * bucket) — through the admin client seam mocked to a throwaway DB, the
 * same harness as tests/share/share-links.test.ts.
 *
 * The pure tests inject fake counts — the DB only ever supplies numbers.
 */

const DAY_MS = 86_400_000;

/* --------------------------- pure math (C1) ------------------------------ */

describe("computeOcrCapacityAllocated — pure math", () => {
  const CAPACITY = DEFAULT_OCR_POOL_MONTHLY_CAPACITY; // 20,800
  const ALERT_PCT = DEFAULT_OCR_CAPACITY_ALERT_PCT; // 80

  it("§5: 40 paid @ 500 + 10 trial @ 500 vs 20800 → allocated 25000, pct > 100, alert", () => {
    const out = computeOcrCapacityAllocated({
      paidQuotaSum: 40 * 500,
      eligibleTrialUsers: 10,
      trialAllowance: 500,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.allocated).toBe(25_000);
    expect(out.pct).not.toBeNull();
    expect(out.pct!).toBeGreaterThan(100);
    expect(out.alert).toBe(true);
  });

  it("boundary: allocated at EXACTLY 80% of capacity → alert ON (>=)", () => {
    // Integer-safe threshold: 20800 × 80 / 100 = 16640 exactly.
    const out = computeOcrCapacityAllocated({
      paidQuotaSum: 16_640,
      eligibleTrialUsers: 0,
      trialAllowance: TRIAL_OCR_QUOTA,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.pct).toBe(80);
    expect(out.alert).toBe(true);
  });

  it("just under the threshold → no alert", () => {
    const out = computeOcrCapacityAllocated({
      paidQuotaSum: 16_639,
      eligibleTrialUsers: 0,
      trialAllowance: TRIAL_OCR_QUOTA,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.alert).toBe(false);
  });

  it("§5: 0 users → allocated 0, pct 0, no alert — no divide-by-zero anywhere", () => {
    const out = computeOcrCapacityAllocated({
      paidQuotaSum: 0,
      eligibleTrialUsers: 0,
      trialAllowance: TRIAL_OCR_QUOTA,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.allocated).toBe(0);
    expect(out.pct).toBe(0);
    expect(out.alert).toBe(false);
  });

  it("§5 trial-dead world (boundary passed): trial users contribute 0 — only paid counts", () => {
    const out = computeOcrCapacityAllocated({
      paidQuotaSum: 1_350,
      eligibleTrialUsers: 0,
      trialAllowance: TRIAL_OCR_QUOTA,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.allocated).toBe(1_350);
    expect(out.alert).toBe(false);
    expect(out.trialUsers).toBe(0);
  });

  it("mixed world: both buckets sum, breakdown echoes the inputs (no merge)", () => {
    const out = computeOcrCapacityAllocated({
      paidQuotaSum: 750,
      eligibleTrialUsers: 3,
      trialAllowance: 500,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.allocated).toBe(750 + 3 * 500);
    expect(out.paidQuotaSum).toBe(750);
    expect(out.trialUsers).toBe(3);
    expect(out.trialAllowance).toBe(500);
  });

  it("capacity ≤ 0 is a misconfiguration: pct is null (never invented), no alert, no divide-by-zero", () => {
    const zero = computeOcrCapacityAllocated({
      paidQuotaSum: 5_000,
      eligibleTrialUsers: 2,
      trialAllowance: 500,
      capacity: 0,
      alertPct: ALERT_PCT,
    });
    expect(zero.pct).toBeNull();
    expect(zero.alert).toBe(false);
    expect(zero.allocated).toBe(6_000);

    const negative = computeOcrCapacityAllocated({
      paidQuotaSum: 5_000,
      eligibleTrialUsers: 0,
      trialAllowance: 500,
      capacity: -1,
      alertPct: ALERT_PCT,
    });
    expect(negative.pct).toBeNull();
    expect(negative.alert).toBe(false);
  });

  it("the allowance constants come from the entitlement module — never restated", () => {
    // The defaults the card actually runs on (C1/C2 env fallbacks).
    expect(DEFAULT_OCR_POOL_MONTHLY_CAPACITY).toBe(20_800);
    expect(DEFAULT_OCR_CAPACITY_ALERT_PCT).toBe(80);
    // The trial side is the entitlement module's constant, imported once.
    expect(TRIAL_OCR_QUOTA).toBe(500);
    expect(TRIAL_ENDS_AT.getTime()).toBe(
      new Date("2027-01-01T00:00:00+05:00").getTime(),
    );
  });
});

/* ------------------------ DB aggregate (C3, SELECT-only) ------------------ */

const state = vi.hoisted(() => ({
  db: undefined as unknown as
    | Awaited<ReturnType<typeof testDb>>["db"]
    | undefined,
  cleanup: undefined as unknown as (() => Promise<void>) | undefined,
}));

// The admin-client seam → the CURRENT throwaway DB. getAdminDb() memoizes
// the drizzle instance in globalThis, which would go stale after the first
// test's cleanup (CONNECTION_ENDED on the next test) — so the mock targets
// admin-db itself, returning the per-test drizzle instance (the ONLY db
// touch this file makes is through lib/admin/ocr-capacity's getAdminDb()).
vi.mock("@/lib/admin/admin-db", () => ({
  getAdminDb: () => state.db!,
}));

const U_PAID_1 = "a1a1a1a1-1111-4111-8111-111111111111";
const U_PAID_2 = "a1a1a1a1-2222-4222-8222-222222222222";
const U_PAID_3 = "a1a1a1a1-3333-4333-8333-333333333333";
const U_TRIAL_1 = "b2b2b2b2-1111-4111-8111-444444444444";
const U_TRIAL_2 = "b2b2b2b2-2222-4222-8222-555555555555";
const U_ADMIN = "c3c3c3c3-1111-4111-8111-666666666666";
const U_REVOKED = "d4d4d4d4-1111-4111-8111-777777777777";
const U_EXPIRED = "e5e5e5e5-1111-4111-8111-888888888888";
// Subscriptions.granted_by FKs to auth.users — the platform admin is the
// granter (already seeded; role-excluded from the trial bucket, so the
// counts stay exact).
const GRANTED_BY = U_ADMIN;

/** auth.users insert (the migration's trigger mints profiles role='user'). */
async function seedUser(userId: string): Promise<void> {
  await state.db!.execute(
    sql`insert into auth.users (id, email) values (${userId}, ${userId + "@test.dev"}) on conflict (id) do nothing`,
  );
}

async function seedSubscription(input: {
  userId: string;
  ocrQuota: number;
  status?: "active" | "revoked";
  /** Days from NOW; negative = in the past. */
  expiresInDays?: number;
}): Promise<void> {
  const now = Date.now();
  const expires = new Date(now + (input.expiresInDays ?? 30) * DAY_MS);
  await state.db!.insert(schema.subscriptions).values({
    userId: input.userId,
    status: input.status ?? "active",
    periodStartedAt: new Date(now - 2 * DAY_MS).toISOString(),
    expiresAt: expires.toISOString(),
    ocrQuota: input.ocrQuota,
    grantedBy: GRANTED_BY,
  });
}

beforeEach(async () => {
  const t = await testDb();
  state.db = t.db;
  state.cleanup = t.cleanup;

  for (const u of [
    U_PAID_1,
    U_PAID_2,
    U_PAID_3,
    U_TRIAL_1,
    U_TRIAL_2,
    U_ADMIN,
    U_REVOKED,
    U_EXPIRED,
  ]) {
    await seedUser(u);
  }

  // Paid fleet: 500 + 750 + 100 = 1350 (active, expires in the future).
  await seedSubscription({ userId: U_PAID_1, ocrQuota: 500 });
  await seedSubscription({ userId: U_PAID_2, ocrQuota: 750 });
  await seedSubscription({ userId: U_PAID_3, ocrQuota: 100, expiresInDays: 1 });

  // Platform admin, no row: the D12 override tier is unlimited — NOT trial.
  await state.db!.execute(
    sql`update profiles set role = 'admin' where id = ${U_ADMIN}::uuid`,
  );

  // Revoked row: free tier (D4) — not paid, not trial.
  await seedSubscription({ userId: U_REVOKED, ocrQuota: 900, status: "revoked" });

  // Row still stored 'active' but already past expires_at: EXPIRED is
  // derived (D4) — the user is free, contributing 0 to the allocation.
  await seedSubscription({ userId: U_EXPIRED, ocrQuota: 500, expiresInDays: -1 });

  // U_TRIAL_1 / U_TRIAL_2: no subscription row — the trial bucket (when the
  // trial is live).
});

afterEach(async () => {
  await state.cleanup?.();
  state.db = undefined;
  state.cleanup = undefined;
});

describe("getOcrCapacityCounts — seeded aggregate", () => {
  it("paid Σ = 1350 over active rows only; trial bucket = row-less users minus admins", async () => {
    const counts = await getOcrCapacityCounts();
    expect(counts.paidQuotaSum).toBe(1350);

    // Durable across the 2027 trial boundary: while the trial is live the
    // two row-less non-admin users are eligible; once now() passes
    // TRIAL_ENDS_AT the SAME seed correctly contributes 0.
    if (Date.now() < TRIAL_ENDS_AT.getTime()) {
      expect(counts.eligibleTrialUsers).toBe(2);
    } else {
      expect(counts.eligibleTrialUsers).toBe(0);
    }
  });

  it("§5 no double counting: every user carrying a subscription row (active, revoked, or expired) is outside the trial bucket", async () => {
    const counts = await getOcrCapacityCounts();
    // 5 of the 8 users have a subscriptions row (PK user_id — one row max):
    // 3 paid + revoked + expired. Trial bucket can only be the other 2
    // (U_ADMIN excluded by role, not by a row).
    const trialCap = Date.now() < TRIAL_ENDS_AT.getTime() ? 2 : 0;
    expect(counts.eligibleTrialUsers).toBe(trialCap);
    expect(counts.paidQuotaSum).toBe(1350); // revoked 900 / expired 500 / admin excluded
  });

  it("counts feed the pure math: paid Σ + trial × TRIAL_OCR_QUOTA vs the configured capacity", async () => {
    const counts = await getOcrCapacityCounts();
    const trialLive = Date.now() < TRIAL_ENDS_AT.getTime();
    const out = computeOcrCapacityAllocated({
      paidQuotaSum: counts.paidQuotaSum,
      eligibleTrialUsers: counts.eligibleTrialUsers,
      trialAllowance: TRIAL_OCR_QUOTA,
      capacity: DEFAULT_OCR_POOL_MONTHLY_CAPACITY,
      alertPct: DEFAULT_OCR_CAPACITY_ALERT_PCT,
    });
    expect(out.allocated).toBe(1350 + (trialLive ? 2 : 0) * TRIAL_OCR_QUOTA);
    expect(out.alert).toBe(false); // 2350 (or 1350) ≪ 80% of 20800
  });
});

describe("getOcrCapacityData — env plumbing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults: capacity 20800 / alert 80% — the seeded allocation stays normal", async () => {
    const out = await getOcrCapacityData();
    expect(out.capacity).toBe(20_800);
    expect(out.alertPct).toBe(80);
    expect(out.paidQuotaSum).toBe(1350);
    expect(out.alert).toBe(false);
    expect(out.trialAllowance).toBe(TRIAL_OCR_QUOTA);
  });

  it("env overrides reach the math: capacity 1000, alert 50% → the seed crosses the threshold", async () => {
    vi.stubEnv("OCR_POOL_MONTHLY_CAPACITY", "1000");
    vi.stubEnv("OCR_CAPACITY_ALERT_PCT", "50");
    const out = await getOcrCapacityData();
    expect(out.capacity).toBe(1000);
    expect(out.alertPct).toBe(50);
    // 1350 paid alone ≥ 50% of 1000 → alert regardless of the trial bucket.
    expect(out.alert).toBe(true);
    expect(out.pct).not.toBeNull();
    expect(out.pct!).toBeGreaterThan(100);
  });

  it("garbage env values fall back to the defaults (never NaN-poison the card)", async () => {
    vi.stubEnv("OCR_POOL_MONTHLY_CAPACITY", "not-a-number");
    vi.stubEnv("OCR_CAPACITY_ALERT_PCT", "-5");
    const out = await getOcrCapacityData();
    expect(out.capacity).toBe(20_800);
    expect(out.alertPct).toBe(80);
  });
});
