import { eq } from "drizzle-orm";

import { isPlatformAdmin } from "@/lib/auth/platform-role";
import type { Db } from "@/lib/db/client";
import { withUserDb } from "@/lib/db/user";
import { subscriptions } from "@/lib/db/schema";
import { resolveEntitlement, type Entitlement, type SubscriptionRow } from "./entitlement";

/**
 * Tenant-side subscription readers (S1). `lib/subscriptions/**` contains
 * ONLY pure functions and withUserDb readers — it imports nothing from
 * lib/admin (ESLint perimeter, no exceptions), so the service-client writes
 * live in lib/admin/subscriptions.ts.
 */

/**
 * The caller's own subscription row, read inside their withUserDb
 * transaction. RLS backstop: subscriptions_self_select only exposes
 * user_id = uid() rows; the explicit predicate is the belt.
 */
export async function getOwnSubscription(
  db: Db,
  userId: string,
): Promise<SubscriptionRow | null> {
  const row = (
    await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.userId, userId))
      .limit(1)
  )[0];
  return row ?? null;
}

/**
 * Resolve the VIEWER's entitlement (D11/D12).
 *
 * `user` is the server-verified EFFECTIVE identity the caller already
 * resolved through the sanctioned guards (requireUser / assertSessionOwner
 * / withTenantRoute — all of which run getEffectiveUser under the hood;
 * this module cannot import lib/admin itself, so the composed user flows
 * in — same identity law, zero new perimeter exceptions). `null` =
 * unauthenticated → null entitlement.
 *
 * Impersonation shows the member's TRUE plan: the admin override keys on
 * the effective identity's own platform-admin status, never the real
 * admin's cookies.
 */
export async function getViewerEntitlement(
  user: { id: string } | null,
): Promise<Entitlement | null> {
  if (!user) return null;
  const admin = await isPlatformAdmin(user.id);
  return withUserDb({ sub: user.id }, async (userDb) => {
    const sub = await getOwnSubscription(userDb, user.id);
    return resolveEntitlement({ sub, now: new Date(), isPlatformAdmin: admin });
  });
}
