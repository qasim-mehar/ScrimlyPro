/**
 * Phase C — in-memory OCR result cache (single process, like Phase B's queue).
 *
 * Stores ONLY the small JSON extraction payload (`squads` + `warnings`).
 * Raw image bytes exist just long enough to be SHA-256'd into the key and are
 * NEVER retained here (C6). Entries expire at the next Pacific midnight via
 * Phase B's DST-safe `pacificDayKey` helper (no duplicated Intl logic).
 */

import { createHash } from "node:crypto";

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

/** SHA-256 of the raw uploaded image bytes (hex). */
export function imageContentHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Order-insensitive key: SHA-256 of the SORTED per-image content hashes,
 * suffixed with the team count so different lobby sizes never collide.
 */
export function ocrCacheKey(
  images: readonly { dataBase64: string }[],
  teamCount: number,
): string {
  const hashes = images.map((image) =>
    imageContentHash(Buffer.from(image.dataBase64, "base64")),
  );
  hashes.sort(); // lexical sort of hex digests — stable and locale-free
  return createHash("sha256")
    .update(`${hashes.join(",")}:${teamCount}`)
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
