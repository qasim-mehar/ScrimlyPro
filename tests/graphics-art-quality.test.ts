import { describe, expect, it } from "vitest";

import {
  ART_DEFAULT_WEBP_QUALITY,
  ART_JPEG_CANDIDATE_QUALITIES,
  ART_LOCAL_P999_MAX,
  ART_MAX_WIDTH,
  ART_MIN_PSNR_DB,
  ART_PER_FILE_EXCEPTIONS,
  ART_QUALITY_LADDER,
  artNeedsLocalCheck,
  artOutputHeight,
  artOutputWidth,
  artPerFileException,
  damageMetrics,
  isAcceptableDamage,
  pickSmallestPassing,
  planManifestDeletions,
  type ArtCandidateAttempt,
} from "@/lib/graphics/art-quality";

const attempt = (
  label: string,
  bytes: number,
  damageDb: number,
  p999 = 0,
): ArtCandidateAttempt => ({ label, bytes, damageDb, p999 });

describe("art quality ladder (GFX-A proposals, A2 encoder-damage gate)", () => {
  it("pins the proposed constants: 1620w cap, q90 start, 40 dB damage floor", () => {
    expect(ART_MAX_WIDTH).toBe(1620);
    expect(ART_DEFAULT_WEBP_QUALITY).toBe(90);
    expect(ART_MIN_PSNR_DB).toBe(40);
    expect(ART_LOCAL_P999_MAX).toBe(32);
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

  it("enforces the p99.9 local check only when it applies", () => {
    const attempts = [
      // Marginal-average pass with heavy local error (pmrc-lime shape):
      // damage 40.05 dB clears the floor, p99.9 = 35 does not.
      attempt("webq98", 354_866, 40.05, 35),
      attempt("lossless", 1_201_142, Number.POSITIVE_INFINITY, 0),
    ];
    expect(pickSmallestPassing(attempts)?.label).toBe("webq98");
    expect(pickSmallestPassing(attempts, { localCheck: true })?.label).toBe("lossless");
    expect(pickSmallestPassing(attempts, { localCheck: false })?.label).toBe("webq98");
    // Exactly at the bound passes.
    expect(
      pickSmallestPassing([attempt("webq90", 100, 41, ART_LOCAL_P999_MAX)], {
        localCheck: true,
      })?.label,
    ).toBe("webq90");
  });

  it("fails closed on a missing/non-finite p999 when the local check applies", () => {
    const missing = {
      label: "webq90",
      bytes: 100,
      damageDb: 45,
    } as unknown as ArtCandidateAttempt;
    const attempts = [missing, attempt("lossless", 200, Number.POSITIVE_INFINITY, 0)];
    expect(pickSmallestPassing(attempts, { localCheck: true })?.label).toBe("lossless");
    expect(pickSmallestPassing(attempts)?.label).toBe("webq90");
    const nanAttempt = attempt("webq90", 100, 45, Number.NaN);
    expect(
      pickSmallestPassing([nanAttempt, attempt("lossless", 200, Number.POSITIVE_INFINITY, 0)], {
        localCheck: true,
      })?.label,
    ).toBe("lossless");
  });

  it("applies the local check at/below compare width or with baked labels", () => {
    expect(artNeedsLocalCheck(1080, false)).toBe(true);
    expect(artNeedsLocalCheck(1024, false)).toBe(true);
    expect(artNeedsLocalCheck(4096, true)).toBe(true);
    expect(artNeedsLocalCheck(4096, false)).toBe(false);
    expect(artNeedsLocalCheck(1081, false)).toBe(false);
  });
});

describe("damageMetrics", () => {
  it("returns infinity/0/0 for identical buffers", () => {
    const buf = [10, 20, 30, 255, 40, 50, 60, 255];
    expect(damageMetrics(buf, buf)).toEqual({
      damageDb: Number.POSITIVE_INFINITY,
      p999: 0,
      max: 0,
    });
  });

  it("computes PSNR/p99.9/max over RGB channels of RGBA buffers", () => {
    const ref = [100, 100, 100, 255];
    const cand = [110, 100, 100, 255];
    const m = damageMetrics(ref, cand);
    expect(m.damageDb).toBeCloseTo(10 * Math.log10(65025 / (100 / 3)), 6);
    expect(m.p999).toBe(10);
    expect(m.max).toBe(10);
  });

  it("pins the strict percentile rule (acc > floor(0.999*count))", () => {
    // 1000 pixels = 3000 RGB samples. Three samples at diff 100 -> p99.9 = 100;
    // two samples -> p99.9 = 0 (the strict > boundary).
    const build = (hot: number) => {
      const ref = new Array(4000).fill(0);
      const cand = new Array(4000).fill(0);
      for (let i = 0; i < hot; i++) cand[i * 4] = 100;
      return damageMetrics(ref, cand);
    };
    expect(build(3).p999).toBe(100);
    expect(build(2).p999).toBe(0);
    expect(build(3).max).toBe(100);
  });

  it("throws on length mismatch", () => {
    expect(() => damageMetrics([0, 0, 0, 255], [0, 0, 0])).toThrow(/length mismatch/);
  });
});

describe("manifest cleanup plan", () => {
  it("deletes only previously-served files that are no longer served", () => {
    expect(
      planManifestDeletions(
        [
          "public/templates/a/overall.webp",
          "public/templates/a/overall.jpeg",
          "public/templates/b/mvp.webp",
        ],
        ["public/templates/b/mvp.webp"],
      ),
    ).toEqual([
      "public/templates/a/overall.jpeg",
      "public/templates/a/overall.webp",
    ]);
  });

  it("refuses anything outside public/templates/ or with traversal", () => {
    expect(
      planManifestDeletions(
        [
          "public/templates/ok/mvp.webp",
          "public/other/keep.txt",
          "public/templates/../secret.txt",
          "/etc/passwd",
          "design-sources/templates/x/overall.png",
        ],
        [],
      ),
    ).toEqual(["public/templates/ok/mvp.webp"]);
  });

  it("refuses directory-shaped and extensionless entries", () => {
    expect(
      planManifestDeletions(
        [
          "public/templates/apex-blaze",
          "public/templates/",
          "public/templates/a/noext",
          "public/templates/a/mvp.jpeg",
        ],
        [],
      ),
    ).toEqual(["public/templates/a/mvp.jpeg"]);
  });

  it("deletes nothing when the previous run recorded the same set (or none)", () => {
    expect(planManifestDeletions([], ["public/templates/a/x.webp"])).toEqual([]);
    expect(
      planManifestDeletions(
        ["public/templates/a/x.webp"],
        ["public/templates/a/x.webp"],
      ),
    ).toEqual([]);
  });
});

describe("per-file exceptions (owner decisions, floors unchanged)", () => {
  it("pins the exact exception list with measured values", () => {
    expect(ART_PER_FILE_EXCEPTIONS).toHaveLength(2);
    expect(ART_PER_FILE_EXCEPTIONS).toEqual([
      expect.objectContaining({
        file: "ewc-yellow/overall",
        quality: 95,
        damageDb: 38.125,
        p999: 35,
      }),
      expect.objectContaining({
        file: "pmgc-crimson/overall",
        quality: 95,
        damageDb: 39.562,
        p999: 34,
      }),
    ]);
    for (const e of ART_PER_FILE_EXCEPTIONS) {
      expect(e.reason.length).toBeGreaterThan(20);
      expect(e.damageDb).toBeLessThan(ART_MIN_PSNR_DB);
    }
  });

  it("looks up exceptions by file key and misses everything else", () => {
    expect(artPerFileException("ewc-yellow/overall")?.quality).toBe(95);
    expect(artPerFileException("pmgc-crimson/overall")?.quality).toBe(95);
    expect(artPerFileException("pmpl-light/overall")).toBeUndefined();
    expect(artPerFileException("ewc-yellow/mvp")).toBeUndefined();
    expect(artPerFileException("")).toBeUndefined();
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
