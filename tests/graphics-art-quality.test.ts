import { describe, expect, it } from "vitest";

import {
  ART_DEFAULT_WEBP_QUALITY,
  ART_JPEG_CANDIDATE_QUALITIES,
  ART_MAX_WIDTH,
  ART_MIN_PSNR_DB,
  ART_QUALITY_LADDER,
  artOutputHeight,
  artOutputWidth,
  isAcceptableDamage,
  pickSmallestPassing,
  type ArtCandidateAttempt,
} from "@/lib/graphics/art-quality";

const attempt = (label: string, bytes: number, damageDb: number): ArtCandidateAttempt => ({
  label,
  bytes,
  damageDb,
});

describe("art quality ladder (GFX-A proposals, A2 encoder-damage gate)", () => {
  it("pins the proposed constants: 1620w cap, q90 start, 40 dB damage floor", () => {
    expect(ART_MAX_WIDTH).toBe(1620);
    expect(ART_DEFAULT_WEBP_QUALITY).toBe(90);
    expect(ART_MIN_PSNR_DB).toBe(40);
    expect(ART_QUALITY_LADDER).toEqual([
      { kind: "lossy", quality: 90 },
      { kind: "lossy", quality: 95 },
      { kind: "lossy", quality: 98 },
      { kind: "lossless" },
    ]);
    expect(ART_JPEG_CANDIDATE_QUALITIES).toEqual([90, 95, 98]);
  });

  it("treats identical pixels (infinite damage PSNR) and the exact floor as acceptable", () => {
    expect(isAcceptableDamage(Number.POSITIVE_INFINITY)).toBe(true);
    expect(isAcceptableDamage(40)).toBe(true);
    expect(isAcceptableDamage(39.99)).toBe(false);
  });

  it("picks the smallest passing candidate, not merely the first passing one", () => {
    const attempts = [
      attempt("webq90", 300_000, 39.5), // fails the damage floor
      attempt("webq95", 500_000, 40.2), // passes
      attempt("jpegq90", 400_000, 41.3), // passes and is smaller
      attempt("lossless", 2_000_000, Number.POSITIVE_INFINITY),
    ];
    expect(pickSmallestPassing(attempts)?.label).toBe("jpegq90");
  });

  it("keeps the default when it is smallest and passing (flat art)", () => {
    const attempts = [
      attempt("webq90", 73_080, 42.41),
      attempt("webq95", 117_794, 42.54),
      attempt("lossless", 1_339_638, Number.POSITIVE_INFINITY),
    ];
    expect(pickSmallestPassing(attempts)?.label).toBe("webq90");
  });

  it("returns null when no candidate clears the floor (caller falls back)", () => {
    const attempts = [
      attempt("webq98", 480_410, 36.45),
      attempt("jpegq98", 971_675, 37.37),
    ];
    expect(pickSmallestPassing(attempts)).toBeNull();
    expect(pickSmallestPassing([])).toBeNull();
  });

  it("breaks byte ties toward the earlier attempt", () => {
    const attempts = [
      attempt("webq95", 277_266, 40.27),
      attempt("jpegq90", 277_266, 41.0),
    ];
    expect(pickSmallestPassing(attempts)?.label).toBe("webq95");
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
