/**
 * Phase C — in-memory OCR result cache (single process, like Phase B's queue).
 *
 * Stores ONLY the small JSON extraction payload (`squads` + `warnings`).
 * Raw image bytes exist just long enough to be SHA-256'd into the key and are
 * NEVER retained here (C6). Entries expire at the next Pacific midnight via
 * Phase B's DST-safe `pacificDayKey` helper (no duplicated Intl logic).
 */

import { createHash } from "node:crypto";

import { OCR_PROMPT_VERSION } from "@/lib/gemini/client";
import { pacificDayKey } from "@/lib/gemini/queue";
import type { RawSquad } from "@/lib/db/schema";
import type { ValidationWarning } from "@/lib/gemini/validate";

export const DEFAULT_MAX_ENTRIES = 200;
/** Envelope value on a hit — no model call happened, so nothing was retried. */
export const CACHE_MODEL = "cache" as const;

export type CachedExtraction = {
  squads: RawSquad[];
  warnings: ValidationWarning[];
};

export type OcrCache = {
  get(key: string): CachedExtraction | null;
  set(key: string, value: CachedExtraction): void;
  readonly size: number;
  clear(): void;
};

type CacheOptions = {
  /** Injectable clock for the TTL suites; defaults to wall time. */
  now?: () => number;
  maxEntries?: number;
  tz?: string;
};

type Entry = { value: CachedExtraction; day: string };

function clone<T>(value: T): T {
  // The payload is plain JSON (squads + warnings); a JSON round-trip is the
  // simplest deep-clone that cannot smuggle a Buffer/base64 string through.
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Re-derive the TEAM_COUNT_MISMATCH warning for the session actually being
 * served. The cache key deliberately excludes team count (same screenshots
 * read identically for a 16- and a 19-team setup), so a warning minted for
 * one session's count must never be served verbatim to another: the
 * mismatch is re-stated against `expected` here, while every other warning
 * (LOBBY_KILLS_HIGH) is a property of the read itself and passes through.
 */
export function warningsForTeamCount(
  warnings: readonly ValidationWarning[],
  extracted: number,
  expected: number,
): ValidationWarning[] {
  const kept = warnings.filter((warning) => warning.code !== "TEAM_COUNT_MISMATCH");
  if (extracted === expected) return kept;
  return [
    { code: "TEAM_COUNT_MISMATCH" as const, extracted, expected },
    ...kept,
  ];
}

/**
 * Strip per-screenshot attribution for the cache boundary (hostile-review
 * finding 2). The cache key is deliberately ORDER-INSENSITIVE (sorted
 * hashes), but `sourceScreenshots` indices are positions in ONE upload's
 * order: serving a cached read for a reordered re-upload would attribute
 * squads to the wrong screenshots. Cached payloads therefore carry no
 * attribution at all — a cache hit simply shows no "From screenshot N"
 * lines, which is honest where the alternative is wrong evidence. Live
 * (non-cache) reads keep their attribution untouched.
 */
export function withoutSourceScreenshots(
  squads: readonly RawSquad[],
): RawSquad[] {
  return squads.map((squad) => {
    if (squad.sourceScreenshots === undefined) return squad;
    const copy = { ...squad };
    delete copy.sourceScreenshots;
    return copy;
  });
}

/** SHA-256 of the raw uploaded image bytes (hex). */
export function imageContentHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Order-insensitive key: SHA-256 of the SORTED per-image content hashes,
 * suffixed with the OCR prompt version. The session's team count is
 * deliberately NOT part of the key: the prompt now treats that count as a
 * hint, so the same screenshots read identically for a 16-team setup and
 * for the same session after an organizer fixes it to 19 — correcting the
 * setup after a read must never re-pay for the same screenshots. The prompt
 * version keeps stale reads from poisoning a future prompt wording.
 */
export function ocrCacheKey(
  images: readonly { dataBase64: string }[],
  promptVersion: number | string = OCR_PROMPT_VERSION,
): string {
  const hashes = images.map((image) =>
    imageContentHash(Buffer.from(image.dataBase64, "base64")),
  );
  hashes.sort(); // lexical sort of hex digests — stable and locale-free
  return createHash("sha256")
    .update(`${hashes.join(",")}:${promptVersion}`)
    .digest("hex");
}

class InMemoryOcrCache implements OcrCache {
  /** Map insertion order is the LRU order: first key = least recently used. */
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly tz: string;

  constructor(opts: CacheOptions) {
    this.now = opts.now ?? Date.now;
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.tz = opts.tz ?? "America/Los_Angeles";
  }

  get(key: string): CachedExtraction | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.day !== pacificDayKey(this.now(), this.tz)) {
      this.entries.delete(key); // expired — a Pacific day has rolled over
      return null;
    }
    // Refresh recency without changing the stored value.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return clone(entry.value);
  }

  set(key: string, value: CachedExtraction): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, {
      value: clone(value),
      day: pacificDayKey(this.now(), this.tz),
    });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Test factory — inject the clock and capacity; no process-wide state. */
export function createOcrCache(opts: CacheOptions = {}): OcrCache {
  return new InMemoryOcrCache(opts);
}

/** Process singleton used by POST /api/ocr. */
export const ocrCache: OcrCache = createOcrCache();

/** Test teardown: never leaks entries between suites in the same worker. */
export function resetOcrCacheForTests(): void {
  ocrCache.clear();
}
