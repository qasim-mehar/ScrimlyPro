import { describe, expect, it } from "vitest";

import {
  describeOcrFailure,
  ocrJobStorageKey,
  panelActions,
  panelQueueNote,
  panelRetryMode,
  parseOcrJob,
  queueFileStatus,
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

  it("UNKNOWN fallback does not blame the screenshots either", () => {
    const copy = describeOcrFailure("SOME_NEW_CODE");
    expect(copy.nextStep.toLowerCase()).not.toContain("full result table");
    expect(copy.nextStep.toLowerCase()).not.toContain("make sure each screenshot");
    expect(copy.nextStep).toContain("enter this match by hand");
  });

  it("preserves the server message as the detail", () => {
    const copy = describeOcrFailure("MODEL_FAILED", "model exploded on frame 3");
    expect(copy.detail).toBe("model exploded on frame 3");
    expect(copy.title).toBe("The AI reader is temporarily busy");
  });

  it("MODEL_FAILED copy blames provider unavailability, never the user's screenshots", () => {
    const copy = describeOcrFailure("MODEL_FAILED");
    expect(copy.title).toContain("temporarily busy");
    expect(copy.detail).toContain("temporarily unavailable");
    expect(copy.detail).toContain("not because of your screenshots");
    expect(copy.nextStep.toLowerCase()).toContain("retry");
    expect(copy.nextStep).toContain("enter this match by hand");
    // The old blame-the-screenshots instruction is gone.
    expect(copy.nextStep.toLowerCase()).not.toContain("full result table");
    expect(copy.nextStep.toLowerCase()).not.toContain("make sure each screenshot");
    expect(copy.title.toLowerCase()).not.toContain("screenshot");
  });

  it("strips the raw code prefix and bracketed provider segment from the detail", () => {
    const copy = describeOcrFailure(
      "MODEL_FAILED",
      "MODEL_FAILED: all models unavailable [gemini-3.5-flash-lite status 429]",
    );
    expect(copy.detail).toBe("all models unavailable");
    expect(copy.detail).not.toContain("MODEL_FAILED");
    expect(copy.detail).not.toContain("gemini-");
    expect(copy.detail).not.toContain("429");
  });

  it("strips the real producer bracket shape (no literal 'status' word) and PARSE_FAILED model names", () => {
    const exhausted = describeOcrFailure(
      "MODEL_FAILED",
      "MODEL_FAILED: all models unavailable [gemini-3.1-flash-lite: 429 429 RESOURCE_EXHAUSTED Quota exceeded]",
    );
    expect(exhausted.detail).toBe("all models unavailable");

    const parse = describeOcrFailure(
      "PARSE_FAILED",
      "PARSE_FAILED: model gemini-3.1-flash-lite: response was not valid JSON (bad)",
    );
    expect(parse.detail).toBe("response was not valid JSON (bad)");
    expect(parse.detail).not.toContain("gemini-");
  });

  it("strips nested validation codes and bracketed segments containing inner brackets", () => {
    const validation = describeOcrFailure(
      "VALIDATION_FAILED",
      "VALIDATION_FAILED: BAD_PLACEMENTS: duplicate placement 3",
    );
    expect(validation.detail).toBe("duplicate placement 3");
    expect(validation.detail).not.toContain("BAD_PLACEMENTS");

    const inner = describeOcrFailure(
      "MODEL_FAILED",
      "MODEL_FAILED: all models unavailable [my-custom-model: 429 quota [x] exceeded]",
    );
    expect(inner.detail).toBe("all models unavailable");
    expect(inner.detail).not.toContain("429");
    expect(inner.detail).not.toContain("my-custom-model");
  });

  it("strips unknown-code prefixes and survives unspaced/unterminated brackets and spaced model names", () => {
    const unknown = describeOcrFailure(
      "SOME_NEW_CODE",
      "SOME_NEW_CODE: something broke [my-custom-model: 503 down]",
    );
    expect(unknown.detail).toBe("something broke");

    const unspaced = describeOcrFailure(
      "MODEL_FAILED",
      "MODEL_FAILED: all models unavailable[my-custom-model: 429 quota]",
    );
    expect(unspaced.detail).toBe("all models unavailable");

    const spacedModel = describeOcrFailure(
      "PARSE_FAILED",
      "PARSE_FAILED: model my custom model: response was not valid JSON (bad)",
    );
    expect(spacedModel.detail).toBe("response was not valid JSON (bad)");
  });

  it("preserves benign mid-sentence brackets (file names, quoted player names, JSON snippets)", () => {
    const fileDetail = describeOcrFailure(
      "BAD_REQUEST",
      'BAD_REQUEST: image 1 ("Screenshot [2].png"): file is empty.',
    );
    expect(fileDetail.detail).toBe('image 1 ("Screenshot [2].png"): file is empty.');

    const playerDetail = describeOcrFailure(
      "VALIDATION_FAILED",
      'VALIDATION_FAILED: squad placement 1, player "[Foo]Bar": kills 99 (expected 0–20)',
    );
    expect(playerDetail.detail).toBe(
      'squad placement 1, player "[Foo]Bar": kills 99 (expected 0–20)',
    );

    const snippet = describeOcrFailure(
      "PARSE_FAILED",
      'PARSE_FAILED: model gemini-3.1-flash-lite: response was not valid JSON ("[}" is not valid JSON)',
    );
    expect(snippet.detail).toBe('response was not valid JSON ("[}" is not valid JSON)');

    // Unterminated trailing provider slice (model token + colon) still cuts.
    const unterminated = describeOcrFailure(
      "MODEL_FAILED",
      "MODEL_FAILED: all models unavailable [gemini-3.1-flash-lite: 429 quota exceeded",
    );
    expect(unterminated.detail).toBe("all models unavailable");

    // Unspaced + unterminated, bracket-at-start, and EOL-after-token slices cut too.
    expect(
      describeOcrFailure(
        "MODEL_FAILED",
        "MODEL_FAILED: all models unavailable[gemini-3.1-flash-lite: 429 quota exceeded",
      ).detail,
    ).toBe("all models unavailable");
    expect(
      describeOcrFailure(
        "MODEL_FAILED",
        "MODEL_FAILED: [gemini-3.1-flash-lite: 429 quota",
      ).detail,
    ).toBe(
      "The reader couldn't finish this match because the AI service is temporarily unavailable — not because of your screenshots.",
    );
    expect(
      describeOcrFailure(
        "MODEL_FAILED",
        "MODEL_FAILED: all models unavailable [gemini-3.1-flash-lite",
      ).detail,
    ).toBe("all models unavailable");
  });

  it("preserves benign CLOSED brackets containing spaces (unterminated branch requires no closing bracket)", () => {
    const fileDetail = describeOcrFailure(
      "BAD_REQUEST",
      'BAD_REQUEST: image 1 ("Screenshot [final version].png"): file is empty.',
    );
    expect(fileDetail.detail).toBe(
      'image 1 ("Screenshot [final version].png"): file is empty.',
    );

    const playerDetail = describeOcrFailure(
      "VALIDATION_FAILED",
      'VALIDATION_FAILED: squad placement 1, player "Team [Foo Bar]": kills 99 (expected 0–20)',
    );
    expect(playerDetail.detail).toBe(
      'squad placement 1, player "Team [Foo Bar]": kills 99 (expected 0–20)',
    );

    // UNCLOSED benign brackets (OCR player names / file names keep `[`
    // verbatim) open with plain-alpha tokens — no hyphen/digit model
    // signature — so the human reason suffix must survive.
    const unclosedPlayer = describeOcrFailure(
      "VALIDATION_FAILED",
      'VALIDATION_FAILED: squad placement 1, player "[Foo Bar": kills 99 (expected 0–20)',
    );
    expect(unclosedPlayer.detail).toBe(
      'squad placement 1, player "[Foo Bar": kills 99 (expected 0–20)',
    );
    const unclosedFile = describeOcrFailure(
      "BAD_REQUEST",
      'BAD_REQUEST: image 1 ("Screenshot [final version.png"): file is empty.',
    );
    expect(unclosedFile.detail).toBe(
      'image 1 ("Screenshot [final version.png"): file is empty.',
    );

    // Unterminated provider slice with an inner closed bracket still cuts
    // (first `[` carries the hyphenated model-token signature).
    const innerUnterminated = describeOcrFailure(
      "MODEL_FAILED",
      "MODEL_FAILED: all models unavailable [gemini-3.1-flash-lite: 429 quota [x] exceeded",
    );
    expect(innerUnterminated.detail).toBe("all models unavailable");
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

describe("failure-panel decisions (pure)", () => {
  it("resumes whenever a valid ticket is stored, whatever error is on screen", () => {
    // A live ticket means an accepted scan may still be running — including
    // when a PREP_FAILED (add-files) error replaced the poll error on
    // screen. Resuming is always safe; re-uploading can double-charge.
    for (const code of ["STATUS_FAILED", "NETWORK", "PREP_FAILED", "JOB_LOST", "MODEL_FAILED", null, undefined]) {
      expect(panelRetryMode(code, true)).toBe("resume");
    }
    // No ticket → always the normal retry path.
    for (const code of ["STATUS_FAILED", "NETWORK", "PREP_FAILED", null]) {
      expect(panelRetryMode(code, false)).toBe("retry-files");
    }
  });


  it("marks a file unreadable only after a real decode failure", () => {
    expect(queueFileStatus(true, "PREP_FAILED")).toBe("ready");
    expect(queueFileStatus(false, "PREP_FAILED")).toBe("unreadable");
    expect(queueFileStatus(false, "NETWORK")).toBe("preparing");
    expect(queueFileStatus(false, null)).toBe("preparing");
  });

  it("never claims files are queued when the queue is empty", () => {
    expect(panelQueueNote(2)).toContain("still in the queue");
    expect(panelQueueNote(0)).toContain("aren't in the queue");
    expect(panelQueueNote(0)).not.toContain("still in the queue");
  });

  it("offers Retry only with queued files, and remove only with unreadable ones", () => {
    expect(panelActions(2, true)).toEqual({
      showRetry: true,
      showRemoveUnreadable: true,
    });
    expect(panelActions(0, false)).toEqual({
      showRetry: false,
      showRemoveUnreadable: false,
    });
    expect(panelActions(0, true)).toEqual({
      showRetry: false,
      showRemoveUnreadable: true,
    });
  });
});
