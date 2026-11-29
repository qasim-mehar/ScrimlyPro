import { describe, expect, it } from "vitest";

import {
  CACHE_MODEL,
  createOcrCache,
  DEFAULT_MAX_ENTRIES,
  imageContentHash,
  ocrCacheKey,
  type CachedExtraction,
} from "@/lib/ocr/cache";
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
    got.warnings[0]!.total = 999;
    const again = cache.get("k")!;
    expect(again.squads[0]!.players[0]!.name).toBe("Original");
    expect(again.warnings[0]!.total).toBe(101);
    // Only the extraction payload lives in the cache — never image bytes.
    expect(Object.keys(again).sort()).toEqual(["squads", "warnings"]);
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

describe("ocrCacheKey — content hashes, sorted, team-count scoped", () => {
  it("identical buffers in a different order produce the same key", () => {
    const a = image("YQ==");
    const b = image("Yg==");
    expect(ocrCacheKey([a, b], 16)).toBe(ocrCacheKey([b, a], 16));
  });

  it("different teamCount or a different image set produces a different key", () => {
    const a = image("YQ==");
    const b = image("Yg==");
    expect(ocrCacheKey([a, b], 16)).not.toBe(ocrCacheKey([a, b], 20));
    expect(ocrCacheKey([a, b], 16)).not.toBe(ocrCacheKey([a], 16));
    expect(imageContentHash(Buffer.from("a"))).not.toBe(
      imageContentHash(Buffer.from("b")),
    );
  });
});
