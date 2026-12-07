import { describe, expect, it } from "vitest";

import {
  describeOcrFailure,
  ocrJobStorageKey,
  parseOcrJob,
  serializeOcrJob,
} from "@/lib/ocr/upload-feedback";

const KNOWN_CODES = [
  "PREP_FAILED",
  "UPLOAD_FAILED",
  "STATUS_FAILED",
  "JOB_LOST",
  "NETWORK",
  "VALIDATION_FAILED",
  "MODEL_FAILED",
  "PARSE_FAILED",
  "GEMINI_NO_KEY",
  "SUBSCRIPTION_REQUIRED",
  "UNKNOWN",
  "BAD_REQUEST",
  "SESSION_NOT_FOUND",
  "SESSION_COMPLETED",
  "MATCH_NO_INVALID",
  "MATCH_CONFIRMED",
  "SAMPLE_UNAVAILABLE",
] as const;

describe("describeOcrFailure — plain language for every code", () => {
  it.each(KNOWN_CODES)("%s maps to a non-empty title, detail and next step", (code) => {
    const copy = describeOcrFailure(code);
    expect(copy.title.trim().length).toBeGreaterThan(0);
    expect(copy.detail.trim().length).toBeGreaterThan(0);
    expect(copy.nextStep.trim().length).toBeGreaterThan(0);
  });

  it("never headlines the raw code", () => {
    for (const code of KNOWN_CODES) {
      expect(describeOcrFailure(code).title).not.toContain(code);
    }
  });

  it("unknown, empty and missing codes get the honest fallback (never empty)", () => {
    for (const code of ["SOME_NEW_SERVER_CODE", "", "   ", null, undefined]) {
      const copy = describeOcrFailure(code);
      expect(copy.title).toBe("Couldn't read these screenshots");
      expect(copy.nextStep.trim().length).toBeGreaterThan(0);
    }
  });

  it("preserves the server message as the detail", () => {
    const copy = describeOcrFailure("MODEL_FAILED", "model exploded on frame 3");
    expect(copy.detail).toBe("model exploded on frame 3");
    expect(copy.title).toBe("We couldn't read those screenshots");
  });

  it("falls back to the default detail when the message is blank", () => {
    expect(describeOcrFailure("NETWORK", "  ").detail).toContain("lost contact");
  });

  it("gives JOB_LOST an honest re-upload step with no double-charge promise beyond completion", () => {
    const copy = describeOcrFailure("JOB_LOST");
    expect(copy.nextStep).toContain("only be charged for the scan that completes");
  });
});

describe("OCR job storage helpers — scoped resume", () => {
  const scope = { sessionId: "sess-123", matchNo: 2 };

  it("builds a per-session+match storage key", () => {
    expect(ocrJobStorageKey("sess-123", 2)).toBe(
      "scrimlypro:ocr-job:sess-123:2",
    );
    expect(ocrJobStorageKey("sess-123", 3)).not.toBe(
      ocrJobStorageKey("sess-123", 2),
    );
  });

  it("round-trips a well-formed job for the matching scope", () => {
    const savedAt = Date.now();
    const raw = serializeOcrJob({
      sessionId: "sess-123",
      matchNo: 2,
      jobId: "job_abc-123",
      savedAt,
    });
    expect(parseOcrJob(raw, scope)).toEqual({
      sessionId: "sess-123",
      matchNo: 2,
      jobId: "job_abc-123",
      savedAt,
    });
  });

  it("rejects corrupt, foreign and mismatched values", () => {
    const good = serializeOcrJob({
      sessionId: "sess-123",
      matchNo: 2,
      jobId: "job_abc-123",
      savedAt: Date.now(),
    });
    // corrupt JSON / empty / null
    expect(parseOcrJob("{not json", scope)).toBeNull();
    expect(parseOcrJob("", scope)).toBeNull();
    expect(parseOcrJob(null, scope)).toBeNull();
    expect(parseOcrJob('"just-a-string"', scope)).toBeNull();
    expect(parseOcrJob("[]", scope)).toBeNull();
    // foreign session / different match
    expect(
      parseOcrJob(good, { sessionId: "other-session", matchNo: 2 }),
    ).toBeNull();
    expect(parseOcrJob(good, { sessionId: "sess-123", matchNo: 3 })).toBeNull();
    // malformed job ids
    for (const bad of ["", "has space", "  padded  ", 42, null]) {
      const raw = JSON.stringify({
        sessionId: "sess-123",
        matchNo: 2,
        jobId: bad,
        savedAt: 1,
      });
      expect(parseOcrJob(raw, scope), String(bad)).toBeNull();
    }
  });

  it("rejects a missing/invalid savedAt instead of laundering it to now", () => {
    for (const savedAt of [undefined, null, "now", Number.NaN]) {
      const raw = JSON.stringify({
        sessionId: "sess-123",
        matchNo: 2,
        jobId: "job_ok",
        savedAt,
      });
      expect(parseOcrJob(raw, scope), String(savedAt)).toBeNull();
    }
  });

  it("rejects stale and far-future tickets, accepts a just-saved one", () => {
    const now = Date.now();
    const mk = (savedAt: number) =>
      JSON.stringify({
        sessionId: "sess-123",
        matchNo: 2,
        jobId: "job_ok",
        savedAt,
      });
    // Older than the 10-minute freshness window: finished server-side.
    expect(parseOcrJob(mk(now - 11 * 60_000), scope)).toBeNull();
    expect(parseOcrJob(mk(1), scope)).toBeNull();
    // Far-future stamps are tampered/corrupt.
    expect(parseOcrJob(mk(now + 3_600_000), scope)).toBeNull();
    // Fresh ticket resumes.
    expect(parseOcrJob(mk(now - 5_000), scope)?.jobId).toBe("job_ok");
  });

  it("never shows GEMINI_NO_KEY's internal server message verbatim", () => {
    const copy = describeOcrFailure(
      "GEMINI_NO_KEY",
      "GEMINI_API_KEY is not set. Set the key or run with SAMPLE_OCR=1.",
    );
    expect(copy.detail).not.toContain("GEMINI_API_KEY");
    expect(copy.detail).toContain("isn't configured");
  });
});
