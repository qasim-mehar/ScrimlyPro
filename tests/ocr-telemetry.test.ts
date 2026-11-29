import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  aggregateTelemetry,
  formatReport,
  OCR_CALL_FIELDS,
  OCR_JOB_FIELDS,
  parseTelemetryLines,
  percentile,
  reportFromLines,
} from "@/lib/ocr/telemetry";

// ---------------------------------------------------------------------------
// D5 fake transport: defaultCallModel is exercised through generateSquads with
// no injected callModel. No key is printed, no network call is made.
// ---------------------------------------------------------------------------
const sdk = vi.hoisted(() => ({ mode: "ok" as "ok" | "error" }));

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    constructor() {}
    models = {
      generateContent: async () => {
        if (sdk.mode === "error") throw new Error("429 RESOURCE_EXHAUSTED");
        return {
          text: "[]",
          usageMetadata: { promptTokenCount: 8123, candidatesTokenCount: 1500 },
        };
      },
    };
  },
}));

const { generateSquads } = await import("@/lib/gemini/client");

const SCRIPT = path.resolve(process.cwd(), "scripts/ocr-report.mjs");
const IMAGES = [{ mimeType: "image/jpeg" as const, dataBase64: "ZmFrZQ==" }];

function line(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

const CALL = (over: Record<string, unknown> = {}) =>
  line({
    v: 1,
    kind: "ocr_call",
    ts: "2026-11-29T10:00:00.000Z",
    model: "gemini-3.1-flash-lite",
    outcome: "ok",
    retried: false,
    latencyMs: 100,
    tokensIn: 1000,
    tokensOut: 200,
    orgId: "org-1",
    userId: "user-1",
    jobId: "job-1",
    queueWaitMs: 10,
    attempt: 1,
    ...over,
  });

const JOB = (over: Record<string, unknown> = {}) =>
  line({
    v: 1,
    kind: "ocr_job",
    ts: "2026-11-29T10:00:05.000Z",
    outcome: "persisted",
    retried: false,
    squads: 16,
    orgId: "org-1",
    userId: "user-1",
    jobId: "job-1",
    ...over,
  });

/** Fixed fixture: 4 calls + 5 jobs with hand-computable aggregates. */
const FIXTURE_LINES = [
  CALL(),
  CALL({ model: "gemini-3.1-flash-lite", retried: true, latencyMs: 200, tokensIn: 2000, tokensOut: 400, queueWaitMs: 30, attempt: 2 }),
  CALL({ model: "gemini-3.5-flash-lite", outcome: "provider_error", latencyMs: 300, tokensIn: 3000, tokensOut: 600, queueWaitMs: 50, attempt: 1, jobId: "job-2" }),
  CALL({ model: "gemini-3.5-flash-lite", outcome: "parse_failed", latencyMs: 400, tokensIn: null, tokensOut: null, queueWaitMs: null, jobId: "job-3" }),
  JOB(),
  JOB({ jobId: "job-4", ts: "2026-11-29T10:01:00.000Z" }),
  JOB({ outcome: "validation_failed", orgId: "org-2", jobId: "job-5" }),
  JOB({ outcome: "quota_discarded", orgId: "org-2", jobId: "job-6" }),
  JOB({ outcome: "error", orgId: "org-3", jobId: "job-7" }),
];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  sdk.mode = "ok";
});

describe("parser — v1 contract + whitelist", () => {
  it("valid ocr_call line → typed record with exactly the whitelisted keys", () => {
    const { records, skipped } = parseTelemetryLines([
      line({
        v: 1,
        kind: "ocr_call",
        ts: "2026-11-29T10:00:00.000Z",
        model: "gemini-3.1-flash-lite",
        outcome: "ok",
        retried: false,
        latencyMs: 15230,
        tokensIn: 8123,
        tokensOut: 1500,
        orgId: "org-1",
        userId: "user-1",
        jobId: "job-1",
        queueWaitMs: 45,
        attempt: 1,
        playerName: "SECRET PII",
        imageData: "base64...",
      }),
    ]);
    expect(skipped).toBe(0);
    expect(records).toHaveLength(1);
    expect(Object.keys(records[0])).toEqual([...OCR_CALL_FIELDS]);
    expect(records[0]).toMatchObject({
      v: 1,
      kind: "ocr_call",
      model: "gemini-3.1-flash-lite",
      outcome: "ok",
      latencyMs: 15230,
      tokensIn: 8123,
      tokensOut: 1500,
      queueWaitMs: 45,
      attempt: 1,
    });
    expect(records[0]).not.toHaveProperty("playerName");
    expect(records[0]).not.toHaveProperty("imageData");
  });

  it("missing fields → nulls, no throw; unknown outcome → null", () => {
    const { records } = parseTelemetryLines([
      line({ v: 1, kind: "ocr_call" }),
      line({ v: 1, kind: "ocr_job", outcome: "not-a-contract-outcome", squads: -3 }),
    ]);
    expect(records[0]).toMatchObject({
      kind: "ocr_call",
      ts: null,
      model: null,
      outcome: null,
      retried: null,
      latencyMs: null,
      tokensIn: null,
      tokensOut: null,
      orgId: null,
      userId: null,
      jobId: null,
      queueWaitMs: null,
      attempt: null,
    });
    expect(records[1]).toMatchObject({
      kind: "ocr_job",
      outcome: null,
      ts: null,
      squads: null, // negative values are dropped, not aggregated
      orgId: null,
    });
  });

  it("garbage / non-contract lines are skipped silently and counted", () => {
    const { records, skipped } = parseTelemetryLines([
      "",
      "not json",
      "{}",
      line({ v: 2, kind: "ocr_call" }),
      line({ v: 1, kind: "something_else" }),
      CALL(),
    ]);
    expect(records).toHaveLength(1);
    expect(skipped).toBe(4);
  });

  it("job lines also drop every field outside the frozen whitelist", () => {
    const { records } = parseTelemetryLines([
      JOB({
        email: "someone@example.com",
        squadNames: ["PII"],
        prompt: "secret",
        reason: "job_deadline", // Phase B's explicit B12 exception — still not v1
      }),
    ]);
    expect(Object.keys(records[0])).toEqual([...OCR_JOB_FIELDS]);
    const serialized = JSON.stringify(records[0]);
    expect(serialized).not.toContain("example.com");
    expect(serialized).not.toContain("job_deadline");
  });
});

describe("aggregation — D2/D3 shapes", () => {
  it("fixed fixture → exact model counts, retry %, tokens, p95, org scans, queue stats", () => {
    const report = reportFromLines(FIXTURE_LINES);
    expect(report.window).toMatchObject({
      from: "2026-11-29T10:00:00.000Z",
      to: "2026-11-29T10:01:00.000Z",
      records: 9,
      skipped: 0,
      calls: 4,
      jobs: 5,
    });
    expect(report.models).toEqual([
      {
        model: "gemini-3.1-flash-lite",
        calls: 2,
        ok: 2,
        providerError: 0,
        parseFailed: 0,
        retryRatePct: 50,
        tokensIn: 3000,
        tokensOut: 600,
        avgTokensIn: 1500,
        avgTokensOut: 300,
        latencyAvgMs: 150,
        latencyP95Ms: 195, // rank 0.95 → 100 + (200-100)*0.95
      },
      {
        model: "gemini-3.5-flash-lite",
        calls: 2,
        ok: 0,
        providerError: 1,
        parseFailed: 1,
        retryRatePct: 0,
        tokensIn: 3000,
        tokensOut: 600,
        avgTokensIn: 1500,
        avgTokensOut: 300,
        latencyAvgMs: 350,
        latencyP95Ms: 395, // 300 + (400-300)*0.95
      },
    ]);
    expect(report.orgs).toEqual([
      { orgId: "org-1", scans: 2, jobsFailed: 0 },
      { orgId: "org-2", scans: 0, jobsFailed: 2 },
      { orgId: "org-3", scans: 0, jobsFailed: 1 },
    ]);
    expect(report.global).toEqual({
      validationFailedRatePct: 20,
      validationFailed: 1,
      jobsWithOutcome: 5,
      quotaDiscarded: 1,
      queueWaitAvgMs: 30,
      queueWaitP95Ms: 48, // [10,30,50] → rank 1.9 → 30 + 20*0.9
    });
  });

  it("p95 is linear-interpolated (documented definition), including n=1", () => {
    expect(percentile([], 0.95)).toBeNull();
    expect(percentile([42], 0.95)).toBe(42);
    expect(percentile([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000], 0.95)).toBeCloseTo(955);
    expect(percentile([10, 20, 30], 0.95)).toBe(29);
  });

  it("queue stats are null when absent; zeroed empty report renders cleanly", () => {
    const withoutQueue = reportFromLines([
      CALL({ queueWaitMs: null, latencyMs: null }),
      JOB({ outcome: "validation_failed" }),
    ]);
    expect(withoutQueue.models[0].latencyAvgMs).toBeNull();
    expect(withoutQueue.models[0].latencyP95Ms).toBeNull();
    expect(formatReport(withoutQueue)).toContain("n/a");
    expect(withoutQueue.global.queueWaitAvgMs).toBeNull();
    expect(withoutQueue.global.queueWaitP95Ms).toBeNull();
    expect(withoutQueue.global.validationFailedRatePct).toBe(100);

    const empty = aggregateTelemetry([]);
    expect(empty.models).toEqual([]);
    expect(empty.orgs).toEqual([]);
    expect(empty.global).toMatchObject({
      validationFailedRatePct: 0,
      quotaDiscarded: 0,
      queueWaitAvgMs: null,
      queueWaitP95Ms: null,
    });
    const rendered = formatReport(empty);
    expect(rendered).not.toMatch(/NaN|undefined|Infinity/);
    expect(rendered).toContain("(none)");
    expect(rendered).toContain("n/a avg / n/a p95");
  });

  it("skipped-count flows from parser through reportFromLines", () => {
    const report = reportFromLines(["garbage", ...FIXTURE_LINES]);
    expect(report.window.skipped).toBe(1);
    expect(report.window.records).toBe(9);
  });
});

describe("thin shell — scripts/ocr-report.mjs", () => {
  it("--help exits 0 with usage text and no side effects (even with bad flags)", () => {
    for (const extra of ["--file", "does-not-exist", "--bogus"]) {
      const stdout = execFileSync(process.execPath, [SCRIPT, "--help", extra], {
        encoding: "utf8",
      });
      expect(stdout).toContain("Usage:");
      expect(stdout).toContain("--since");
    }
  });

  it("--file fixture produces the same numbers as feeding lines directly", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ocr-report-"));
    const file = path.join(dir, "lines.txt");
    try {
      writeFileSync(file, `${FIXTURE_LINES.join("\n")}\n`, "utf8");
      const stdout = execFileSync(process.execPath, [SCRIPT, "--file", file, "--json"], {
        encoding: "utf8",
      });
      expect(JSON.parse(stdout)).toEqual(reportFromLines(FIXTURE_LINES));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("D5 — defaultCallModel v1 emission (only when Phase B has not landed)", () => {
  it("ok outcome emits a contract-valid ocr_call line with usage counts", async () => {
    vi.stubEnv("GEMINI_API_KEY", "fake-key-for-test");
    vi.stubEnv("GEMINI_MODEL", "test-model");
    vi.stubEnv("GEMINI_MODEL_FALLBACKS", "");
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    try {
      await generateSquads(IMAGES, 1);
    } finally {
      spy.mockRestore();
    }
    expect(logs).toHaveLength(1);
    const { records, skipped } = parseTelemetryLines(logs);
    expect(skipped).toBe(0);
    expect(Object.keys(records[0])).toEqual([...OCR_CALL_FIELDS]);
    expect(records[0]).toMatchObject({
      kind: "ocr_call",
      model: "test-model",
      outcome: "ok",
      retried: false,
      tokensIn: 8123,
      tokensOut: 1500,
      orgId: null,
      userId: null,
      jobId: null,
      queueWaitMs: null,
      attempt: null,
    });
    expect((records[0] as { latencyMs: number }).latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("provider error emits a contract-valid error line", async () => {
    vi.stubEnv("GEMINI_API_KEY", "fake-key-for-test");
    vi.stubEnv("GEMINI_MODEL", "test-model");
    vi.stubEnv("GEMINI_MODEL_FALLBACKS", "");
    sdk.mode = "error";
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    try {
      await expect(generateSquads(IMAGES, 1)).rejects.toThrow("MODEL_FAILED");
    } finally {
      spy.mockRestore();
    }
    expect(logs).toHaveLength(1);
    const { records } = parseTelemetryLines(logs);
    expect(records[0]).toMatchObject({ kind: "ocr_call", model: "test-model", outcome: "provider_error" });
    expect(records[0]).toHaveProperty("tokensIn", null);
    expect(records[0]).toHaveProperty("tokensOut", null);
  });
});
