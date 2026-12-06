import { describe, expect, it } from "vitest";

import {
  ART_DEFAULT_WEBP_QUALITY,
  ART_MAX_WIDTH,
  ART_MIN_PSNR_DB,
  ART_QUALITY_LADDER,
  artOutputHeight,
  artOutputWidth,
  isAcceptablePsnr,
  nextArtQuality,
  type ArtQualityOption,
} from "@/lib/graphics/art-quality";

const Q90: ArtQualityOption = { kind: "lossy", quality: 90 };
const Q95: ArtQualityOption = { kind: "lossy", quality: 95 };
const Q98: ArtQualityOption = { kind: "lossy", quality: 98 };
const LOSSLESS: ArtQualityOption = { kind: "lossless" };

/** The optimizer's walk: start at the default rung, step up per measurement. */
function walkLadder(psnrs: readonly number[]): ArtQualityOption {
  let option: ArtQualityOption = ART_QUALITY_LADDER[0]!;
  for (const psnr of psnrs) {
    const next = nextArtQuality(option, psnr);
    if (!next) return option;
    option = next;
  }
  return option;
}

describe("art quality ladder (GFX-A proposals)", () => {
  it("pins the proposed constants: 1620w cap, q90 start, 40 dB floor", () => {
    expect(ART_MAX_WIDTH).toBe(1620);
    expect(ART_DEFAULT_WEBP_QUALITY).toBe(90);
    expect(ART_MIN_PSNR_DB).toBe(40);
    expect(ART_QUALITY_LADDER).toEqual([Q90, Q95, Q98, LOSSLESS]);
  });

  it("keeps flat art at the default quality when q90 already clears the floor", () => {
    expect(isAcceptablePsnr(43.03)).toBe(true);
    expect(nextArtQuality(Q90, 43.03)).toBeNull();
    expect(walkLadder([43.03])).toEqual(Q90);
  });

  it("steps up rung by rung while PSNR stays below the floor", () => {
    expect(isAcceptablePsnr(39.99)).toBe(false);
    expect(nextArtQuality(Q90, 39.53)).toEqual(Q95);
    expect(nextArtQuality(Q95, 39.94)).toEqual(Q98);
    expect(nextArtQuality(Q98, 38.02)).toEqual(LOSSLESS);
    expect(walkLadder([39.53, 40.24])).toEqual(Q95);
    expect(walkLadder([39.28, 39.87, 40.05])).toEqual(Q98);
  });

  it("falls back to lossless only as the last resort", () => {
    expect(nextArtQuality(LOSSLESS, 33.07)).toBeNull(); // nothing beyond lossless
    expect(walkLadder([37.61, 37.92, 38.02, 38.74])).toEqual(LOSSLESS);
  });

  it("treats identical pixels (infinite PSNR) and the exact floor as acceptable", () => {
    expect(isAcceptablePsnr(Number.POSITIVE_INFINITY)).toBe(true);
    expect(isAcceptablePsnr(40)).toBe(true);
    expect(nextArtQuality(Q90, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("throws when a step-up is requested from a rung that is not on the ladder", () => {
    expect(() => nextArtQuality({ kind: "lossy", quality: 82 }, 30)).toThrow(RangeError);
    // An acceptable measurement short-circuits before rung validation.
    expect(nextArtQuality({ kind: "lossy", quality: 82 }, 45)).toBeNull();
  });
});

describe("art output dimensions", () => {
  it("caps width at 1620 and never upscales a smaller master", () => {
    expect(artOutputWidth(4096)).toBe(1620);
    expect(artOutputWidth(1620)).toBe(1620);
    expect(artOutputWidth(1027)).toBe(1027);
    expect(artOutputWidth(1080)).toBe(1080);
  });

  it("keeps the exact aspect (nearest-pixel height) and native size at/below the cap", () => {
    expect(artOutputHeight(4096, 6144)).toBe(2430); // exact 2:3
    expect(artOutputHeight(2132, 3200)).toBe(2432); // 3200*1620/2132 = 2431.5…
    expect(artOutputHeight(1027, 1532)).toBe(1532); // untouched below the cap
    expect(artOutputHeight(1080, 1620)).toBe(1620);
  });
});
