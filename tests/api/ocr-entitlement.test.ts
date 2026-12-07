import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { POST } from "@/app/api/ocr/route";
import { GET as STATUS } from "@/app/api/ocr/status/route";
import { resetOcrQueueForTests } from "@/lib/gemini/queue";
import { resetOcrCacheForTests } from "@/lib/ocr/cache";

import { testDb } from "../helpers/pg";
import { ensureOrg } from "../helpers/orgs";

/**
 * S2 OCR ENTITLEMENT gate (replaces the org-quota suite — the quota moved to
 * the per-user subscription entitlement; org_quotas.monthly_ocr_calls is
 * vestigial, ERD §8). The transport fake COUNTS invocations, so every test
 * also proves which paths reach the model:
 *   - no subscription → 403 SUBSCRIPTION_REQUIRED, NO usage row, NO model call
 *   - active subscription at its quota → 409 (envelope intact)
 *   - paid within allowance → 200; paid expired-by-1ms → 403
 *   - paid quota counts only period usage (pre-period usage never counts)
 *   - platform-admin override → 200 (unlimited)
 *   - foreign session → 404 BEFORE any entitlement signal
 */

const OWNER = "11111111-1111-1111-1111-111111111111";
const MEMBER = "33333333-3333-3333-3333-333333333333";

const state = vi.hoisted(() => ({
  db: undefined as unknown as
    | Awaited<ReturnType<typeof testDb>>["db"]
    | undefined,
  cleanup: undefined as unknown as (() => Promise<void>) | undefined,
  currentUser: undefined as string | null | undefined,
  modelCalls: 0,
}));

vi.mock("@/lib/supabase/server", () => ({
  getAuthedUser: vi.fn(async () =>
    state.currentUser
      ? { id: state.currentUser, email: `${state.currentUser}@test.dev` }
      : null,
  ),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => state.db,
}));

// The transport fake: counts invocations, returns a valid 4-team extraction.
vi.mock("@/lib/gemini/client", () => ({
  // The transport fake counts invocations — every test asserts which paths
  // actually reach the model (the no-model-call-during-403/404 property).
  generateSquads: vi.fn(async (_images: unknown, teamCount: number) => {
    state.modelCalls += 1;
    return {
      squads: Array.from({ length: teamCount }, (_, i) => ({
        placement: i + 1,
        squadTag: "",
        confidence: "high" as const,
        // 1-image uploads in this suite: screenshot 1 is the only valid index.
        sourceScreenshots: [1],
        players: [{ name: `P${i + 1}`, kills: 2, confidence: "high" as const }],
      })),
      model: "fake-model",
    };
  }),
  GeminiError: class GeminiError extends Error {},
  OCR_PROMPT_TEMPLATE: "",
  // lib/ocr/cache mixes this into its key; the mock must carry the export.
  OCR_PROMPT_VERSION: 2,
  RESPONSE_SCHEMA: {},
  // Phase B registers these at route-module load; the fake generateSquads
  // above never calls the transport, but the seams must exist.
  defaultCallModel: vi.fn(async () => ""),
  runWithUsageSink: vi.fn(async (_sink: unknown, fn: () => Promise<string>) => fn()),
}));

const SESSION = "aaaaa001-0000-4000-8000-000000000001";
// 1x1 transparent PNG.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// Same valid PNG header with a 2px width — a DIFFERENT cache key for tests
// that intentionally need two live (un-cached) scans in one case.
const PNG_ALT_BYTES = (() => {
  const bytes = Buffer.from(PNG_B64, "base64");
  bytes[19] = 2; // IHDR width, low byte
  return bytes;
})();

beforeEach(async () => {
  // Each test gets a fresh queue AND result cache (no cross-test cache hits).
  resetOcrQueueForTests();
  resetOcrCacheForTests();
  const t = await testDb();
  state.db = t.db;
  state.cleanup = t.cleanup;
  state.currentUser = MEMBER;
  state.modelCalls = 0;
  delete process.env.SAMPLE_OCR;
  process.env.GEMINI_API_KEY = "test-key"; // model path via the counting fake
  const db = t.db;
  for (const u of [OWNER, MEMBER]) {
    await db.execute(
      sql`insert into auth.users (id, email) values (${u}, ${u + "@test.dev"}) on conflict (id) do nothing`,
    );
  }
  const orgId = await ensureOrg(db, OWNER, "Entitlement Org");
  await db
    .insert(schema.orgMembers)
    .values({ orgId, userId: MEMBER, role: "member" });
  await db.insert(schema.sessions).values({
    id: SESSION,
    userId: OWNER,
    orgId,
    name: "Entitlement Session",
    plannedMatches: 3,
    teamCount: 4,
    scoringRules: { kill_points: 1, placement_points: {}, default_placement_points: 0 },
  });
  // S2: an active subscription is now required for the OCR gate. Default the
  // fixture MEMBER to a 500-call monthly term; tests that exercise the gate
  // override or delete this row explicitly.
  const now = Date.now();
  await insertSubscription({
    userId: MEMBER,
    status: "active",
    periodStartedAt: new Date(now - 86_400_000),
    expiresAt: new Date(now + 30 * 86_400_000),
    ocrQuota: 500,
  });
});

afterAll(async () => {
  await state.cleanup?.();
  delete process.env.GEMINI_API_KEY;
});

function ocrRequest(sessionId = SESSION, matchNo = 1, variant = 0, consensus = false) {
  const form = new FormData();
  form.set("sessionId", sessionId);
  form.set("matchNo", String(matchNo));
  if (consensus) form.set("consensus", "1");
  const bytes = variant === 0 ? Buffer.from(PNG_B64, "base64") : PNG_ALT_BYTES;
  form.append("images", new File([bytes], "shot.png", { type: "image/png" }));
  return POST(
    new Request("http://localhost:3054/api/ocr", {
      method: "POST",
      headers: { "x-scrimly-no-origin-test": "1" },
      body: form,
    }),
  );
}

/**
 * Phase B: the POST returns 202 with a ticket; the terminal ingest result is
 * delivered by GET /api/ocr/status. Poll with short real sleeps (this suite
 * exercises DB + queue integration, not the fake-clock queue suite).
 */
async function waitForJob(jobId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 300; i++) {
    const res = await STATUS(
      new Request(
        `http://localhost:3054/api/ocr/status?jobId=${encodeURIComponent(jobId)}`,
      ),
    );
    const body = (await res.json()) as Record<string, unknown>;
    if (body.state === "done" || body.state === "failed") return body;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${jobId} never settled`);
}

async function completedOcrRequest(sessionId = SESSION, matchNo = 1, variant = 0, consensus = false) {
  const res = await ocrRequest(sessionId, matchNo, variant, consensus);
  expect(res.status).toBe(202);
  const body = (await res.json()) as {
    ok: boolean;
    jobId: string;
    position: number;
  };
  expect(body.ok).toBe(true);
  expect(typeof body.jobId).toBe("string");
  expect(body.position).toBeGreaterThanOrEqual(1);
  const result = await waitForJob(body.jobId);
  expect(result.state).toBe("done");
  return { jobId: body.jobId, result };
}

async function insertSubscription(row: {
  userId: string;
  status: "active" | "revoked";
  periodStartedAt: Date;
  expiresAt: Date;
  ocrQuota: number;
  creditDays?: number | null;
  creditOcr?: number | null;
}) {
  await state.db!.execute(
    sql`delete from subscriptions where user_id = ${row.userId}::uuid`,
  );
  await state.db!.insert(schema.subscriptions).values({
    userId: row.userId,
    plan: "monthly",
    status: row.status,
    periodStartedAt: row.periodStartedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    ocrQuota: row.ocrQuota,
    creditDays: row.creditDays ?? null,
    creditOcr: row.creditOcr ?? null,
    grantedBy: OWNER,
  });
}

async function insertUsage(userId: string, orgId: string, createdAt: Date, n = 1) {
  const values = Array.from({ length: n }, () => ({
    id: crypto.randomUUID(),
    orgId,
    userId,
    kind: "ocr",
    createdAt: createdAt.toISOString(),
  }));
  await state.db!.insert(schema.usageEvents).values(values);
}

async function orgIdFor(): Promise<string> {
  const rows = await state.db!
    .select({ orgId: schema.sessions.orgId })
    .from(schema.sessions)
    .where(sql`id = ${SESSION}`);
  return rows[0]!.orgId;
}

describe("POST /api/ocr — subscription entitlement gate", () => {
  it("no subscription → 403 SUBSCRIPTION_REQUIRED; no job, no usage row, no model call", async () => {
    await state.db!.execute(
      sql`delete from subscriptions where user_id = ${MEMBER}::uuid`,
    );
    const res = await ocrRequest();
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("SUBSCRIPTION_REQUIRED");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(0);
    expect(state.modelCalls).toBe(0);
  });

  it("active subscription at the 500 cap → 409 QUOTA_EXCEEDED before enqueue; no job, no usage row, no model call", async () => {
    const orgId = await orgIdFor();
    await insertUsage(MEMBER, orgId, new Date(Date.now() - 3_600_000), 500);
    const res = await ocrRequest();
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      ok: boolean;
      error: { code: string; message: string; quota: string };
    };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("QUOTA_EXCEEDED");
    expect(body.error.quota).toBe("monthly_ocr_calls");
    expect(res.headers.get("cache-control")).toBe("no-store");
    // The blocked call consumed nothing and never reached the model.
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(500);
    expect(state.modelCalls).toBe(0);
  });

  it("paid within allowance → 202 ticket then done, metered", async () => {
    const now = new Date();
    await insertSubscription({
      userId: MEMBER,
      status: "active",
      periodStartedAt: new Date(now.getTime() - 86_400_000),
      expiresAt: new Date(now.getTime() + 30 * 86_400_000),
      ocrQuota: 3,
    });
    await completedOcrRequest();
    expect(state.modelCalls).toBe(1);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);
  });

  it("paid expired-by-1ms → 403 SUBSCRIPTION_REQUIRED (a lapsed row is a cancel, D4)", async () => {
    const now = new Date();
    await insertSubscription({
      userId: MEMBER,
      status: "active",
      periodStartedAt: new Date(now.getTime() - 31 * 86_400_000),
      expiresAt: new Date(now.getTime() - 1),
      ocrQuota: 500,
    });
    const res = await ocrRequest();
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("SUBSCRIPTION_REQUIRED");
    expect(body.error.message).toMatch(/Pro feature/i);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(0);
    expect(state.modelCalls).toBe(0);
  });

  it("revoked row → 403 even with a future expiry (revoke means something)", async () => {
    const now = new Date();
    await insertSubscription({
      userId: MEMBER,
      status: "revoked",
      periodStartedAt: new Date(now.getTime() - 10 * 86_400_000),
      expiresAt: new Date(now.getTime() + 20 * 86_400_000),
      ocrQuota: 500,
    });
    const res = await ocrRequest();
    expect(res.status).toBe(403);
    expect(state.modelCalls).toBe(0);
  });

  it("paid quota counts only period usage: pre-period rows never count", async () => {
    const now = new Date();
    const orgId = await orgIdFor();
    await insertSubscription({
      userId: MEMBER,
      status: "active",
      periodStartedAt: new Date(now.getTime() - 2 * 86_400_000),
      expiresAt: new Date(now.getTime() + 28 * 86_400_000),
      ocrQuota: 1,
    });
    // Three PRE-period reads (5 days ago — before the subscription existed).
    await insertUsage(MEMBER, orgId, new Date(now.getTime() - 5 * 86_400_000), 3);
    await completedOcrRequest(); // pre-period usage doesn't count
    // Now the single period slot is consumed → 409.
    const second = await ocrRequest(SESSION, 2);
    expect(second.status).toBe(409);
    const body = (await second.json()) as { error: { code: string } };
    expect(body.error.code).toBe("QUOTA_EXCEEDED");
    // Three pre-period + one metered success; the blocked call added nothing.
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(4);
  });

  it("platform-admin override → 202/done unlimited, no subscription row needed (D12)", async () => {
    state.currentUser = OWNER;
    await state.db!.execute(
      sql`update profiles set role = 'admin' where id = ${OWNER}`,
    );
    await completedOcrRequest();
    expect(state.modelCalls).toBe(1);
    // Usage is still metered (analytics), but never limits an admin.
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);
  });

  it("foreign session → 404 BEFORE any entitlement signal (existence never leaks)", async () => {
    // A genuinely foreign org: OWNER-owned, MEMBER has NO membership (the
    // ensureOrg helper would return OWNER's first org — the one MEMBER is in).
    const foreign = "fffff001-0000-4000-8000-00000000000f";
    const foreignOrg = crypto.randomUUID();
    await state.db!.insert(schema.organizations).values({
      id: foreignOrg,
      name: "Foreign Org",
      slug: `u-${crypto.randomUUID().slice(0, 8)}`,
      createdBy: OWNER,
    });
    await state.db!.insert(schema.sessions).values({
      id: foreign,
      userId: OWNER,
      orgId: foreignOrg,
      name: "Foreign Session",
      plannedMatches: 3,
      teamCount: 4,
      scoringRules: { kill_points: 1, placement_points: {}, default_placement_points: 0 },
    });
    const res = await ocrRequest(foreign);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not found");
    expect(state.modelCalls).toBe(0);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(0);
  });

  it("successful ingest appends exactly ONE usage row per success (meter-on-success, R10)", async () => {
    await completedOcrRequest(SESSION, 1, 0);
    // Different screenshot bytes → a cache miss → a second live, metered scan.
    await completedOcrRequest(SESSION, 2, 1);
    expect(state.modelCalls).toBe(2);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(2);
    expect((await state.db!.select().from(schema.usageEvents)).every((r) => r.kind === "ocr")).toBe(true);
  });

  it("failed ingest (matchNo out of range) consumes nothing (400 after the gate)", async () => {
    const res = await ocrRequest(SESSION, 4);
    expect(res.status).toBe(400);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(0);
    // The gate DID pass (active sub, count 0) and the model never ran for the
    // failed guard — the ingest-state guard precedes the model call.
    expect(state.modelCalls).toBe(0);
  });
});

describe("POST /api/ocr — Phase C result cache", () => {
  it("identical re-upload → 200 model:cache, no new model call, no usage row, draft persisted", async () => {
    await completedOcrRequest(); // 202 → done, one metered provider call
    expect(state.modelCalls).toBe(1);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);

    const res = await ocrRequest();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      ok: boolean;
      matchId: string;
      matchNo: number;
      status: string;
      model: string;
      retried: boolean;
      squads: unknown[];
      warnings: unknown[];
    };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("draft");
    expect(body.model).toBe("cache");
    expect(body.retried).toBe(false);
    expect(body.matchNo).toBe(1);
    expect(typeof body.matchId).toBe("string");
    expect(body.squads).toHaveLength(4);
    expect(body.warnings).toEqual([]);

    // Zero new tokens and zero new metering on the hit.
    expect(state.modelCalls).toBe(1);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);
    const drafts = await state.db!.select().from(schema.matches);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.status).toBe("draft");
    expect(drafts[0]!.matchNo).toBe(1);
  });

  it("same images with a different matchNo (same teamCount) hit the cache and persist that match", async () => {
    await completedOcrRequest(SESSION, 1);
    const res = await ocrRequest(SESSION, 2);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { model: string; matchNo: number };
    expect(body.model).toBe("cache");
    expect(body.matchNo).toBe(2);
    expect(state.modelCalls).toBe(1);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);

    const rows = await state.db!.select().from(schema.matches);
    expect(rows.map((r) => r.matchNo).sort()).toEqual([1, 2]);
    expect(rows.every((r) => r.status === "draft")).toBe(true);
  });

  it("cached images still get 403 SUBSCRIPTION_REQUIRED for a free caller (guards before cache)", async () => {
    await completedOcrRequest(); // cache is warm
    const now = new Date();
    await insertSubscription({
      userId: MEMBER,
      status: "revoked",
      periodStartedAt: new Date(now.getTime() - 10 * 86_400_000),
      expiresAt: new Date(now.getTime() + 20 * 86_400_000),
      ocrQuota: 500,
    });

    const res = await ocrRequest();
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("SUBSCRIPTION_REQUIRED");
    expect(state.modelCalls).toBe(1);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);
  });

  it("cached images still get 409 QUOTA_EXCEEDED for an over-quota caller", async () => {
    await completedOcrRequest(); // cache is warm
    const orgId = await orgIdFor();
    await insertUsage(MEMBER, orgId, new Date(Date.now() - 3_600_000), 500);

    const res = await ocrRequest();
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      error: { code: string; quota: string };
    };
    expect(body.error.code).toBe("QUOTA_EXCEEDED");
    expect(body.error.quota).toBe("monthly_ocr_calls");
    expect(state.modelCalls).toBe(1);
    // The blocked cache attempt wrote no usage row of its own.
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(501);
  });
});

describe("POST /api/ocr — result cache attribution", () => {
  it("a cache hit for the same ordered upload KEEPS its screenshot attribution (the key is order-sensitive)", async () => {
    await completedOcrRequest(SESSION, 1, 0); // live read: attribution [1] persisted
    const live = (
      await state.db!.select().from(schema.matches).where(sql`match_no = 1`)
    )[0]!;
    expect(live.rawSquadData![0]).toHaveProperty("sourceScreenshots", [1]);

    const res = await ocrRequest(SESSION, 2, 0); // same images, same order → cache hit
    expect(res.status).toBe(200);
    const body = (await res.json()) as { model: string };
    expect(body.model).toBe("cache");
    const hit = (
      await state.db!.select().from(schema.matches).where(sql`match_no = 2`)
    )[0]!;
    expect(hit.rawSquadData).toHaveLength(4);
    for (const squad of hit.rawSquadData!) {
      expect(squad).toHaveProperty("sourceScreenshots", [1]);
    }
    // Still a cache hit: no second model call, no new usage row.
    expect(state.modelCalls).toBe(1);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);
  });

  it("a REORDERED re-upload misses the cache (202 live job) instead of inheriting wrong attribution", async () => {
    // Two distinct screenshots uploaded as [A, B]…
    const ordered = new FormData();
    ordered.set("sessionId", SESSION);
    ordered.set("matchNo", "1");
    ordered.append(
      "images",
      new File([Buffer.from(PNG_B64, "base64")], "a.png", { type: "image/png" }),
    );
    ordered.append(
      "images",
      new File([PNG_ALT_BYTES], "b.png", { type: "image/png" }),
    );
    const first = await POST(
      new Request("http://localhost:3054/api/ocr", {
        method: "POST",
        headers: { "x-scrimly-no-origin-test": "1" },
        body: ordered,
      }),
    );
    expect(first.status).toBe(202);
    const firstTicket = (await first.json()) as { jobId: string };
    expect((await waitForJob(firstTicket.jobId)).state).toBe("done");
    expect(state.modelCalls).toBe(1);

    // …then the SAME two screenshots in REVERSED order must miss.
    const reversed = new FormData();
    reversed.set("sessionId", SESSION);
    reversed.set("matchNo", "2");
    reversed.append(
      "images",
      new File([PNG_ALT_BYTES], "b.png", { type: "image/png" }),
    );
    reversed.append(
      "images",
      new File([Buffer.from(PNG_B64, "base64")], "a.png", { type: "image/png" }),
    );
    const second = await POST(
      new Request("http://localhost:3054/api/ocr", {
        method: "POST",
        headers: { "x-scrimly-no-origin-test": "1" },
        body: reversed,
      }),
    );
    expect(second.status).toBe(202); // live job — NOT a 200 cache hit
    const secondTicket = (await second.json()) as { jobId: string };
    expect((await waitForJob(secondTicket.jobId)).state).toBe("done");
    expect(state.modelCalls).toBe(2);
  });
});

describe("POST /api/ocr — consensus double-read (opt-in)", () => {
  it("consensus BYPASSES a warm single-read cache: 202 (not a cache 200), two model reads, exactly ONE new usage row, AGREED persisted", async () => {
    await completedOcrRequest(SESSION, 1, 0); // single read warms the cache
    expect(state.modelCalls).toBe(1);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);

    // Same images, match 2, toggle ON: must NOT be served from the cache.
    const res = await ocrRequest(SESSION, 2, 0, true);
    expect(res.status).toBe(202);
    const ticket = (await res.json()) as { ok: boolean; jobId: string };
    expect(ticket.ok).toBe(true);
    const settled = await waitForJob(ticket.jobId);
    expect(settled.state).toBe("done");

    // Two independent reads happened (the fake returns identical squads),
    // but exactly one usage event was metered for match 2.
    expect(state.modelCalls).toBe(3);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(2);

    const match2 = (
      await state.db!
        .select()
        .from(schema.matches)
        .where(sql`match_no = 2`)
    )[0]!;
    expect(match2.status).toBe("draft");
    expect(match2.readWarnings).toEqual([{ code: "CONSENSUS_AGREED" }]);
  });

  it("a consensus read is never STORED for single-read reuse: a later single request for the same images on a fresh match still goes live or hits only the original single entry — never a consensus outcome", async () => {
    // Variant-0 images have never been read in this test (fresh DB + cache
    // reset per test): a consensus scan of match 1 first...
    await completedOcrRequest(SESSION, 1, 0, true);
    expect(state.modelCalls).toBe(2);
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(1);

    // ...must leave the single-read cache cold: the same images as a plain
    // single read on match 2 enqueue a REAL job (202), not a 200 cache hit.
    const res = await ocrRequest(SESSION, 2, 0);
    expect(res.status).toBe(202);
    const ticket = (await res.json()) as { jobId: string };
    const settled = await waitForJob(ticket.jobId);
    expect(settled.state).toBe("done");
    expect(state.modelCalls).toBe(3);

    const match2 = (
      await state.db!
        .select()
        .from(schema.matches)
        .where(sql`match_no = 2`)
    )[0]!;
    // The single read carries no consensus outcome.
    expect(match2.readWarnings).toEqual([]);
  });

  it("every consensus request goes live again (no consensus-to-consensus cache serving)", async () => {
    await completedOcrRequest(SESSION, 1, 0, true);
    expect(state.modelCalls).toBe(2);
    await completedOcrRequest(SESSION, 2, 0, true);
    expect(state.modelCalls).toBe(4);
    // One usage event per accepted scan throughout.
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(2);
  });
});
