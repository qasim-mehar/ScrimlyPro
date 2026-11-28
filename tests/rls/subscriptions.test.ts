import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import { testDb } from "@/tests/helpers/pg";
import { withUserDbForTest } from "@/lib/db/user";
import { getOwnSubscription } from "@/lib/subscriptions/queries";
import type { Db } from "@/lib/db/client";

/**
 * S1 RLS — subscriptions (ERD §8): self-SELECT only; cross-user SELECT
 * denied; NO member INSERT/UPDATE/DELETE (default deny — every write goes
 * through the service-role client in lib/admin/subscriptions.ts, exercised
 * in tests/api/admin-subscriptions.test.ts). Run through withUserDb (role
 * switch + jwt claims) against the throwaway per-test database; the auth
 * shim's uid()/jwt() back the policy on local Postgres.
 */
const PAID = "11111111-1111-1111-1111-111111111111";
const ATTACKER = "22222222-2222-2222-2222-222222222222";

let db: Db;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ db, cleanup } = await testDb());
});

afterAll(async () => {
  await cleanup?.();
});

function rowsOf<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[];
  return (res as { rows?: T[] }).rows ?? [];
}

function asUser<T>(user: string, fn: (userDb: Db) => Promise<T>): Promise<T> {
  return withUserDbForTest({ sub: user }, fn, db);
}

async function seedSubscription(userId: string): Promise<void> {
  await db.execute(
    sql`insert into auth.users (id, email) values (${userId}, ${userId + "@test.dev"}) on conflict (id) do nothing`,
  );
  const now = new Date();
  await db.insert(schema.subscriptions).values({
    userId,
    plan: "monthly_paid",
    status: "active",
    periodStartedAt: new Date(now.getTime() - 5 * 86_400_000).toISOString(),
    expiresAt: new Date(now.getTime() + 25 * 86_400_000).toISOString(),
    ocrQuota: 500,
    grantedBy: userId,
  });
}

describe("RLS: subscriptions", () => {
  it("a member reads ONLY their own row (self-select policy)", async () => {
    await seedSubscription(PAID);
    await seedSubscription(ATTACKER);
    const own = await asUser(PAID, (userDb) => getOwnSubscription(userDb, PAID));
    expect(own).not.toBeNull();
    expect(own!.userId).toBe(PAID);
    expect(own!.ocrQuota).toBe(500);
  });

  it("a cross-user SELECT returns nothing (foreign rows invisible)", async () => {
    await seedSubscription(PAID);
    // The belt predicate filters on userId; RLS is the suspenders — prove
    // both by asking for PAID's row as ATTACKER.
    const foreign = await asUser(ATTACKER, (userDb) =>
      getOwnSubscription(userDb, PAID),
    );
    expect(foreign).toBeNull();
    // And a predicate-less select under the attacker's claims sees zero rows.
    const raw = await asUser(ATTACKER, async (userDb) =>
      rowsOf<{ user_id: string }>(
        (await userDb.execute(
          sql`select user_id from subscriptions`,
        )) as unknown,
      ),
    );
    expect(raw).toHaveLength(0);
  });

  it("no member INSERT: a tenant write path is rejected under RLS", async () => {
    await db.execute(
      sql`insert into auth.users (id, email) values (${PAID}, ${PAID + "@test.dev"}) on conflict (id) do nothing`,
    );
    await expect(
      asUser(PAID, (userDb) =>
        userDb.insert(schema.subscriptions).values({
          userId: PAID,
          plan: "monthly_paid",
          status: "active",
          periodStartedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          ocrQuota: 500,
          grantedBy: PAID,
        }),
      ),
    ).rejects.toThrow();
    expect(
      rowsOf(
        (await db.execute(
          sql`select user_id from subscriptions where user_id = ${PAID}`,
        )) as unknown,
      ),
    ).toHaveLength(0);
  });

  it("no member UPDATE: self-row mutation affects ZERO rows (no update policy — Postgres semantics)", async () => {
    await seedSubscription(PAID);
    // With no UPDATE policy the row is invisible to the mutation: 0 rows
    // change, no error (the same behavior migration 0020 documents for
    // feature_flags — "UPDATE/DELETE return zero rows under RLS").
    const updated = await asUser(PAID, (userDb) =>
      userDb
        .update(schema.subscriptions)
        .set({ ocrQuota: 999_999 })
        .where(sql`user_id = ${PAID}`)
        .returning({ userId: schema.subscriptions.userId }),
    );
    expect(updated).toHaveLength(0);
    const row = await db
      .select()
      .from(schema.subscriptions)
      .where(sql`user_id = ${PAID}`);
    expect(row[0]!.ocrQuota).toBe(500); // unchanged
  });

  it("no member DELETE: self-row removal affects ZERO rows (no delete policy)", async () => {
    await seedSubscription(PAID);
    const deleted = await asUser(PAID, (userDb) =>
      userDb
        .delete(schema.subscriptions)
        .where(sql`user_id = ${PAID}`)
        .returning({ userId: schema.subscriptions.userId }),
    );
    expect(deleted).toHaveLength(0);
    const row = await db
      .select()
      .from(schema.subscriptions)
      .where(sql`user_id = ${PAID}`);
    expect(row).toHaveLength(1);
  });

  it("the service-role path (schema-owner client) writes fine — the admin seam", async () => {
    await db.execute(
      sql`insert into auth.users (id, email) values (${PAID}, ${PAID + "@test.dev"}) on conflict (id) do nothing`,
    );
    // The throwaway test client connects as superuser (RLS bypassed) — the
    // same trust domain as the service-role admin client.
    await db.insert(schema.subscriptions).values({
      userId: PAID,
      plan: "monthly_paid",
      status: "active",
      periodStartedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      ocrQuota: 500,
      grantedBy: PAID,
    });
    const row = await db
      .select()
      .from(schema.subscriptions)
      .where(sql`user_id = ${PAID}`);
    expect(row).toHaveLength(1);
  });
});
