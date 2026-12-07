import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { POST } from "@/app/api/ocr/route";
import { GET as STATUS } from "@/app/api/ocr/status/route";
import { resetOcrQueueForTests } from "@/lib/gemini/queue";
import { resetOcrCacheForTests } from "@/lib/ocr/cache";

import { testDb } from "../helpers/pg";
import { ensureOrg } from "../helpers/orgs";

/**
 * WP6 guard suite for POST /api/ocr. The auth layer is mocked at its ONLY
 * seam (getAuthedUser — the single identity source); the DB is a real
 * throwaway Postgres wired in by mocking getDb (withUserDb's pooled-client
 * seam). No Gemini call can happen: the GEMINI_NO_KEY branch returns before
 * any model call, and the SAMPLE_OCR branch uses local fixtures.
 */

const OWNER = "11111111-1111-1111-1111-111111111111";
const ATTACKER = "22222222-2222-2222-2222-222222222222";

const state = vi.hoisted(() => ({
  db: undefined as unknown as
    | Awaited<ReturnType<typeof testDb>>["db"]
    | undefined,
  cleanup: (undefined as unknown as
    | Awaited<ReturnType<typeof testDb>>["cleanup"]
    | undefined),
}));

vi.mock("@/lib/supabase/server", () => ({
  getAuthedUser: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => state.db,
}));

import { getAuthedUser } from "@/lib/supabase/server";

const mockedGetAuthedUser = vi.mocked(getAuthedUser);

const RULES = {
  kill_points: 1,
  placement_points: { "1": 10 },
  default_placement_points: 0,
};

const OWNED_SESSION = "ocr-owned-1";
const FOREIGN_SESSION = "ocr-foreign-1";

async function seedSessions() {
  const db = state.db!;
  await db.insert(schema.sessions).values([
    {
      id: OWNED_SESSION,
      userId: OWNER,
      orgId: await ensureOrg(db, OWNER),
      name: "Owned Session",
      plannedMatches: 3,
      teamCount: 16,
      scoringRules: RULES,
      createdAt: new Date().toISOString(),
    },
    {
      id: FOREIGN_SESSION,
      userId: ATTACKER,
      orgId: await ensureOrg(db, ATTACKER),
      name: "Foreign Session",
      plannedMatches: 3,
      teamCount: 16,
      scoringRules: RULES,
      createdAt: new Date().toISOString(),
    },
  ]);

  // S2: OCR requires an active subscription (the trial tier is gone). The
  // owner holds a monthly plan; the attacker holds none — their attempts must
  // still fail at the ownership/entitlement gates, not by accident.
  const now = Date.now();
  await db.insert(schema.subscriptions).values({
    userId: OWNER,
    plan: "monthly",
    status: "active",
    periodStartedAt: new Date(now - 86_400_000).toISOString(),
    expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
    ocrQuota: 600,
    grantedBy: OWNER,
  });
}

// A real 1×1 PNG header: Phase C's fail-closed dimension parser rejects the
// old 8-byte dummy, which never declared IHDR dimensions.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function pngFile(): File {
  return new File([PNG_1X1], "shot.png", { type: "image/png" });
}

/** Valid PNG IHDR declaring 4001×1000 — must be rejected before tx1. */
function oversizedPng(): File {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes.set([0, 0, 0x0f, 0xa1], 16); // width 4001
  bytes.set([0, 0, 0x03, 0xe8], 20); // height 1000
  return new File([bytes], "wide.png", { type: "image/png" });
}

function buildForm(opts: {
  sessionId?: string;
  matchNo?: string;
  userId?: string;
  images?: number;
}): FormData {
  const form = new FormData();
  form.set("sessionId", opts.sessionId ?? OWNED_SESSION);
  if (opts.matchNo !== undefined) form.set("matchNo", opts.matchNo);
  if (opts.userId !== undefined) form.set("userId", opts.userId);
  const images = opts.images ?? 1;
  for (let i = 0; i < images; i++) form.append("images", pngFile());
  return form;
}

function post(form: FormData): Request {
  // Non-production missing-Origin bypass (same as the curl suites use).
  return new Request("http://localhost:3000/api/ocr", {
    method: "POST",
    headers: { "x-scrimly-no-origin-test": "1" },
    body: form,
  });
}

async function expectNoStore(res: Response) {
  expect(res.headers.get("cache-control")).toBe("no-store");
}

/** Phase B: POST is a 202 ticket; terminal results arrive via status. */
async function settledJob(res: Response): Promise<Record<string, unknown>> {
  expect(res.status).toBe(202);
  const ticket = (await res.json()) as { jobId: string };
  for (let i = 0; i < 300; i++) {
    const status = await STATUS(
      new Request(
        `http://localhost:3000/api/ocr/status?jobId=${encodeURIComponent(ticket.jobId)}`,
      ),
    );
    const body = (await status.json()) as Record<string, unknown>;
    if (body.state === "done" || body.state === "failed") return body;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("job never settled");
}

beforeEach(async () => {
  resetOcrQueueForTests();
  resetOcrCacheForTests();
  const { db, cleanup: c } = await testDb();
  state.cleanup = c;
  state.db = db;
  mockedGetAuthedUser.mockReset();
});


afterEach(async () => {
  await state.cleanup?.();
  state.cleanup = undefined;
  vi.unstubAllEnvs();
  state.db = undefined;
});

describe("POST /api/ocr guard stack", () => {
  it("unauthenticated → 401 {error:unauthorized} with no-store", async () => {
    mockedGetAuthedUser.mockResolvedValue(null);
    const res = await POST(post(buildForm({})));
    expect(res.status).toBe(401);
    await expectNoStore(res);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("missing Origin (and no test header) → 403 {error:forbidden}", async () => {
    mockedGetAuthedUser.mockResolvedValue({ id: OWNER, email: null });
    const req = new Request("http://localhost:3000/api/ocr", {
      method: "POST",
      body: buildForm({}),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
    await expectNoStore(res);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("foreign sessionId → 404 {error:not found}; missing sessionId → identical 404", async () => {
    mockedGetAuthedUser.mockResolvedValue({ id: OWNER, email: null });
    await seedSessions();

    const foreign = await POST(
      post(buildForm({ sessionId: FOREIGN_SESSION, matchNo: "1" })),
    );
    expect(foreign.status).toBe(404);
    await expectNoStore(foreign);
    expect(await foreign.json()).toEqual({ error: "not found" });

    const missing = await POST(
      post(buildForm({ sessionId: "nope", matchNo: "1" })),
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not found" });

    // Nothing was written for either attempt.
    expect(await state.db!.select().from(schema.matches)).toHaveLength(0);
  });

  it("owner + invalid form → existing BAD_REQUEST envelope, before any DB/Gemini work", async () => {
    mockedGetAuthedUser.mockResolvedValue({ id: OWNER, email: null });
    await seedSessions();

    const res = await POST(post(buildForm({ matchNo: "nope" })));
    expect(res.status).toBe(400);
    await expectNoStore(res);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("BAD_REQUEST");
    expect(typeof body.error.message).toBe("string");

    expect(await state.db!.select().from(schema.matches)).toHaveLength(0);
  });

  it("oversized image header → 400 BAD_REQUEST before any DB/model work (C3)", async () => {
    mockedGetAuthedUser.mockResolvedValue({ id: OWNER, email: null });
    await seedSessions();
    const form = new FormData();
    form.set("sessionId", OWNED_SESSION);
    form.set("matchNo", "1");
    form.append("images", oversizedPng());

    const res = await POST(post(form));
    await expectNoStore(res);
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("BAD_REQUEST");
    expect(body.error.message).toMatch(/4000|dimension/i);
    expect(await state.db!.select().from(schema.matches)).toHaveLength(0);
  });

  it("spoofed userId in the form is ignored — identity comes only from getAuthedUser", async () => {
    mockedGetAuthedUser.mockResolvedValue({ id: OWNER, email: null });
    await seedSessions();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("SAMPLE_OCR", "");

    // Attacker's id smuggled in the form; the owned session is still accepted
    // and the worker's key-less Gemini branch fails the job (never 401/404).
    const res = await POST(
      post(buildForm({ userId: ATTACKER, matchNo: "1" })),
    );
    await expectNoStore(res);
    const body = await settledJob(res);
    expect(body.state).toBe("failed");
    expect((body.error as { code: string }).code).toBe("GEMINI_NO_KEY");
  });

  it("owner + SAMPLE_OCR fixture mode → 202/done and the draft match row is inserted under RLS", async () => {
    mockedGetAuthedUser.mockResolvedValue({ id: OWNER, email: null });
    await seedSessions();
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("SAMPLE_OCR", "1");

    const res = await POST(post(buildForm({ matchNo: "1" })));
    await expectNoStore(res);
    const body = await settledJob(res);
    expect(body.state).toBe("done");
    expect(body.model).toBe("sample");

    const rows = await state
      .db!.select()
      .from(schema.matches)
      .where(eq(schema.matches.sessionId, OWNED_SESSION));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.matchNo).toBe(1);
    expect(rows[0]!.status).toBe("draft");
  });
});
