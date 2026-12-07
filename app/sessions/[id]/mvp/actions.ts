"use server";

import { revalidatePath } from "next/cache";

import { requireSessionAccess } from "@/lib/orgs/roles";
import { withUserDb } from "@/lib/db/user";
import {
  lockMvpList,
  rebuildMvp,
  unlockMvp,
  type LockMvpResult,
} from "@/lib/mvp/lifecycle";
import type { MvpValidationEntry } from "@/lib/mvp/lock";

/**
 * Guarded server wrappers (C6.1 + WP6/M2): requireSessionAccess (verified
 * user + org membership, 404 on missing/foreign) → withUserDb (RLS-scoped) →
 * revalidatePath. Zero validation logic of their own — lib/mvp owns it.
 */

export async function lockMvpAction(
  sessionId: string,
  entries: MvpValidationEntry[],
): Promise<LockMvpResult> {
  const { user } = await requireSessionAccess(sessionId);
  const result = await withUserDb({ sub: user.id }, (userDb) =>
    lockMvpList(userDb, sessionId, entries),
  );
  if (result.ok) revalidatePath(`/sessions/${sessionId}/mvp`);
  return result;
}

export async function unlockMvpAction(sessionId: string): Promise<{ ok: true }> {
  const { user } = await requireSessionAccess(sessionId);
  await withUserDb({ sub: user.id }, (userDb) => unlockMvp(userDb, sessionId));
  revalidatePath(`/sessions/${sessionId}/mvp`);
  return { ok: true };
}

/**
 * Explicit rebuild-from-current-results: same guard stack as unlock
 * (requireSessionAccess = verified user + org membership, 404 on
 * missing/foreign; withUserDb RLS scope), then clears the locked entries
 * and unlocks so the editor opens from the fresh aggregate draft. This
 * is the ONLY MVP path that discards manual edits — the client confirm
 * copy says so before this is ever called.
 */
export async function rebuildMvpAction(
  sessionId: string,
): Promise<{ ok: true }> {
  const { user } = await requireSessionAccess(sessionId);
  await withUserDb({ sub: user.id }, (userDb) => rebuildMvp(userDb, sessionId));
  revalidatePath(`/sessions/${sessionId}/mvp`);
  return { ok: true };
}
