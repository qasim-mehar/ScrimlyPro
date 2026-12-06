/**
 * Template-art recompression decisions (GFX-A/A2) — pure, dependency-free.
 *
 * The numbers here are PROPOSALS from the GFX campaign, approved for the
 * WebP ladder in PR #29 review: cap served art at 1620px wide, start at
 * WebP q90, and require PSNR >= 40 dB. Since A2 the 40 dB gate measures
 * ENCODER DAMAGE only: each candidate is compared against the lossless
 * output at the served size derived from the same single full decode,
 * both brought to the 1080px compare width from that same decode. The
 * resize-path difference (direct native->1080 vs via the served size)
 * is reported by the optimizer as an informational column, never a gate.
 * `scripts/optimize-template-art.mjs` consumes this module (via Node's
 * native TS type-stripping, same pattern as scripts/backup-db.mjs) and
 * `tests/graphics-art-quality.test.ts` pins the decision logic.
 */

/** Widest served art (px). Masters wider than this are downscaled to it. */
export const ART_MAX_WIDTH = 1620;

/** Export canvas width the PSNR comparisons are made at (px). */
export const ART_COMPARE_WIDTH = 1080;

/** First WebP ladder rung: the default lossy quality every file tries. */
export const ART_DEFAULT_WEBP_QUALITY = 90;

/** Minimum acceptable ENCODER-DAMAGE PSNR (dB) at the compare width. */
export const ART_MIN_PSNR_DB = 40;

/**
 * Stricter local check (A2 follow-up, owner-requested): for art that is
 * at most compare-width natively OR carries baked-in labels, a passing
 * candidate must ALSO keep the 99.9th-percentile absolute per-channel
 * error (0-255, at the compare width vs the decoded lossless reference)
 * at or below this bound — so a pass cannot be decided by flat-colour
 * image averages while baked glyphs ring. PROPOSAL, from the measured
 * distribution over the catalog: chosen-rung p99.9 values run 8-31
 * (grain floor; quality rungs barely move them), with pmrc-lime the
 * outlier at 34-35 on every lossy rung (q90/q95/q98). 32 therefore
 * flips exactly that marginal file to lossless and leaves the rest of
 * the catalog's picks unchanged. The 40 dB PSNR floor itself is unchanged.
 */
export const ART_LOCAL_P999_MAX = 32;

/**
 * Named per-file exceptions to the gates above (owner decision, PR #30
 * review): these files serve the listed WebP quality despite missing
 * the 40 dB damage floor (and, for ewc-yellow, the p99.9 bound),
 * because the owner inspected 100% crops at that quality and accepted
 * them. The floors themselves are NOT lowered. Each entry pins the
 * measured damage/p99.9 at generation time; the optimizer asserts the
 * measured values still match (within 0.01 dB / exactly for p99.9)
 * before serving an exception, and fails loudly otherwise — an
 * exception can never silently widen to any other file, and a stale
 * entry that matches no referenced art also fails the run.
 */
export type ArtPerFileException = {
  /** "<skin>/<stem>" key, e.g. "ewc-yellow/overall". */
  file: string;
  /** Forced WebP quality for this file. */
  quality: number;
  /** Measured encoder damage (dB) of that candidate at exception time. */
  damageDb: number;
  /** Measured p99.9 absolute error of that candidate. */
  p999: number;
  /** Why this exception exists (owner decision reference). */
  reason: string;
};

export const ART_PER_FILE_EXCEPTIONS: readonly ArtPerFileException[] = [
  {
    file: "ewc-yellow/overall",
    quality: 95,
    damageDb: 38.125,
    p999: 35,
    reason:
      "Owner per-file exception (PR #30): accept webq95 below the 40 dB floor after 100% crop inspection (docs/reviews/gfx-a2-ewc-crimson-crops); best lossy damage overall was jpegq98 38.478 dB, still below floor, lossless exceeds master.",
  },
  {
    file: "pmgc-crimson/overall",
    quality: 95,
    damageDb: 39.562,
    p999: 34,
    reason:
      "Owner per-file exception (PR #30): accept webq95 below the 40 dB floor after 100% crop inspection (docs/reviews/gfx-a2-ewc-crimson-crops); best lossy damage overall was webq98 39.646 dB, still below floor, lossless exceeds master.",
  },
];

/** The exception for one "<skin>/<stem>" file key, if any. */
export function artPerFileException(fileKey: string): ArtPerFileException | undefined {
  return ART_PER_FILE_EXCEPTIONS.find((e) => e.file === fileKey);
}

/**
 * Whether the stricter local check applies to one art file: native
 * width at most the compare width (no downscale headroom — encode
 * error lands at export scale), or baked-in labels in the art.
 */
export function artNeedsLocalCheck(nativeWidth: number, bakedLabels: boolean): boolean {
  return nativeWidth <= ART_COMPARE_WIDTH || bakedLabels;
}

export type ArtQualityOption =
  | { kind: "lossy"; quality: number }
  | { kind: "lossless" };

/**
 * Lossy WebP rungs, cheapest first, followed by the lossless last resort
 * (damage 0 dB by construction — the reference IS the lossless output).
 */
export const ART_QUALITY_LADDER: readonly ArtQualityOption[] = [
  { kind: "lossy", quality: ART_DEFAULT_WEBP_QUALITY },
  { kind: "lossy", quality: 95 },
  { kind: "lossy", quality: 98 },
  { kind: "lossless" },
];

/**
 * Resized-JPEG candidate qualities (A2 proposal), evaluated only for
 * JPEG-format masters. Grainy JPEG masters encode poorly as WebP (the
 * noise that JPEG already spent bits on is expensive to preserve
 * losslessly, and WebP q98 still misses the damage floor on some), while
 * a same-size JPEG re-encode at high quality often passes with far fewer
 * bytes. The optimizer evaluates every quality and the smallest passing
 * candidate overall wins, so these rungs only ever help.
 */
export const ART_JPEG_CANDIDATE_QUALITIES: readonly number[] = [90, 95, 98];

export type ArtCandidateAttempt = {
  /** Human label for logs (e.g. "webq95", "jpegq90", "lossless"). */
  label: string;
  bytes: number;
  /** Encoder-damage PSNR vs the lossless served-size output (dB). */
  damageDb: number;
  /** 99.9th-percentile absolute per-channel error vs the same reference (0-255). */
  p999: number;
};

/** True when a damage measurement clears the floor. Infinity (identical) passes. */
export function isAcceptableDamage(damageDb: number): boolean {
  return damageDb >= ART_MIN_PSNR_DB;
}

/**
 * The smallest passing candidate: fewest bytes among attempts whose
 * encoder damage clears the floor — and, when `localCheck` applies,
 * whose p99.9 error also clears ART_LOCAL_P999_MAX. Ties keep the
 * earlier attempt (the optimizer evaluates cheaper rungs first). Null
 * when nothing passes — only possible when the caller excludes
 * lossless (damage zero, p99.9 zero, by construction) from the pool.
 * The caller serves master bytes as-is when the smallest passing
 * candidate is not smaller (owner D1 rule).
 */
export function pickSmallestPassing<T extends ArtCandidateAttempt>(
  attempts: readonly T[],
  opts?: { localCheck?: boolean },
): T | null {
  let best: T | null = null;
  for (const attempt of attempts) {
    if (!isAcceptableDamage(attempt.damageDb)) continue;
    // Fail closed: a missing/non-finite p999 never clears the local check.
    if (opts?.localCheck && !(attempt.p999 <= ART_LOCAL_P999_MAX)) continue;
    if (best === null || attempt.bytes < best.bytes) best = attempt;
  }
  return best;
}

/**
 * Damage metrics between two RGBA raw buffers of identical shape:
 * PSNR over RGB channels, the p99.9 absolute per-channel error, and the
 * max absolute error. Identical buffers give { damageDb: Infinity,
 * p999: 0, max: 0 }. Throws on length mismatch (programmer error).
 * Percentile definition: smallest value whose cumulative count exceeds
 * floor(0.999 * count) — one sample stricter than nearest-rank.
 */
export function damageMetrics(
  reference: readonly number[],
  candidate: readonly number[],
): { damageDb: number; p999: number; max: number } {
  if (reference.length !== candidate.length) {
    throw new Error(
      `damageMetrics: buffer length mismatch (${reference.length} vs ${candidate.length})`,
    );
  }
  let mse = 0;
  let count = 0;
  let max = 0;
  const hist = new Uint32Array(256);
  for (let i = 0; i < reference.length; i += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      const delta = Math.abs(reference[i + channel] - candidate[i + channel]);
      hist[delta] += 1;
      if (delta > max) max = delta;
      mse += delta * delta;
      count += 1;
    }
  }
  mse /= count;
  const depth = Math.floor(0.999 * count);
  let acc = 0;
  let p999 = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc > depth) {
      p999 = v;
      break;
    }
  }
  return {
    damageDb: mse === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / mse),
    p999,
    max,
  };
}

/**
 * Manifest cleanup plan (pure): files the previous optimizer run
 * recorded as served (`previousFiles`, repo-relative public paths) that
 * are no longer served now. Only ever paths under public/templates/
 * with no traversal segments — anything else in a hand-edited or
 * corrupt manifest is refused, never guessed at or deleted.
 */
export function planManifestDeletions(
  previousFiles: readonly string[],
  currentFiles: readonly string[],
): string[] {
  const current = new Set(currentFiles);
  // File-shaped served paths only: public/templates/<skin>/<file>.<ext>.
  // Directory-shaped or extensionless entries (hand-corrupted manifest)
  // are refused here so cleanup can never rm a directory tree.
  const servedFile = /^public\/templates\/[^/]+\/[^/]+\.[^/]+$/;
  return previousFiles
    .filter(
      (file) =>
        typeof file === "string" &&
        servedFile.test(file) &&
        !file.split("/").includes("..") &&
        !current.has(file),
    )
    .sort();
}

/** Served-art pixel width for a master of `nativeWidth`: capped, never upscales. */
export function artOutputWidth(nativeWidth: number): number {
  return Math.min(ART_MAX_WIDTH, nativeWidth);
}

/**
 * Served-art height preserving the master's exact aspect: the native height
 * scaled by the width ratio, rounded to the nearest pixel (widths at or
 * below the cap keep the native height untouched).
 */
export function artOutputHeight(nativeWidth: number, nativeHeight: number): number {
  const width = artOutputWidth(nativeWidth);
  if (width === nativeWidth) return nativeHeight;
  return Math.round((nativeHeight * width) / nativeWidth);
}
