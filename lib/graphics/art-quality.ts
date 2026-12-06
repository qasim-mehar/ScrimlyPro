/**
 * Template-art WebP diet decisions (GFX-A) — pure, dependency-free.
 *
 * The numbers here are PROPOSALS from the GFX campaign prompt, awaiting owner
 * approval in PR review: cap served art at 1620px wide, start at WebP q90,
 * compare against the master at the 1080px export width, step quality up
 * while PSNR < 40 dB, and fall back to lossless WebP for that file only.
 * `scripts/optimize-template-art.mjs` consumes this ladder (via Node's
 * native TS type-stripping, same pattern as scripts/backup-db.mjs) and
 * `tests/graphics-art-quality.test.ts` pins the decision logic.
 */

/** Widest served art (px). Masters wider than this are downscaled to it. */
export const ART_MAX_WIDTH = 1620;

/** Export canvas width the PSNR comparison is made at (px). */
export const ART_COMPARE_WIDTH = 1080;

/** First ladder rung: the default lossy quality every file tries first. */
export const ART_DEFAULT_WEBP_QUALITY = 90;

/** Minimum acceptable PSNR (dB) at the compare width before stepping up. */
export const ART_MIN_PSNR_DB = 40;

export type ArtQualityOption =
  | { kind: "lossy"; quality: number }
  | { kind: "lossless" };

/**
 * The quality ladder, cheapest first. The last rung is lossless WebP —
 * accepted as-is even when its PSNR still misses the floor (a downscaled
 * file's PSNR ceiling is set by the resize chain, not the encoder); the
 * optimizer flags such files instead of hiding them.
 */
export const ART_QUALITY_LADDER: readonly ArtQualityOption[] = [
  { kind: "lossy", quality: ART_DEFAULT_WEBP_QUALITY },
  { kind: "lossy", quality: 95 },
  { kind: "lossy", quality: 98 },
  { kind: "lossless" },
];

/** True when a PSNR measurement clears the floor. Infinity (identical) passes. */
export function isAcceptablePsnr(psnrDb: number): boolean {
  return psnrDb >= ART_MIN_PSNR_DB;
}

function sameRung(a: ArtQualityOption, b: ArtQualityOption): boolean {
  return a.kind === b.kind && (a.kind === "lossless" || (b.kind === "lossy" && a.quality === b.quality));
}

/**
 * The next rung to try after `current` measured `psnrDb`, or null when the
 * current rung is acceptable (flat art stays at the default) — and null at
 * the lossless rung, which is always the last resort. Throws when a step-up
 * is needed from a rung that is not on the ladder (programmer error, like
 * parseHexColor on a malformed color).
 */
export function nextArtQuality(
  current: ArtQualityOption,
  psnrDb: number,
): ArtQualityOption | null {
  if (isAcceptablePsnr(psnrDb)) return null;
  const index = ART_QUALITY_LADDER.findIndex((option) => sameRung(option, current));
  if (index < 0) {
    throw new RangeError(`nextArtQuality: rung not on the ladder: ${JSON.stringify(current)}`);
  }
  if (index >= ART_QUALITY_LADDER.length - 1) return null;
  return ART_QUALITY_LADDER[index + 1] ?? null;
}

/** Served-art pixel width for a master of `nativeWidth`: capped, never upscaled. */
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
