import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { testDb } from "@/tests/helpers/pg";
import * as schema from "@/lib/db/schema";
import type { Db } from "@/lib/db/client";

/**
 * S1 admin server layer (lib/admin/subscriptions.ts) + the server-action
 * gates, against a throwaway DB via the repointed service-role client:
 *   - grant/continue/resume/revoke happy paths (row + carried metadata)
 *   - audit rows: admin.subscription.* with quota/expiresAt/note/carried
 *   - full revoke → resume credit-restoration round-trip over real
 *     usage_events rows
 *   - expiringSubscriptions window boundaries (≤7d, honest used/quota)
 *   - non-admin server action → the admin 404 law (NEXT_HTTP_ERROR_FALLBACK)
 *   - quota-input validation errors server-side
 */
const ADMIN = "aaaaaaaa-1111-1111-1111-111111111111";
const USER = "bbbbbbbb-2222-2222-2222-222222222222";

let authedUser: { id: string; email: string | null } | null = null;

vi.mock("@/lib/supabase/server", () => ({
  getAuthedUser: vi.fn(async () => authedUser),
  createServerSupabaseClient: vi.fn(async () => {
    throw new Error("Supabase env is not configured");
  }),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

let db: Db;
let cleanup: () => Promise<void>;
let now: Date;

const adminGlobals = globalThis as unknown as {
  __scrimlyAdminSql?: unknown;
  __scrimlyAdminDb?: unknown;
  __scrimlyPgSql?: unknown;
};

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  cleanup = t.cleanup;
  process.env.SUPABASE_DB_URL = t.url;
  process.env.AUDIT_SALT = "test-audit-salt";
  adminGlobals.__scrimlyAdminSql = undefined;
  adminGlobals.__scrimlyAdminDb = undefined;
  adminGlobals.__scrimlyPgSql = undefined;

  for (const [id, email] of [
    [ADMIN, "admin@test.dev"],
    [USER, "user@test.dev"],
  ] as const) {
    await db.execute(sql`insert into auth.users (id, email) values (${id}, ${email})`);
  }
  await db.execute(sql`update profiles set role = 'admin' where id = ${ADMIN}`);
  authedUser = { id: ADMIN, email: "admin@test.dev" };
  now = new Date();
});

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined as unknown as () => Promise<void>;
  adminGlobals.__scrimlyAdminSql = undefined;
  adminGlobals.__scrimlyAdminDb = undefined;
  adminGlobals.__scrimlyPgSql = undefined;
  delete process.env.SUPABASE_DB_URL;
  delete process.env.AUDIT_SALT;
});

function rowsOf<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[];
  return (res as { rows?: T[] }).rows ?? [];
}

async function load() {
  return import("@/lib/admin/subscriptions");
}

async function recordUsage(userId: string, orgId: string, createdAt: Date, n = 1) {
  const values = Array.from({ length: n }, () => ({
    id: crypto.randomUUID(),
    orgId,
    userId,
    kind: "ocr",
    createdAt: createdAt.toISOString(),
  }));
  await db.insert(schema.usageEvents).values(values);
}

async function seedOrgFor(userId: string): Promise<string> {
  const orgId = crypto.randomUUID();
  await db.execute(sql`
    insert into organizations (id, name, slug, created_by)
    values (${orgId}, 'Org', ${"u-" + crypto.randomUUID().slice(0, 8)}, ${userId})
  `);
  return orgId;
}

describe("subscription write pipeline (grant → continue → revoke → resume)", () => {
  it("grant: fresh row + audit with quota/expiresAt metadata", async () => {
    const lib = await load();
    const result = await lib.grantSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 500,
      note: "bank transfer #1",
      now,
    });
    expect(result.carriedUnusedCalls).toBe(0);
    expect(result.restoredDays).toBe(0);
    const row = rowsOf<{ status: string; ocr_quota: number; granted_by: string }>(
      await db.execute(
        sql`select status, ocr_quota, granted_by from subscriptions where user_id = ${USER}`,
      ),
    );
    expect(row[0]).toMatchObject({ status: "active", ocr_quota: 500, granted_by: ADMIN });

    const audit = rowsOf<{ action: string; metadata: Record<string, unknown> }>(
      await db.execute(
        sql`select action, metadata from audit_log where action = 'admin.subscription.grant' and target_id = ${USER}`,
      ),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({
      quota: 500,
      note: "bank transfer #1",
      carriedUnusedCalls: 0,
      restoredDays: 0,
    });
    expect(typeof audit[0]!.metadata.expiresAt).toBe("string");
  });

  it("continue: stacks the month and carries unused calls (real usage_events rows)", async () => {
    const { addMonths } = await import("@/lib/subscriptions/entitlement");
    const lib = await load();
    await lib.grantSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 100,
      now,
    });
    // Mid-period `now` for the continue: INSIDE the granted term (a calendar
    // month can be shorter than 30 days — Jan 1 + 1 month lands Jan 29–31
    // short — so a fixed now+30d would sometimes pass the lapsed guard).
    const mid = new Date(addMonths(now, 1).getTime() - 2 * 86_400_000);
    const orgId = await seedOrgFor(USER);
    await recordUsage(USER, orgId, new Date(now.getTime() + 86_400_000), 40);

    const result = await lib.continueSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 100,
      now: mid,
    });
    expect(result.carriedUnusedCalls).toBe(60);
    expect(result.ocrQuota).toBe(160);
    // Stacked: expires one month after the ORIGINAL expiry, not after `mid`.
    const row = rowsOf<{ expires_at: string; ocr_quota: number }>(
      await db.execute(sql`select expires_at, ocr_quota from subscriptions where user_id = ${USER}`),
    );
    expect(new Date(row[0]!.expires_at).toISOString()).toBe(
      addMonths(addMonths(now, 1), 1).toISOString(),
    );
    expect(row[0]!.ocr_quota).toBe(160);
  });

  it("revoke freezes credits; resume restores them and clears the freeze (full round-trip)", async () => {
    const lib = await load();
    const orgId = await seedOrgFor(USER);
    await lib.grantSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 100,
      now,
    });
    // 25 scans used this period → 75 unused at revoke.
    await recordUsage(USER, orgId, new Date(now.getTime() + 86_400_000), 25);

    const revokeAt = new Date(now.getTime() + 10 * 86_400_000);
    const revoked = await lib.revokeSubscription({
      adminUserId: ADMIN,
      userId: USER,
      now: revokeAt,
    });
    // Leftover days are calendar-derived — derive the expectation from the
    // row the grant wrote (stable across month lengths).
    const grantedExpiry = new Date(
      (rowsOf<{ expires_at: string }>(
        await db.execute(sql`select expires_at from subscriptions where user_id = ${USER}`),
      )[0]!.expires_at),
    );
    const expectedDays = Math.max(
      0,
      Math.floor((grantedExpiry.getTime() - revokeAt.getTime()) / 86_400_000),
    );
    expect(revoked.restoredDays).toBe(expectedDays);
    expect(revoked.carriedUnusedCalls).toBe(75);
    const revokedRow = rowsOf<{ status: string; credit_days: number; credit_ocr: number }>(
      await db.execute(
        sql`select status, credit_days, credit_ocr from subscriptions where user_id = ${USER}`,
      ),
    );
    expect(revokedRow[0]).toMatchObject({
      status: "revoked",
      credit_days: expectedDays,
      credit_ocr: 75,
    });

    // Resume restores everything and clears the credits.
    const resumeAt = new Date(now.getTime() + 15 * 86_400_000);
    const resumed = await lib.resumeSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 500,
      now: resumeAt,
    });
    expect(resumed.carriedUnusedCalls).toBe(75);
    expect(resumed.restoredDays).toBe(expectedDays);
    const resumedRow = rowsOf<{ status: string; ocr_quota: number; credit_days: number | null; credit_ocr: number | null }>(
      await db.execute(sql`select status, ocr_quota, credit_days, credit_ocr from subscriptions where user_id = ${USER}`),
    );
    expect(resumedRow[0]).toMatchObject({
      status: "active",
      ocr_quota: 575,
      credit_days: null,
      credit_ocr: null,
    });

    // Three audit events: grant, revoke, resume — in order.
    const actions = rowsOf<{ action: string }>(
      await db.execute(
        sql`select action from audit_log where action like 'admin.subscription.%' and target_id = ${USER} order by created_at asc`,
      ),
    );
    expect(actions.map((a) => a.action)).toEqual([
      "admin.subscription.grant",
      "admin.subscription.revoke",
      "admin.subscription.resume",
    ]);
  });

  it("revoke of an expired row freezes zero days (negative floor) but keeps the unused calls", async () => {
    const lib = await load();
    await lib.grantSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 100,
      now,
    });
    // Force the row into the past (still stored 'active' — D4).
    await db.execute(
      sql`update subscriptions set expires_at = ${new Date(now.getTime() - 86_400_000).toISOString()} where user_id = ${USER}`,
    );
    const result = await lib.revokeSubscription({
      adminUserId: ADMIN,
      userId: USER,
      now,
    });
    expect(result.restoredDays).toBe(0);
    expect(result.carriedUnusedCalls).toBe(100);
  });

  it("quota-input validation: out-of-bounds input throws (never writes)", async () => {
    const lib = await load();
    await expect(
      lib.grantSubscription({ adminUserId: ADMIN, userId: USER, quotaInput: 0, now }),
    ).rejects.toThrow(/between 1 and 10000/);
    await expect(
      lib.grantSubscription({
        adminUserId: ADMIN,
        userId: USER,
        quotaInput: 10_001,
        now,
      }),
    ).rejects.toThrow();
    await expect(
      lib.grantSubscription({
        adminUserId: ADMIN,
        userId: USER,
        quotaInput: 12.5,
        now,
      }),
    ).rejects.toThrow();
    expect(
      rowsOf(await db.execute(sql`select 1 from subscriptions where user_id = ${USER}`)),
    ).toHaveLength(0);
  });

  it("missing target user is a typed error, not a write", async () => {
    const lib = await load();
    await expect(
      lib.grantSubscription({
        adminUserId: ADMIN,
        userId: "dddddddd-4444-4444-4444-444444444444",
        quotaInput: 500,
        now,
      }),
    ).rejects.toThrow(/does not exist/);
  });

  it("listSubscriptions: search + derived status filters (expired never stored)", async () => {
    const lib = await load();
    await lib.grantSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 100,
      now,
    });
    // Active → filter 'active'.
    expect((await lib.listSubscriptions({ q: "", status: "active" })).map((r) => r.userId)).toContain(USER);
    // Force expiry → 'expired' derived, still stored 'active'.
    await db.execute(
      sql`update subscriptions set expires_at = ${new Date(now.getTime() - 1000).toISOString()} where user_id = ${USER}`,
    );
    const expired = await lib.listSubscriptions({ q: "", status: "expired" });
    expect(expired.map((r) => r.userId)).toContain(USER);
    expect(expired.find((r) => r.userId === USER)?.storedStatus).toBe("active");
    // Revoked filter after a revoke.
    await lib.revokeSubscription({ adminUserId: ADMIN, userId: USER, now });
    expect(
      (await lib.listSubscriptions({ q: "", status: "revoked" })).map((r) => r.userId),
    ).toContain(USER);
    // Never-subscribed filter (ADMIN has no row).
    expect(
      (await lib.listSubscriptions({ q: "", status: "free-never-subscribed" })).map(
        (r) => r.userId,
      ),
    ).toContain(ADMIN);
    // Email search.
    expect(
      (await lib.listSubscriptions({ q: "user@test.dev", status: "all" })).map(
        (r) => r.userId,
      ),
    ).toContain(USER);
    expect(
      (await lib.listSubscriptions({ q: "nobody@nowhere", status: "all" })),
    ).toHaveLength(0);
  });
});

describe("expiringSubscriptions (read-only dashboard query)", () => {
  it("window boundaries: 7d+1s excluded, exactly 7d included, honest used/quota + contact/plan", async () => {
    const pinnedNow = new Date("2026-06-15T12:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(pinnedNow);
    try {
      const lib = await load();
      const orgId = await seedOrgFor(USER);
      await lib.grantSubscription({
        adminUserId: ADMIN,
        userId: USER,
        quotaInput: 50,
        plan: "trial-weekly",
        durationDays: 7,
        contactName: "Ali Khan",
        contactPhone: "+92-300-1112233",
        now: pinnedNow,
      });
      await recordUsage(USER, orgId, pinnedNow, 5);

      // Force expires_at to exactly 7 days from pinnedNow (inside the window).
      const at7d = new Date(pinnedNow.getTime() + 7 * 86_400_000);
      await db.execute(
        sql`update subscriptions set expires_at = ${at7d.toISOString()} where user_id = ${USER}`,
      );
      let rows = await (await import("@/lib/admin/dashboard-queries")).expiringSubscriptions();
      const mine = rows.find((r) => r.userId === USER);
      expect(mine).toBeDefined();
      expect(mine!.plan).toBe("trial-weekly");
      expect(mine!.contactName).toBe("Ali Khan");
      expect(mine!.contactPhone).toBe("+92-300-1112233");
      expect(mine!.usedCalls).toBe(5);
      expect(mine!.ocrQuota).toBe(50);
      expect(mine!.daysLeft).toBe(7);

      // 7 days + 1 second → outside the window (clock pinned, zero drift).
      const at7d1s = new Date(at7d.getTime() + 1000);
      await db.execute(
        sql`update subscriptions set expires_at = ${at7d1s.toISOString()} where user_id = ${USER}`,
      );
      rows = await (await import("@/lib/admin/dashboard-queries")).expiringSubscriptions();
      expect(rows.find((r) => r.userId === USER)).toBeUndefined();

      // Already expired → outside (the cron owns expiry observability).
      const past = new Date(pinnedNow.getTime() - 1000);
      await db.execute(
        sql`update subscriptions set expires_at = ${past.toISOString()} where user_id = ${USER}`,
      );
      rows = await (await import("@/lib/admin/dashboard-queries")).expiringSubscriptions();
      expect(rows.find((r) => r.userId === USER)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("server actions — the admin 404 law + input validation", () => {
  const NOT_FOUND_DIGEST = "NEXT_HTTP_ERROR_FALLBACK;404";

  async function digestOf(run: () => Promise<unknown>): Promise<string | undefined> {
    try {
      await run();
      return undefined;
    } catch (e) {
      return (e as { digest?: string }).digest;
    }
  }

  function formData(entries: Record<string, string>): FormData {
    const fd = new FormData();
    for (const [k, v] of Object.entries(entries)) fd.append(k, v);
    return fd;
  }

  it("non-admin → 404 digest from requireAdmin (existence never confirmed)", async () => {
    authedUser = { id: USER, email: "user@test.dev" };
    const actions = await import("@/app/admin/subscriptions/actions");
    const digest = await digestOf(() =>
      actions.grantSubscriptionAction({ kind: "idle" }, formData({ userId: USER, quota: "500" })),
    );
    expect(digest).toBe(NOT_FOUND_DIGEST);
  });

  it("admin + invalid quota → typed error state, no write", async () => {
    const actions = await import("@/app/admin/subscriptions/actions");
    const state = await actions.grantSubscriptionAction(
      { kind: "idle" },
      formData({ userId: USER, quota: "0" }),
    );
    expect(state.kind).toBe("error");
    expect(
      (state as { message: string }).message,
    ).toMatch(/between 1 and 10,000/);
    expect(
      rowsOf(await db.execute(sql`select 1 from subscriptions where user_id = ${USER}`)),
    ).toHaveLength(0);
  });

  it("admin + valid grant → ok state (happy path through the action layer)", async () => {
    const actions = await import("@/app/admin/subscriptions/actions");
    const state = await actions.grantSubscriptionAction(
      { kind: "idle" },
      formData({ userId: USER, quota: "500", note: "transfer ref" }),
    );
    expect(state.kind).toBe("ok");
    expect(
      rowsOf<{ status: string }>(
        await db.execute(sql`select status from subscriptions where user_id = ${USER}`),
      )[0],
    ).toMatchObject({ status: "active" });
  });

  it("S2 grant: plan picker, duration picker (7d / 30d / custom), contact fields + preservation", async () => {
    const actions = await import("@/app/admin/subscriptions/actions");
    const lib = await load();

    const weeklyState = await actions.grantSubscriptionAction(
      { kind: "idle" },
      formData({
        userId: USER,
        plan: "trial-weekly",
        duration: "custom",
        customDays: "14",
        quota: "200",
        contactName: "Sara Malik",
        contactPhone: "03001234567",
      }),
    );
    expect(weeklyState.kind).toBe("ok");

    const listed = await lib.listSubscriptions({ q: "", status: "all" });
    const row = listed.find((r) => r.userId === USER);
    expect(row).toMatchObject({
      plan: "trial-weekly",
      ocrQuota: 200,
      contactName: "Sara Malik",
      contactPhone: "03001234567",
    });

    // Continue and revoke/resume preserve admin-only contact fields.
    await lib.continueSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 150,
      now: new Date(),
    });
    await lib.revokeSubscription({
      adminUserId: ADMIN,
      userId: USER,
      now: new Date(),
    });
    await lib.resumeSubscription({
      adminUserId: ADMIN,
      userId: USER,
      quotaInput: 150,
      now: new Date(),
    });
    const afterCycle = (await lib.listSubscriptions({ q: "", status: "all" })).find(
      (r) => r.userId === USER,
    );
    expect(afterCycle?.contactName).toBe("Sara Malik");
    expect(afterCycle?.contactPhone).toBe("03001234567");
  });

  it("S2 validation: invalid plan or custom duration → typed error state, no write", async () => {
    const actions = await import("@/app/admin/subscriptions/actions");

    const badPlan = await actions.grantSubscriptionAction(
      { kind: "idle" },
      formData({ userId: USER, plan: "enterprise", quota: "600" }),
    );
    expect(badPlan.kind).toBe("error");

    const badDuration = await actions.grantSubscriptionAction(
      { kind: "idle" },
      formData({ userId: USER, plan: "weekly", duration: "custom", customDays: "0", quota: "150" }),
    );
    expect(badDuration.kind).toBe("error");

    expect(
      rowsOf(await db.execute(sql`select 1 from subscriptions where user_id = ${USER}`)),
    ).toHaveLength(0);
  });

  it("S2 server-layer validation: grantSubscription rejects invalid plan/duration without writing", async () => {
    const lib = await load();
    await expect(
      lib.grantSubscription({
        adminUserId: ADMIN,
        userId: USER,
        quotaInput: 150,
        plan: "invalid-plan" as schema.SubscriptionPlan,
        now,
      }),
    ).rejects.toThrow(/plan must be one of/);

    await expect(
      lib.grantSubscription({
        adminUserId: ADMIN,
        userId: USER,
        quotaInput: 150,
        plan: "weekly",
        durationDays: 0,
        now,
      }),
    ).rejects.toThrow(/duration must be/);

    expect(
      rowsOf(await db.execute(sql`select 1 from subscriptions where user_id = ${USER}`)),
    ).toHaveLength(0);
  });
});
