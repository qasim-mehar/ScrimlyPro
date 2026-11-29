/**
 * Phase C — adjacent-frame near-duplicate detection (pure, browser-safe).
 *
 * The hashing input is a 9×8 grayscale luminance grid (8 rows × 9 columns)
 * sampled from an ALREADY-RESIZED frame. Each row yields 8 horizontal
 * neighbour comparisons (`left > right` → bit set), for 64 bits total.
 * No DOM, no canvas, no file IO lives here — callers supply the samples.
 */

/** Sampled grid: 8 rows of 9 horizontal luminance cells. */
export const DHASH_SAMPLE_WIDTH = 9;
export const DHASH_SAMPLE_HEIGHT = 8;
export const DHASH_SAMPLE_CELLS = DHASH_SAMPLE_WIDTH * DHASH_SAMPLE_HEIGHT;

/**
 * Max Hamming distance still treated as "the same screenshot".
 * Phase E's eval set will tune this threshold; it is deliberately a plain
 * code constant (no env var, no runtime config) in Phase C.
 */
export const DEDUP_HAMMING_MAX = 6;

// BigInt(...) calls instead of literals: this repo targets ES2017.
const HASH_MASK = (BigInt(1) << BigInt(64)) - BigInt(1);

/** 64-bit horizontal-gradient difference hash of a 9×8 luminance grid. */
export function dHash(luminance: ArrayLike<number>): bigint {
  if (luminance.length < DHASH_SAMPLE_CELLS) {
    throw new Error("dHash needs a 9×8 luminance grid (72 samples).");
  }
  let hash = BigInt(0);
  for (let row = 0; row < DHASH_SAMPLE_HEIGHT; row++) {
    for (let col = 0; col < DHASH_SAMPLE_WIDTH - 1; col++) {
      const i = row * DHASH_SAMPLE_WIDTH + col;
      const left = luminance[i] ?? 0;
      const right = luminance[i + 1] ?? 0;
      if (left > right) {
        hash |= BigInt(1) << BigInt(row * (DHASH_SAMPLE_WIDTH - 1) + col);
      }
    }
  }
  return hash & HASH_MASK;
}

/** Number of differing bits in two 64-bit hashes. */
export function hammingDistance(a: bigint, b: bigint): number {
  let differing = (a ^ b) & HASH_MASK;
  let count = 0;
  while (differing !== BigInt(0)) {
    differing &= differing - BigInt(1); // clear the lowest set bit
    count += 1;
  }
  return count;
}

export type FrameSelection = {
  /** Upload-order indices that are actually sent to OCR, ascending. */
  keptIndices: number[];
  /** Upload-order indices suppressed as adjacent duplicates, ascending. */
  droppedIndices: number[];
};

/** Map an active-list position back to its original upload-order index. */
export function rawIndexAt(
  selection: FrameSelection,
  activePosition: number,
): number | undefined {
  return selection.keptIndices[activePosition];
}

/**
 * Plan which frames to upload.
 *
 * EXACT RULE — a candidate frame (index i, 1 ≤ i ≤ n−2) is compared to the
 * immediately PRECEDING KEPT frame, not blindly to i−1. A dropped frame is
 * never a comparison anchor; an "Include anyway" override (or a frame that
 * was simply different enough) becomes the new anchor for every later frame.
 * This makes re-planning with overrides deterministic and independent of
 * decode order: the plan is a pure function of `(hashes, overriddenIndices)`.
 *
 * The first frame (index 0) and the last frame (index n−1) are ALWAYS kept —
 * even when every frame in the batch is byte-identical. Batches of 0, 1 or 2
 * frames can therefore never drop anything.
 */
export function selectFrames(
  hashes: readonly bigint[],
  overriddenIndices: ReadonlySet<number> | readonly number[] = [],
): FrameSelection {
  const n = hashes.length;
  const overridden =
    overriddenIndices instanceof Set
      ? overriddenIndices
      : new Set(overriddenIndices);
  const keptIndices: number[] = [];
  const droppedIndices: number[] = [];
  if (n === 0) return { keptIndices, droppedIndices };

  keptIndices.push(0);
  if (n === 1) return { keptIndices, droppedIndices };

  let anchor = hashes[0]!;
  for (let i = 1; i < n - 1; i++) {
    const hash = hashes[i]!;
    if (overridden.has(i)) {
      keptIndices.push(i);
      anchor = hash; // downstream comparisons start from the overridden frame
      continue;
    }
    if (hammingDistance(hash, anchor) <= DEDUP_HAMMING_MAX) {
      droppedIndices.push(i);
    } else {
      keptIndices.push(i);
      anchor = hash;
    }
  }

  // The final frame is a hard keep — no input may suppress it.
  keptIndices.push(n - 1);
  return { keptIndices, droppedIndices };
}
