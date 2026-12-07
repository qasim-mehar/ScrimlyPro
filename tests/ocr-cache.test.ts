import { describe, expect, it } from "vitest";

import {
  CACHE_MODEL,
  createOcrCache,
  DEFAULT_MAX_ENTRIES,
  imageContentHash,
  ocrCacheKey,
  warningsForTeamCount,
  type CachedExtraction,
} from "@/lib/ocr/cache";
import { OCR_PROMPT_VERSION } from "@/lib/gemini/client";
import type { ImageInput } from "@/lib/gemini/client";

function image(base64: string): ImageInput {
  return { mimeType: "image/jpeg", dataBase64: base64 };
}

function extraction(name = "P1"): CachedExtraction {
  return {
    squads: [
      {
        placement: 1,
        squadTag: "",
        confidence: "high",
        players: [{ name, kills: 2 }],
      },
    ],
    warnings: [{ code: "LOBBY_KILLS_HIGH", total: 101 }],
  };
}

describe("createOcrCache — hit / miss / immutability", () => {
  it("miss → set → hit returns the stored squads and warnings", () => {
    const cache = createOcrCache();
    expect(cache.get("k")).toBeNull();
    const value = extraction();
    cache.set("k", value);
    expect(cache.get("k")).toEqual(value);
    expect(CACHE_MODEL).toBe("cache");
  });

  it("mutating the returned or original payload cannot corrupt the cached copy", () => {
    const cache = createOcrCache();
    const value = extraction("Original");
    cache.set("k", value);

    value.squads[0]!.players[0]!.name = "Input mutated";
    expect(cache.get("k")!.squads[0]!.players[0]!.name).toBe("Original");

    const got = cache.get("k")!;
    got.squads[0]!.players[0]!.name = "Caller mutated";
    const gotWarning = got.warnings[0]!;
    if (gotWarning.code === "LOBBY_KILLS_HIGH") gotWarning.total = 999;
    const again = cache.get("k")!;
    expect(again.squads[0]!.players[0]!.name).toBe("Original");
    expect(again.warnings[0]).toEqual({ code: "LOBBY_KILLS_HIGH", total: 101 });
    // Only the extraction payload lives in the cache — never image bytes.
    expect(Object.keys(again).sort()).toEqual(["squads", "warnings"]);
  });

  it("screenshot attribution round-trips through the cache clone (indices only, still no image bytes)", () => {
    const cache = createOcrCache();
    const value = extraction();
    value.squads[0]!.sourceScreenshots = [1, 3];
    cache.set("k", value);

    const got = cache.get("k")!;
    expect(got.squads[0]?.sourceScreenshots).toEqual([1, 3]);
    expect(Object.keys(got).sort()).toEqual(["squads", "warnings"]);
    // Mutating the served copy cannot corrupt the cached attribution.
    got.squads[0]!.sourceScreenshots!.push(99);
    expect(cache.get("k")!.squads[0]?.sourceScreenshots).toEqual([1, 3]);
  });

  // (The consensus cache BYPASS is route-level — the key has no consensus
  // dimension — and is pinned end-to-end in
  // tests/api/ocr-entitlement.test.ts, not by a key-equality tautology here.)

  it("same ordered upload hits WITH its attribution; the stored payload still carries no image bytes", () => {
    const cache = createOcrCache();
    const a = image("YQ==");
    const b = image("Yg==");
    const value = extraction();
    value.squads[0]!.sourceScreenshots = [2, 3];
    cache.set(ocrCacheKey([a, b]), value);

    // Same order → same key → hit carrying the original attribution.
    const got = cache.get(ocrCacheKey([a, b]))!;
    expect(got.squads[0]?.sourceScreenshots).toEqual([2, 3]);
    // Only JSON squads/warnings are ever retained — no image bytes/base64.
    expect(Object.keys(got).sort()).toEqual(["squads", "warnings"]);
    expect(JSON.stringify(got)).not.toContain("YQ==");
    expect(JSON.stringify(got)).not.toContain("Yg==");
    // Reversed order → different key → miss (never relabelled attribution).
    expect(cache.get(ocrCacheKey([b, a]))).toBeNull();
  });
});

describe("createOcrCache — Pacific-day TTL (DST-safe)", () => {
  it("expires across Pacific midnight but survives spring-forward within a day", () => {
    // 2026-03-08 is US spring-forward: 09:00Z = 01:00 PST, 10:01Z = 03:01 PDT.
    let now = Date.parse("2026-03-08T09:00:00Z");
    const cache = createOcrCache({ now: () => now });
    cache.set("k", extraction());
    now = Date.parse("2026-03-08T10:01:00Z");
    expect(cache.get("k")).not.toBeNull(); // same Pacific calendar day
    now = Date.parse("2026-03-09T07:01:00Z");
    expect(cache.get("k")).toBeNull(); // midnight Pacific has passed
  });

  it("expires across Pacific midnight after fall-back too", () => {
    // 2026-11-01 is fall-back: 10:00Z is still 02:00 PST on the SAME day.
    let now = Date.parse("2026-11-01T09:00:00Z");
    const cache = createOcrCache({ now: () => now, tz: "America/Los_Angeles" });
    cache.set("k", extraction());
    now = Date.parse("2026-11-01T10:00:00Z");
    expect(cache.get("k")).not.toBeNull();
    now = Date.parse("2026-11-02T08:00:00Z");
    expect(cache.get("k")).toBeNull();
  });
});

describe("createOcrCache — LRU", () => {
  it("evicts the oldest unread entry; a touched entry refreshes recency", () => {
    expect(DEFAULT_MAX_ENTRIES).toBe(200);
    const now = Date.parse("2026-11-29T12:00:00Z");
    const cache = createOcrCache({ now: () => now, maxEntries: 200 });
    for (let i = 0; i < 200; i++) cache.set(`k${i}`, extraction(`P${i}`));

    expect(cache.get("k0")).not.toBeNull(); // k0 is now the most recent
    cache.set("k200", extraction("P200"));

    expect(cache.size).toBe(200);
    expect(cache.get("k0")).not.toBeNull(); // touched → survives
    expect(cache.get("k1")).toBeNull(); // oldest unread → evicted
    expect(cache.get("k200")).not.toBeNull();
  });
});

describe("ocrCacheKey — content hashes in upload order + prompt version (team count NOT in the key)", () => {
  it("identical buffers in a DIFFERENT order produce a different key (reordered re-uploads miss instead of mislabelling attribution)", () => {
    const a = image("YQ==");
    const b = image("Yg==");
    expect(ocrCacheKey([a, b])).not.toBe(ocrCacheKey([b, a]));
    expect(ocrCacheKey([a, b], OCR_PROMPT_VERSION)).not.toBe(
      ocrCacheKey([b, a], OCR_PROMPT_VERSION),
    );
    // Same order is still a deterministic hit.
    expect(ocrCacheKey([a, b])).toBe(ocrCacheKey([a, b]));
  });

  it("the key carries no team count: the default key is the current prompt-version key, so fixing the setup after a read still hits", () => {
    const a = image("YQ==");
    const b = image("Yg==");
    // There is no team-count parameter any more; a 16-team session and the
    // same session later fixed to 19 teams derive the identical key here.
    expect(ocrCacheKey([a, b])).toBe(ocrCacheKey([a, b], OCR_PROMPT_VERSION));
    expect(OCR_PROMPT_VERSION).toBeGreaterThan(1);
  });

  it("a different image set produces a different key", () => {
    const a = image("YQ==");
    const b = image("Yg==");
    expect(ocrCacheKey([a, b])).not.toBe(ocrCacheKey([a]));
    expect(imageContentHash(Buffer.from("a"))).not.toBe(
      imageContentHash(Buffer.from("b")),
    );
  });

  it("warningsForTeamCount restates a stale mismatch against the served session and keeps lobby warnings", () => {
    const mintedFor16 = extraction().warnings;
    expect(
      warningsForTeamCount(
        [
          { code: "TEAM_COUNT_MISMATCH", extracted: 19, expected: 16 },
          { code: "LOBBY_KILLS_HIGH", total: 101 },
        ],
        19,
        19,
      ),
    ).toEqual([{ code: "LOBBY_KILLS_HIGH", total: 101 }]);
    expect(
      warningsForTeamCount(mintedFor16, 19, 16),
    ).toEqual([
      { code: "TEAM_COUNT_MISMATCH", extracted: 19, expected: 16 },
      { code: "LOBBY_KILLS_HIGH", total: 101 },
    ]);
    expect(warningsForTeamCount([], 14, 16)).toEqual([
      { code: "TEAM_COUNT_MISMATCH", extracted: 14, expected: 16 },
    ]);
  });

  it("a prompt-version bump produces a different key (stale reads never poison the new prompt)", () => {
    const a = image("YQ==");
    expect(ocrCacheKey([a], OCR_PROMPT_VERSION)).not.toBe(
      ocrCacheKey([a], OCR_PROMPT_VERSION + 999),
    );
    expect(ocrCacheKey([a], "v-next")).not.toBe(
      ocrCacheKey([a], "v-later"),
    );
  });
});
