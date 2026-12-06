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
};

/** True when a damage measurement clears the floor. Infinity (identical) passes. */
export function isAcceptableDamage(damageDb: number): boolean {
  return damageDb >= ART_MIN_PSNR_DB;
}

/**
 * The smallest passing candidate: fewest bytes among attempts whose
 * encoder damage clears the floor; ties keep the earlier attempt (the
 * optimizer evaluates cheaper rungs first). Null when nothing passes —
 * only possible when the caller excludes lossless (damage zero by
 * construction) from the pool. The caller serves master bytes as-is
 * when the smallest passing candidate is not smaller (owner D1 rule).
 */
export function pickSmallestPassing<T extends ArtCandidateAttempt>(
  attempts: readonly T[],
): T | null {
  let best: T | null = null;
  for (const attempt of attempts) {
    if (!isAcceptableDamage(attempt.damageDb)) continue;
    if (best === null || attempt.bytes < best.bytes) best = attempt;
  }
  return best;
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
