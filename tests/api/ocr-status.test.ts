import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { POST } from "@/app/api/ocr/route";
import { GET as STATUS } from "@/app/api/ocr/status/route";
import {
  resetOcrQueueForTests,
  setOcrQueueExecutor,
  type JobExecution,
} from "@/lib/gemini/queue";
import { resetOcrCacheForTests } from "@/lib/ocr/cache";

import { testDb } from "../helpers/pg";
import { ensureOrg } from "../helpers/orgs";

/**
 * GET /api/ocr/status perimeter + state machine (B7). Auth is mocked at the
 * single getAuthedUser seam; the DB is a real throwaway Postgres. OCR runs in
 * SAMPLE_OCR fixture mode (no network) unless a test explicitly wants the
 * GEMINI_NO_KEY failure path.
 */

const OWNER = "11111111-1111-1111-1111-111111111111";
const MEMBER = "33333333-3333-3333-3333-333333333333";
const SESSION = "bbbbb001-0000-4000-8000-000000000001";

const state = vi.hoisted(() => ({
  db: undefined as unknown as Awaited<ReturnType<typeof testDb>>["db"] | undefined,
  cleanup: undefined as unknown as (() => Promise<void>) | undefined,
  currentUser: undefined as string | null | undefined,
}));

vi.mock("@/lib/supabase/server", () => ({
  getAuthedUser: vi.fn(async () =>
    state.currentUser
      ? { id: state.currentUser, email: `${state.currentUser}@test.dev` }
      : null,
  ),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => state.db }));

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// A distinct valid PNG header (2px wide) for tests needing a cache MISS.
const PNG_ALT_BYTES = (() => {
  const bytes = Buffer.from(PNG_B64, "base64");
  bytes[19] = 2;
  return bytes;
})();

beforeEach(async () => {
  resetOcrQueueForTests();
  resetOcrCacheForTests();
  const t = await testDb();
  state.db = t.db;
  state.cleanup = t.cleanup;
  state.currentUser = MEMBER;
  for (const u of [OWNER, MEMBER]) {
    await t.db.execute(
      sql`insert into auth.users (id, email) values (${u}, ${u + "@test.dev"}) on conflict (id) do nothing`,
    );
  }
  const orgId = await ensureOrg(t.db, OWNER, "Status Org");
  await t.db
    .insert(schema.orgMembers)
    .values({ orgId, userId: MEMBER, role: "member" });
  await t.db.insert(schema.sessions).values({
    id: SESSION,
    userId: OWNER,
    orgId,
    name: "Status Session",
    plannedMatches: 3,
    teamCount: 4,
    scoringRules: { kill_points: 1, placement_points: {}, default_placement_points: 0 },
  });
  // S2: OCR requires an active subscription (the trial tier is gone). The
  // POSTing member holds a monthly plan.
  const now = Date.now();
  await t.db.insert(schema.subscriptions).values({
    userId: MEMBER,
    plan: "monthly",
    status: "active",
    periodStartedAt: new Date(now - 86_400_000).toISOString(),
    expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
    ocrQuota: 600,
    grantedBy: OWNER,
  });
});

afterAll(async () => {
  await state.cleanup?.();
  resetOcrQueueForTests();
});

function statusRequest(jobId: string, headers?: HeadersInit): Promise<Response> {
  return STATUS(
    new Request(
      `http://localhost:3054/api/ocr/status?jobId=${encodeURIComponent(jobId)}`,
      { headers },
    ),
  );
}

async function postOcr(alt = false): Promise<string> {
  const form = new FormData();
  form.set("sessionId", SESSION);
  form.set("matchNo", "1");
  const bytes = alt ? PNG_ALT_BYTES : Buffer.from(PNG_B64, "base64");
  form.append("images", new File([bytes], "shot.png", { type: "image/png" }));
  const res = await POST(
    new Request("http://localhost:3054/api/ocr", {
      method: "POST",
      headers: { "x-scrimly-no-origin-test": "1" },
      body: form,
    }),
  );
  expect(res.status).toBe(202);
  const body = (await res.json()) as { jobId: string; position: number };
  return body.jobId;
}

async function settled(jobId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 300; i++) {
    const res = await statusRequest(jobId);
    const body = (await res.json()) as Record<string, unknown>;
    if (body.state === "done" || body.state === "failed") return body;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("job never settled");
}

describe("GET /api/ocr/status — perimeter (B7)", () => {
  it("unauthenticated → 401 with no-store", async () => {
    state.currentUser = null;
    const res = await statusRequest("whatever");
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("cross-origin GET → 403", async () => {
    const res = await statusRequest("whatever", {
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("unknown jobId → 404 {state:lost}; no existence leakage", async () => {
    const res = await statusRequest("aaaaaaaa-0000-4000-8000-000000000000");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ state: "lost" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("foreign jobId → 404 {state:lost}, indistinguishable from unknown", async () => {
    process.env.GEMINI_API_KEY = "";
    process.env.SAMPLE_OCR = "1";
    const jobId = await postOcr();
    await settled(jobId);

    // OWNER is a different user (the job belongs to MEMBER): zero leakage.
    state.currentUser = OWNER;
    const foreign = await statusRequest(jobId);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ state: "lost" });

    const unknown = await statusRequest("bbbbbbbb-0000-4000-8000-000000000000");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ state: "lost" });
  });
});

describe("GET /api/ocr/status — state machine (B7)", () => {
  it("done spreads the ingest result; failed delivers the error envelope", async () => {
    process.env.GEMINI_API_KEY = "";
    process.env.SAMPLE_OCR = "1";
    const doneId = await postOcr();
    const done = await settled(doneId);
    expect(done.state).toBe("done");
    expect(done.ok).toBe(true);
    expect(typeof done.matchId).toBe("string");
    expect(done.model).toBe("sample");

    // A second job with no key and no fixtures fails in the worker. Different
    // image bytes keep it a cache MISS (a hit would return 200, not a job).
    process.env.SAMPLE_OCR = "";
    const failedId = await postOcr(true);
    const failed = await settled(failedId);
    expect(failed.state).toBe("failed");
    expect((failed.error as { code: string }).code).toBe("GEMINI_NO_KEY");
  });

  it("lost after a registry restart (new queue instance)", async () => {
    process.env.GEMINI_API_KEY = "";
    process.env.SAMPLE_OCR = "1";
    const jobId = await postOcr();
    await settled(jobId);

    resetOcrQueueForTests(); // simulates a process restart
    const res = await statusRequest(jobId);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ state: "lost" });
  });
});

describe("GET /api/ocr/status — queued position (B7)", () => {
  it("reports position and ahead while jobs wait behind the worker pool", async () => {
    // This test is LAST: it replaces the executor with a never-settling one so
    // queued positions remain observable.
    process.env.GEMINI_API_KEY = "";
    process.env.SAMPLE_OCR = "1";
    setOcrQueueExecutor(
      () => new Promise<JobExecution>(() => {}),
    );
    const ids = Array.from({ length: 8 }, () => postOcr());
    const jobIds = await Promise.all(ids);
    // Let the workers pick their jobs up.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    const seen: Array<{ position: number; ahead: number }> = [];
    for (const jobId of jobIds) {
      const res = await statusRequest(jobId);
      const body = (await res.json()) as {
        state: string;
        position?: number;
        ahead?: number;
      };
      if (body.state === "queued") {
        expect(body.position).toBe(body.ahead! + 1);
        seen.push({ position: body.position!, ahead: body.ahead! });
      } else {
        expect(body.state).toBe("running");
      }
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.max(...seen.map((s) => s.position))).toBe(8);
  });
});
