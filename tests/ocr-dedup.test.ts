import { describe, expect, it } from "vitest";

import {
  DEDUP_HAMMING_MAX,
  dHash,
  DHASH_SAMPLE_CELLS,
  hammingDistance,
  rawIndexAt,
  selectFrames,
} from "@/components/matches/dedup";

/** A synthetic 9×8 luminance grid; flat grids hash to BigInt(0). */
function grid(valueAt: (row: number, col: number) => number): Uint8Array {
  const samples = new Uint8Array(DHASH_SAMPLE_CELLS);
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 9; col++) {
      samples[row * 9 + col] = valueAt(row, col);
    }
  }
  return samples;
}

const flat = () => grid(() => 128);

/**
 * A hash with exactly `bits` comparisons set. Adjacent set pixels would merge
 * into one `left > right` comparison, so bits are placed on even columns with
 * their right neighbour left low (4 independent bits per 8-row grid row).
 */
function withBitsHash(bits: number): bigint {
  const samples = grid(() => 128);
  for (let k = 0; k < bits; k++) {
    const row = Math.floor(k / 4);
    const col = (k % 4) * 2;
    samples[row * 9 + col] = 200;
  }
  return dHash(samples);
}

describe("dHash / hammingDistance (pure, jsdom-free)", () => {
  it("hashes a flat 9×8 grid to zero and rejects short grids", () => {
    expect(dHash(flat())).toBe(BigInt(0));
    expect(() => dHash(new Uint8Array(71))).toThrow(/9×8/);
  });

  it("counts differing bits among the 64 horizontal comparisons", () => {
    expect(hammingDistance(BigInt(0), BigInt(0))).toBe(0);
    expect(hammingDistance(BigInt(0), BigInt(1))).toBe(1);
    expect(hammingDistance(BigInt(1), BigInt(127))).toBe(6);
    expect(hammingDistance(BigInt(0), withBitsHash(7))).toBe(7);
    expect(DEDUP_HAMMING_MAX).toBe(6);
  });
});

describe("selectFrames — adjacent-frame rule", () => {
  it("drops the middle of three identical frames", () => {
    const plan = selectFrames([BigInt(0), BigInt(0), BigInt(0)]);
    expect(plan.keptIndices).toEqual([0, 2]);
    expect(plan.droppedIndices).toEqual([1]);
  });

  it("drops a 1-bit-different adjacent frame (1 <= 6)", () => {
    // frame 1 is one comparison away from frame 0; frame 2 is far enough
    // that it would be kept even if it were not the hard-kept last frame.
    const plan = selectFrames([BigInt(0), withBitsHash(1), withBitsHash(7), withBitsHash(7)]);
    expect(plan.keptIndices).toEqual([0, 2, 3]);
    expect(plan.droppedIndices).toEqual([1]);
  });

  it("keeps a 7-bit-different adjacent frame (7 > 6)", () => {
    const plan = selectFrames([BigInt(0), withBitsHash(7), BigInt(0)]);
    expect(plan.keptIndices).toEqual([0, 1, 2]);
    expect(plan.droppedIndices).toEqual([]);
  });

  it("never drops the first or last frame, even when all frames are identical", () => {
    for (const n of [1, 2, 3, 5]) {
      const plan = selectFrames(Array.from({ length: n }, () => BigInt(0)));
      expect(plan.keptIndices[0], `n=${n}: first frame`).toBe(0);
      expect(plan.keptIndices.at(-1), `n=${n}: last frame`).toBe(n - 1);
      expect(plan.droppedIndices).toEqual(
        n <= 2 ? [] : Array.from({ length: n - 2 }, (_, i) => i + 1),
      );
    }
  });

  it("handles 0 and 1 frames without dropping anything", () => {
    for (const hashes of [[], [BigInt(0)]]) {
      expect(selectFrames(hashes)).toEqual({
        keptIndices: hashes.map((_, i) => i),
        droppedIndices: [],
      });
    }
  });

  it("an override keeps the frame and re-anchors every downstream comparison", () => {
    // Bits 0..2 / 0..8 differ by exactly 6 (still within the threshold), while
    // bits 0..8 differ from the all-zero anchor by 9 (so frame 3 is kept).
    const hashes = [BigInt(0), BigInt(0), withBitsHash(3), withBitsHash(9), withBitsHash(9)];
    const base = selectFrames(hashes);
    expect(base.keptIndices).toEqual([0, 3, 4]);
    expect(base.droppedIndices).toEqual([1, 2]);

    // Including frame 2 makes it the anchor: frame 3 is now 6 bits away and
    // drops, proving downstream comparisons restart from the overridden frame.
    const overridden = selectFrames(hashes, [2]);
    expect(overridden.keptIndices).toEqual([0, 2, 4]);
    expect(overridden.droppedIndices).toEqual([1, 3]);

    // A pure "middle of identical batch" override: index 1 comes back and the
    // later frames are now compared against it instead of against index 0.
    const overrideMiddle = selectFrames([BigInt(0), BigInt(0), BigInt(0), BigInt(0), BigInt(0)], new Set([1]));
    expect(overrideMiddle.keptIndices).toEqual([0, 1, 4]);
    expect(overrideMiddle.droppedIndices).toEqual([2, 3]);
  });

  it("rawIndexAt maps active positions back to original upload order", () => {
    const plan = selectFrames([
      BigInt(0),
      BigInt(0),
      withBitsHash(7),
      withBitsHash(7),
    ]);
    expect(plan.keptIndices).toEqual([0, 2, 3]);
    expect([0, 1, 2].map((i) => rawIndexAt(plan, i))).toEqual([0, 2, 3]);
    expect(rawIndexAt(plan, 3)).toBeUndefined();
  });

  it("a dropped frame never becomes the anchor for the next frame", () => {
    // frame 1 is near frame 0 (dropped); frame 2 is near frame 1 but FAR from
    // frame 0 — it must be kept because the anchor stays on the last kept one.
    const plan = selectFrames([BigInt(0), withBitsHash(1), withBitsHash(7), withBitsHash(7)]);
    expect(plan.keptIndices).toEqual([0, 2, 3]);
    expect(plan.droppedIndices).toEqual([1]);
  });
});
