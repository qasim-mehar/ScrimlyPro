import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";

import {
  CAPACITY_MONTH_DAYS,
  CAPACITY_WEEK_DAYS,
  computeOcrCapacityAllocated,
  DEFAULT_OCR_CAPACITY_ALERT_PCT,
  DEFAULT_OCR_POOL_MONTHLY_CAPACITY,
  getOcrCapacityCounts,
  getOcrCapacityData,
} from "@/lib/admin/ocr-capacity";

import { testDb } from "./helpers/pg";

/**
 * OCR-capacity card (S2): the C1 pure math (allocated = monthly Σ +
 * weekly Σ × 30/7, vs the pool capacity, alert at/above the threshold
 * percent) plus the read-only DB aggregate that FEEDS it — through the admin
 * client seam mocked to a throwaway DB, the same harness as
 * tests/share/share-links.test.ts.
 *
 * There is no trial term: row-less users contribute 0, and both buckets are
 * ACTIVE rows only (expires_at > now).
 *
 * The pure tests inject fake counts — the DB only ever supplies numbers.
 */

const DAY_MS = 86_400_000;

/* --------------------------- pure math (C1) ------------------------------ */

describe("computeOcrCapacityAllocated — pure math", () => {
  const CAPACITY = DEFAULT_OCR_POOL_MONTHLY_CAPACITY; // 20,800
  const ALERT_PCT = DEFAULT_OCR_CAPACITY_ALERT_PCT; // 80

  it("§5: monthly 40×500 + weekly 10×500 (7×150... shape) → weekly normalized ×30/7", () => {
    // weekly Σ 5,000 per 7-day term → 5000 × 30/7 = 21428.57 → rounded 21429.
    const out = computeOcrCapacityAllocated({
      monthlyQuotaSum: 40 * 500,
      weeklyQuotaSum: 10 * 500,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.weeklyMonthlyEquivalent).toBe(21_429);
    expect(out.allocated).toBe(20_000 + 21_429);
    expect(out.pct).not.toBeNull();
    expect(out.pct!).toBeGreaterThan(100);
    expect(out.alert).toBe(true);
  });

  it("weekly-only fleet: monthly 0, weekly 700 → equivalent 3000, allocated 3000", () => {
    const out = computeOcrCapacityAllocated({
      monthlyQuotaSum: 0,
      weeklyQuotaSum: 700,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.weeklyMonthlyEquivalent).toBe(3_000);
    expect(out.allocated).toBe(3_000);
    expect(out.alert).toBe(false);
  });

  it("weekly normalization rounds to the nearest scan (1 → round(30/7) = 4)", () => {
    const out = computeOcrCapacityAllocated({
      monthlyQuotaSum: 0,
      weeklyQuotaSum: 1,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.weeklyMonthlyEquivalent).toBe(4);
  });

  it("boundary: allocated at EXACTLY 80% of capacity → alert ON (>=)", () => {
    // Integer-safe threshold: 20800 × 80 / 100 = 16640 exactly.
    const out = computeOcrCapacityAllocated({
      monthlyQuotaSum: 16_640,
      weeklyQuotaSum: 0,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.pct).toBe(80);
    expect(out.alert).toBe(true);
  });

  it("just under the threshold → no alert", () => {
    const out = computeOcrCapacityAllocated({
      monthlyQuotaSum: 16_639,
      weeklyQuotaSum: 0,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.alert).toBe(false);
  });

  it("§5: 0 users → allocated 0, pct 0, no alert — no divide-by-zero anywhere", () => {
    const out = computeOcrCapacityAllocated({
      monthlyQuotaSum: 0,
      weeklyQuotaSum: 0,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.allocated).toBe(0);
    expect(out.pct).toBe(0);
    expect(out.alert).toBe(false);
  });

  it("breakdown echoes both buckets separately (no merge)", () => {
    const out = computeOcrCapacityAllocated({
      monthlyQuotaSum: 750,
      weeklyQuotaSum: 350,
      capacity: CAPACITY,
      alertPct: ALERT_PCT,
    });
    expect(out.monthlyQuotaSum).toBe(750);
    expect(out.weeklyQuotaSum).toBe(350);
    expect(out.weeklyMonthlyEquivalent).toBe(1_500);
    expect(out.allocated).toBe(2_250);
  });

  it("capacity ≤ 0 is a misconfiguration: pct is null (never invented), no alert, no divide-by-zero", () => {
    const zero = computeOcrCapacityAllocated({
      monthlyQuotaSum: 5_000,
      weeklyQuotaSum: 700,
      capacity: 0,
      alertPct: ALERT_PCT,
    });
    expect(zero.pct).toBeNull();
    expect(zero.alert).toBe(false);
    expect(zero.allocated).toBe(8_000);

    const negative = computeOcrCapacityAllocated({
      monthlyQuotaSum: 5_000,
      weeklyQuotaSum: 0,
      capacity: -1,
      alertPct: ALERT_PCT,
    });
    expect(negative.pct).toBeNull();
    expect(negative.alert).toBe(false);
  });

  it("the constant defaults are pinned — never restated ad hoc", () => {
    expect(DEFAULT_OCR_POOL_MONTHLY_CAPACITY).toBe(20_800);
    expect(DEFAULT_OCR_CAPACITY_ALERT_PCT).toBe(80);
    expect(CAPACITY_MONTH_DAYS).toBe(30);
    expect(CAPACITY_WEEK_DAYS).toBe(7);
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

const U_MONTHLY_1 = "a1a1a1a1-1111-4111-8111-111111111111";
const U_MONTHLY_2 = "a1a1a1a1-2222-4222-8222-222222222222";
const U_WEEKLY_1 = "b2b2b2b2-1111-4111-8111-333333333333";
const U_TRIAL_WEEKLY_1 = "b2b2b2b2-2222-4222-8222-444444444444";
const U_ADMIN = "c3c3c3c3-1111-4111-8111-555555555555";
const U_REVOKED = "d4d4d4d4-1111-4111-8111-666666666666";
const U_EXPIRED = "e5e5e5e5-1111-4111-8111-777777777777";
// Subscriptions.granted_by FKs to auth.users — the platform admin is the
// granter.
const GRANTED_BY = U_ADMIN;

/** auth.users insert (the migration's trigger mints profiles role='user'). */
async function seedUser(userId: string): Promise<void> {
  await state.db!.execute(
    sql`insert into auth.users (id, email) values (${userId}, ${userId + "@test.dev"}) on conflict (id) do nothing`,
  );
}

async function seedSubscription(input: {
  userId: string;
  plan: "monthly" | "weekly" | "trial-weekly";
  ocrQuota: number;
  status?: "active" | "revoked";
  /** Days from NOW; negative = in the past. */
  expiresInDays?: number;
}): Promise<void> {
  const now = Date.now();
  const expires = new Date(now + (input.expiresInDays ?? 30) * DAY_MS);
  await state.db!.insert(schema.subscriptions).values({
    userId: input.userId,
    plan: input.plan,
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
    U_MONTHLY_1,
    U_MONTHLY_2,
    U_WEEKLY_1,
    U_TRIAL_WEEKLY_1,
    U_ADMIN,
    U_REVOKED,
    U_EXPIRED,
  ]) {
    await seedUser(u);
  }

  // Monthly fleet: 500 + 750 = 1250.
  await seedSubscription({ userId: U_MONTHLY_1, plan: "monthly", ocrQuota: 500 });
  await seedSubscription({ userId: U_MONTHLY_2, plan: "monthly", ocrQuota: 750 });

  // Weekly fleet: 150 + 150 = 300 (both weekly and trial-weekly normalize).
  await seedSubscription({
    userId: U_WEEKLY_1,
    plan: "weekly",
    ocrQuota: 150,
    expiresInDays: 7,
  });
  await seedSubscription({
    userId: U_TRIAL_WEEKLY_1,
    plan: "trial-weekly",
    ocrQuota: 150,
    expiresInDays: 7,
  });

  // Platform admin, no row: contributes nothing (no row = no allocation).
  await state.db!.execute(
    sql`update profiles set role = 'admin' where id = ${U_ADMIN}::uuid`,
  );

  // Revoked row: free tier (D4) — excluded from both sums.
  await seedSubscription({
    userId: U_REVOKED,
    plan: "monthly",
    ocrQuota: 900,
    status: "revoked",
  });

  // Row still stored 'active' but already past expires_at: EXPIRED is
  // derived (D4) — contributes 0.
  await seedSubscription({
    userId: U_EXPIRED,
    plan: "weekly",
    ocrQuota: 500,
    expiresInDays: -1,
  });
});

afterEach(async () => {
  await state.cleanup?.();
  state.db = undefined;
  state.cleanup = undefined;
});

describe("getOcrCapacityCounts — seeded aggregate", () => {
  it("monthly Σ = 1250, weekly Σ = 300 over active rows only", async () => {
    const counts = await getOcrCapacityCounts();
    expect(counts.monthlyQuotaSum).toBe(1250);
    expect(counts.weeklyQuotaSum).toBe(300); // weekly 150 + trial-weekly 150
  });

  it("§5 no double counting: revoked and derived-expired rows contribute 0", async () => {
    const counts = await getOcrCapacityCounts();
    // Revoked 900 (monthly) and expired 500 (weekly) are outside both sums.
    expect(counts.monthlyQuotaSum).toBe(1250);
    expect(counts.weeklyQuotaSum).toBe(300);
  });

  it("counts feed the pure math: monthly Σ + weekly Σ × 30/7 vs capacity", async () => {
    const counts = await getOcrCapacityCounts();
    const out = computeOcrCapacityAllocated({
      monthlyQuotaSum: counts.monthlyQuotaSum,
      weeklyQuotaSum: counts.weeklyQuotaSum,
      capacity: DEFAULT_OCR_POOL_MONTHLY_CAPACITY,
      alertPct: DEFAULT_OCR_CAPACITY_ALERT_PCT,
    });
    // round(300 × 30/7) = round(1285.71) = 1286.
    expect(out.weeklyMonthlyEquivalent).toBe(1286);
    expect(out.allocated).toBe(1250 + 1286);
    expect(out.alert).toBe(false); // 2536 ≪ 80% of 20800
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
    expect(out.monthlyQuotaSum).toBe(1250);
    expect(out.weeklyQuotaSum).toBe(300);
    expect(out.weeklyMonthlyEquivalent).toBe(1286);
    expect(out.alert).toBe(false);
  });

  it("env overrides reach the math: capacity 1000, alert 50% → the seed crosses the threshold", async () => {
    vi.stubEnv("OCR_POOL_MONTHLY_CAPACITY", "1000");
    vi.stubEnv("OCR_CAPACITY_ALERT_PCT", "50");
    const out = await getOcrCapacityData();
    expect(out.capacity).toBe(1000);
    expect(out.alertPct).toBe(50);
    // allocated 2536 ≥ 50% of 1000 → alert.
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
