import { and, eq, sql } from "drizzle-orm";

import { withTenantRoute } from "@/lib/auth/route-guard";
import { isPlatformAdmin } from "@/lib/auth/platform-role";
import { WHATSAPP_DISPLAY } from "@/lib/contact";
import { withUserDb } from "@/lib/db/user";
import { sessions } from "@/lib/db/schema";
import { orgMemberPredicate } from "@/lib/orgs/orgs";
import { recordUsage } from "@/lib/orgs/quotas";
import { assertEntitledOcrQuota, countUserOcrSince } from "@/lib/subscriptions/quotas";
import { getOwnSubscription } from "@/lib/subscriptions/queries";
import { resolveEntitlement } from "@/lib/subscriptions/entitlement";
import { QuotaExceededError } from "@/lib/orgs/quotas";
import { noStore } from "@/lib/http";
import {
  CACHE_MODEL,
  ocrCache,
  ocrCacheKey,
  warningsForTeamCount,
} from "@/lib/ocr/cache";
import { parseOcrFormData } from "@/lib/ocr/form";
import {
  persistDraftMatch,
  resolveIngestTarget,
  runSquadsExtraction,
  type IngestError,
  type IngestErrorCode,
  type IngestTarget,
} from "@/lib/ocr/ingest";
import { defaultCallModel, runWithUsageSink } from "@/lib/gemini/client";
import type { ImageInput } from "@/lib/gemini/client";
import {
  getOcrQueue,
  QueueBusyError,
  setOcrQueueExecutor,
  setOcrQueueTransport,
  type ExecContext,
  type JobExecution,
} from "@/lib/gemini/queue";

const STATUS_BY_CODE: Record<IngestErrorCode | "BAD_REQUEST", number> = {
  BAD_REQUEST: 400,
  SAMPLE_UNAVAILABLE: 400,
  MATCH_NO_INVALID: 400,
  SESSION_NOT_FOUND: 404,
  SESSION_COMPLETED: 409,
  MATCH_CONFIRMED: 409,
  GEMINI_NO_KEY: 500,
  MODEL_FAILED: 502,
  PARSE_FAILED: 502,
  VALIDATION_FAILED: 502,
};

const QUOTA_409 = {
  ok: false as const,
  error: {
    code: "QUOTA_EXCEEDED",
    message: `You've used every AI scan in your current plan period. Contact us on WhatsApp at ${WHATSAPP_DISPLAY} to renew or upgrade.`,
    quota: "monthly_ocr_calls",
  },
};

type Entitlement = ReturnType<typeof resolveEntitlement>;
type ResolvedTarget = Extract<IngestTarget, { ok: true }>;

type OcrJobPayload = {
  userId: string;
  matchNo: number;
  images: ImageInput[];
  target: ResolvedTarget;
  entitlement: Entitlement;
  /** Phase C: populated on a cache miss so the worker can remember its result. */
  cacheKey: string;
  /** Phase 2 remainder: opt-in consensus double-read for this job. */
  consensus: boolean;
};

// Register the REAL seams once per module load. The queue owns pacing/deadline
// logging; this module owns the pinned tx2 write logic and the transport.
setOcrQueueTransport((model, parts, sink) =>
  runWithUsageSink(sink, () => defaultCallModel(model, parts)),
);
setOcrQueueExecutor(executeOcrJob);

/**
 * The worker's job body — tx2 is UNCHANGED from the pre-queue route: tenant
 * re-derive, pg_advisory_xact_lock(user), write-time re-count, meter-on-success
 * and over-cap discard. runSquadsExtraction receives the queue's paced
 * `callModel`, so every provider attempt (including the corrective retry)
 * gets RPM/odometer/deadline checks and an ocr_call log line.
 */
async function executeOcrJob(ctx: ExecContext): Promise<JobExecution> {
  const payload = ctx.payload as OcrJobPayload;
  const { userId, matchNo, images, target, entitlement, cacheKey, consensus } =
    payload;

  // NO transaction here: the model call touches no DB (M1 review C1). With
  // the consensus opt-in this runs TWO paced reads (first + double-check)
  // in this same no-tx piece; tx2 below still meters exactly ONE accepted
  // read (one usage row), because exactly one read is persisted as squads.
  const extraction = await runSquadsExtraction(target.session, matchNo, images, {
    callModel: ctx.callModel,
    consensus,
  });
  const retried = extraction.ok ? (extraction.retried ?? false) : false;
  if (!extraction.ok) {
    return {
      state: "failed",
      body: { ok: false, error: extraction.error },
      error: extraction.error,
      logOutcome:
        extraction.error.code === "VALIDATION_FAILED"
          ? "validation_failed"
          : "error",
      squads: null,
      retried,
    };
  }

  // tx 2 — short: re-derive tenant context inside its OWN transaction,
  // then the WRITE-TIME quota re-check (QA M1) + draft upsert + usage row,
  // RLS-scoped (WITH CHECK passes only for member-visible sessions even if
  // guard state drifted since tx 1).
  const ingest = await withUserDb({ sub: userId }, async (userDb) => {
    const stillMember =
      (
        await userDb
          .select({ id: sessions.id, orgId: sessions.orgId })
          .from(sessions)
          .where(
            and(eq(sessions.id, target.session.id), orgMemberPredicate(userId)),
          )
          .limit(1)
      )[0] ?? null;
    if (!stillMember) {
      const gone: IngestError = {
        code: "SESSION_NOT_FOUND",
        message: "No session with this id.",
      };
      return { ok: false as const, error: gone };
    }

    // Phase B widened the tx1→tx2 gap to the whole queue wait + ~15s model
    // call. Re-derive the ingest target inside tx2 (RLS-scoped) so another tab
    // confirming the match in the meantime is NOT silently reverted to draft:
    // MATCH_CONFIRMED / SESSION_COMPLETED / matchNo guards all re-run here.
    const freshTarget = await resolveIngestTarget(
      userDb,
      target.session.id,
      matchNo,
    );
    if (!freshTarget.ok) {
      return { ok: false as const, error: freshTarget.error };
    }

    // Meter integrity at write time (QA M1): tx1's count is up to ~15s
    // stale (the model call runs outside any transaction), so N concurrent
    // uploads that all passed tx1 could each append a usage row. Serialize
    // per user with a transaction-scoped advisory lock, re-count, and
    // refuse when over — the extraction is DISCARDED (no draft row, no
    // usage row: this success is never stored, so meter-on-success stays
    // exact and the monthly cap is hard). Unlimited callers (admin, null
    // allowance) skip the check entirely.
    const allowance = entitlement.ocrAllowance;
    const windowStart = entitlement.ocrWindowStart;
    if (allowance !== null && windowStart !== null) {
      await userDb.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${userId}, 0))`,
      );
      const used = await countUserOcrSince(userDb, userId, windowStart);
      if (used >= allowance) {
        return { ok: false as const, overQuota: true as const, error: null };
      }
    }

    const done = await persistDraftMatch(userDb, freshTarget, extraction);
    // Usage is recorded only after a successful ingest.
    if (done.ok) {
      await recordUsage(userDb, stillMember.orgId, userId);
    }
    return done;
  });

  if (ingest.ok) {
    // Phase C: remember ONLY the parsed extraction (squads + warnings) for an
    // identical future upload. No image bytes, no base64, no usage row here —
    // metering already happened in tx2 above.
    // Consensus rule: a double-checked read is NEVER stored in the single-read
    // cache (and, symmetrically, a cache hit is never served as a consensus
    // result — see the bypass in POST below). The cache key has no consensus
    // dimension, so bypassing both directions is the only sound option.
    if (!consensus) {
      // The cache key is order-SENSITIVE (see cache.ts), so a later hit
      // is the same upload in the same order — its `sourceScreenshots`
      // attribution stays honest and is stored/served verbatim. No image
      // bytes are retained here, only the parsed squads + warnings.
      ocrCache.set(cacheKey, {
        squads: extraction.squads,
        warnings: extraction.warnings,
      });
    }
    return {
      state: "done",
      body: ingest,
      logOutcome: "persisted",
      squads: extraction.squads.length,
      retried,
    };
  }
  if ("overQuota" in ingest) {
    // Same envelope as the tx1 gate (QA M1): the race loser gets the
    // quota 409 via status, never a silent overage.
    return {
      state: "failed",
      body: QUOTA_409,
      error: QUOTA_409.error,
      logOutcome: "quota_discarded",
      squads: extraction.squads.length,
      retried,
    };
  }
  const { error } = ingest;
  const body: Record<string, unknown> = {
    code: error.code,
    message: error.message,
  };
  if (error.matchId !== undefined) body.matchId = error.matchId;
  if (error.failure !== undefined) body.failure = error.failure;
  return {
    state: "failed",
    body: { ok: false, error: body },
    error: body,
    logOutcome: "error",
    squads: null,
    retried,
  };
}

/**
 * POST /api/ocr — the match pipeline's front door (C5.2), Phase B edition.
 * Guarded by withTenantRoute: same-origin (403) → verified user (401) →
 * per-user rate limit (429). FormData (images, sessionId, matchNo) →
 * membership check + entitlement probe + quota gate + ingest guards, ALL
 * SYNCHRONOUS — a free (403) or over-quota (409) caller never enqueues and
 * never occupies a worker slot. The model work moves to the paced queue;
 * POST replies 202 {ok, jobId, position} and the browser polls
 * GET /api/ocr/status.
 *
 * Transaction shape (M1 review C1 re-applied around the M2 quota gate at
 * wave1(5) — the Gemini round trip takes ~15s and must never pin a pooled
 * connection inside a transaction):
 *   probe:        isPlatformAdmin (cheap indexed read) resolved BEFORE tx1;
 *                 its result is only consumed after the membership 404 gate,
 *                 so no entitlement signal ever precedes existence.
 *   tx 1 (short): membership pre-select (belt, org predicate) → ENTITLEMENT
 *                 probe (S1: subscription required for AI — 403, no model
 *                 call, no usage row) → the per-USER entitlement quota gate
 *                 (409 BEFORE the model call) → the ingest state guards, all
 *                 inside the RLS-scoped withUserDb transaction.
 *   no-tx:        the model call / sample fixtures run in the worker (no DB
 *                 access, never inside a transaction).
 *   tx 2 (short): tenant context re-derived inside its OWN tx, then the
 *                 draft row upsert and — only on success — the usage row.
 *
 * A foreign or missing sessionId is indistinguishable: 404 {"error":"not
 * found"} with zero existence leakage. Free tier (no active subscription): 403
 * {"ok":false,"error":{"code":"SUBSCRIPTION_REQUIRED",…}} — the no-Gemini-
 * call-during-403 property is load-bearing. Raw images are never persisted
 * and never logged; they live in job memory only until the call completes,
 * at which point the queue drops the payload reference.
 */
export const POST = withTenantRoute(async (request, { user }) => {
  // Platform-admin override (D12): resolved from profiles via withUserDb
  // (perimeter-safe) — never a cookie, header, or client state. Computed
  // before tx1 so no nested transaction opens inside the request tx; the
  // result is only consumed after the membership probe returns, keeping the
  // 404-first property intact.
  const platformAdmin = await isPlatformAdmin(user.id);

  let parsed: Awaited<ReturnType<typeof parseOcrFormData>>;
  try {
    parsed = await parseOcrFormData(await request.formData());
  } catch (err) {
    console.error("POST /api/ocr: failed to read multipart body", err);
    return noStore(
      { ok: false, error: { code: "BAD_REQUEST", message: "Could not read the upload." } },
      { status: 400 },
    );
  }
  if (!parsed.ok) {
    return noStore({ ok: false, error: parsed.error }, { status: 400 });
  }

  try {
    // tx 1 — short: membership (belt) + entitlement + quota gate + ingest
    // state guards (RLS is the suspenders).
    const target = await withUserDb({ sub: user.id }, async (userDb) => {
      const session =
        (
          await userDb
            .select({ id: sessions.id, orgId: sessions.orgId })
            .from(sessions)
            .where(
              and(eq(sessions.id, parsed.sessionId), orgMemberPredicate(user.id)),
            )
            .limit(1)
        )[0] ?? null;
      if (!session) return { notFound: true as const };

      // S2 entitlement probe (membership first, THEN entitlement): the
      // subscription row + resolved tier decide whether AI is available at
      // all. Free tier (no active subscription) → 403 SUBSCRIPTION_REQUIRED
      // before the model call and before any usage write.
      const sub = await getOwnSubscription(userDb, user.id);
      const entitlement = resolveEntitlement({
        sub,
        now: new Date(),
        isPlatformAdmin: platformAdmin,
      });
      if (!entitlement.aiEnabled) {
        return { notFound: false as const, subscriptionRequired: true as const };
      }

      // Entitlement quota gate BEFORE enqueue: a cheap COUNT inside this
      // request tx (M1 lesson: nothing slow goes near the quota check) + one
      // usage row AFTER a successful ingest (failed attempts never consume
      // quota). Per-USER meter (0014) over the entitlement window.
      try {
        await assertEntitledOcrQuota(userDb, user.id, entitlement);
      } catch (err) {
        if (err instanceof QuotaExceededError) {
          return {
            notFound: false as const,
            quotaExceeded: err.quota,
          };
        }
        throw err;
      }

      const resolved = await resolveIngestTarget(
        userDb,
        parsed.sessionId,
        parsed.matchNo,
      );
      return { notFound: false as const, resolved, entitlement };
    });

    if (target.notFound) {
      return noStore({ error: "not found" }, { status: 404 });
    }

    if ("subscriptionRequired" in target) {
      return noStore(
        {
          ok: false as const,
          error: {
            code: "SUBSCRIPTION_REQUIRED",
            message: "AI scanning is a Pro feature.",
          },
        },
        { status: 403 },
      );
    }

    if ("quotaExceeded" in target) {
      // Envelope stays intact: ok/error.code/message + quota field.
      return noStore(QUOTA_409, { status: 409 });
    }

    const resolved = target.resolved;
    if (!resolved.ok) {
      return noStore(
        { ok: false, error: resolved.error },
        { status: STATUS_BY_CODE[resolved.error.code] },
      );
    }
    const targetOk = resolved;

    // Phase C — RESULT CACHE. All synchronous guards (404 → 403 → 409 →
    // ingest state) have ALREADY run, so free, over-quota and locked callers
    // can never reach the cache, let alone a remembered extraction. A hit
    // returns 200 with the ingest payload directly: no job, no queue wait,
    // no provider call, and NO usage row.
    // Keyed on image content IN UPLOAD ORDER + prompt version only —
    // never the session team count, so fixing a 16→19 setup after a read
    // still hits this cache, while a reordered re-upload misses (honest)
    // rather than inheriting attribution for the wrong screenshots.
    // Consensus rule (Phase 2 remainder): the opt-in double-read BYPASSES
    // this cache entirely — a single-read entry must never satisfy a
    // consensus request (the caller asked for two reads and a recorded
    // outcome), and executeOcrJob never stores consensus reads either.
    const cacheKey = ocrCacheKey(parsed.images);
    const cached = parsed.consensus ? null : ocrCache.get(cacheKey);
    if (cached) {
      const hit = await withUserDb({ sub: user.id }, async (userDb) => {
        const stillMember =
          (
            await userDb
              .select({ id: sessions.id, orgId: sessions.orgId })
              .from(sessions)
              .where(
                and(eq(sessions.id, parsed.sessionId), orgMemberPredicate(user.id)),
              )
              .limit(1)
          )[0] ?? null;
        if (!stillMember) {
          const gone: IngestError = {
            code: "SESSION_NOT_FOUND",
            message: "No session with this id.",
          };
          return { ok: false as const, error: gone };
        }
        // Same per-user serialization + target re-check as tx2: a match
        // confirmed in another tab while this request was in flight is never
        // silently reverted to draft by a cached read.
        await userDb.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${user.id}, 0))`,
        );
        const fresh = await resolveIngestTarget(
          userDb,
          parsed.sessionId,
          parsed.matchNo,
        );
        if (!fresh.ok) return { ok: false as const, error: fresh.error };
        return persistDraftMatch(userDb, fresh, {
          ok: true,
          // The order-sensitive key matched THIS request's upload order,
          // so the cached attribution indices refer to these screenshots.
          squads: cached.squads,
          // The key excludes team count, so a cached TEAM_COUNT_MISMATCH
          // names the session it was minted for — restate it against THIS
          // session's count instead of serving the stale expected value.
          warnings: warningsForTeamCount(
            cached.warnings,
            cached.squads.length,
            fresh.session.teamCount,
          ),
          // A cache hit is by construction a single read (consensus bypasses
          // the cache above), so it carries no double-check outcome.
          readWarnings: [],
          model: CACHE_MODEL,
          retried: false,
        });
      });
      if (!hit.ok) {
        return noStore(
          { ok: false, error: hit.error },
          { status: STATUS_BY_CODE[hit.error.code] },
        );
      }
      return noStore(
        {
          ok: true,
          matchId: hit.matchId,
          matchNo: targetOk.matchNo,
          status: "draft",
          model: CACHE_MODEL,
          retried: false,
          squads: hit.squads,
          warnings: hit.warnings,
          readWarnings: hit.readWarnings,
        },
        { status: 200 },
      );
    }

    // All synchronous guards passed — NOW the caller may occupy a queue slot.
    // Image bytes are estimated from the base64 payloads so the registry can
    // cap total retained bytes (40 jobs / 400MB) before holding them.
    const imageBytes = parsed.images.reduce(
      (sum, image) => sum + Math.ceil((image.dataBase64.length * 3) / 4),
      0,
    );
    try {
      const { jobId, position } = getOcrQueue().enqueue({
        userId: user.id,
        orgId: targetOk.session.orgId,
        imageBytes,
        payload: {
          userId: user.id,
          matchNo: parsed.matchNo,
          images: parsed.images,
          target: targetOk,
          entitlement: target.entitlement,
          cacheKey,
          consensus: parsed.consensus,
        } satisfies OcrJobPayload,
      });
      return noStore({ ok: true, jobId, position }, { status: 202 });
    } catch (err) {
      if (err instanceof QueueBusyError) {
        return noStore(
          {
            ok: false as const,
            error: {
              code: "QUEUE_BUSY",
              message: "OCR queue is busy — retry shortly.",
            },
          },
          { status: 503 },
        );
      }
      throw err;
    }
  } catch (err) {
    // Catch-all: detail goes to the server log only, never the client.
    console.error("POST /api/ocr: unexpected failure", err);
    return noStore(
      { ok: false, error: { code: "UNKNOWN", message: "Unexpected OCR failure." } },
      { status: 500 },
    );
  }
});
