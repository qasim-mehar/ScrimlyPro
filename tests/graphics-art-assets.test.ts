import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { AESTHETICS, defaultAestheticId } from "@/lib/graphics";
import {
  ART_MAX_WIDTH,
  artOutputHeight,
  artOutputWidth,
} from "@/lib/graphics/art-quality";
import type { GraphicVariant } from "@/lib/graphics/types";

/**
 * GFX-A served-asset pins: every art src in aesthetics.ts resolves in
 * public/; WebP-served art is real WebP at the capped width with the
 * master's exact aspect; copy-served art (owner D1 rule: chosen WebP not
 * smaller than the master) is byte-identical to the master. Masters live
 * in design-sources/templates/<id>/; measurement/geometry pins stay in
 * the per-skin suites (they read the masters).
 *
 * PSNR note (owner D2 sanity check): lossless outputs are pixel-identical
 * to the master resized to the same size (verified at generation time);
 * the optimizer's 1080px reference is built from a single full decode so
 * JPEG shrink-on-load cannot skew it. Remaining sub-40 dB files
 * (grunge-red/mvp, urban-slate/mvp) are pinned lossless below.
 *
 * The "no unreferenced files in public/templates" pin from the campaign
 * test plan lands in GFX-C, which owns moving those files.
 */

/** WebP dimensions from magic bytes: VP8X canvas, VP8 frame, or VP8L header. */
function webpSize(bytes: Buffer): { w: number; h: number } {
  expect(bytes.length).toBeGreaterThanOrEqual(30);
  expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(bytes.subarray(8, 12).toString("ascii")).toBe("WEBP");
  const chunk = bytes.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    return { w: bytes.readUIntLE(24, 3) + 1, h: bytes.readUIntLE(27, 3) + 1 };
  }
  if (chunk === "VP8 ") {
    return { w: bytes.readUInt16LE(26) & 0x3fff, h: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    const packed = bytes.readUInt32LE(21);
    return { w: (packed & 0x3fff) + 1, h: ((packed >> 14) & 0x3fff) + 1 };
  }
  throw new Error(`WebP with unrecognized chunk ${chunk}`);
}

/** Master dimensions by content sniff: PNG → IHDR, JPEG → first SOF marker. */
function masterSize(bytes: Buffer): { w: number; h: number } {
  if (bytes.readUInt32BE(0) === 0x89504e47) {
    return { w: bytes.readUInt32BE(16), h: bytes.readUInt32BE(20) };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    while (pos + 10 <= bytes.length) {
      if (bytes[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      // Skip 0xFF padding runs so the marker byte sits at pos + 1.
      while (bytes[pos + 1] === 0xff) pos += 1;
      const marker = bytes[pos + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: bytes.readUInt16BE(pos + 5), w: bytes.readUInt16BE(pos + 7) };
      }
      // Standalone markers carry no length field (TEM + restart/SOI/EOI).
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        pos += 2;
        continue;
      }
      pos += 2 + bytes.readUInt16BE(pos + 2);
    }
    throw new Error("JPEG without an SOF marker");
  }
  throw new Error("unrecognized master payload");
}

type ArtCase = { id: string; variant: GraphicVariant; src: string };

const CASES: ArtCase[] = [];
for (const [id, config] of Object.entries(AESTHETICS)) {
  for (const variant of ["standings", "mvp", "announcement"] as const) {
    const bg = config.backgrounds[variant];
    if (bg.type === "image") CASES.push({ id, variant, src: bg.src });
  }
}

/**
 * D1 copy-originals (owner decision): the smallest passing WebP — or the
 * lossless last resort — was not smaller than the master, so the master
 * bytes are served as-is under their original name/format. Exact pin:
 * this set must equal the non-WebP cases, no more, no fewer.
 */
const COPIED_ORIGINALS = new Set([
  "/templates/challengers-red/overall.png",
  "/templates/ewc-yellow/overall.png",
  "/templates/onyx-green/announcement.png",
  "/templates/pmgc-crimson/overall.png",
  "/templates/pmgc-aqua/overall.png",
  "/templates/rundown-orange/announcement.png",
  "/templates/court-orange/mvp.png",
  "/templates/dusk-amber/mvp.png",
]);

/**
 * Still sub-40 dB at 1080px even at lossless (resize-chain ceiling,
 * sanity-checked pixel-identical at output size). Pinned lossless (VP8L)
 * so nobody can silently downgrade them to a smaller lossy file. PSNR
 * values are the optimizer script's printout (no WebP decoder is a
 * devDependency) — re-run `node scripts/optimize-template-art.mjs`.
 */
const KNOWN_SUBFLOOR_LOSSLESS = new Set([
  "/templates/grunge-red/mvp.webp",
  "/templates/urban-slate/mvp.webp",
]);

/** The single moved master for a served src (same stem, non-WebP extension). */
function masterPath(id: string, src: string): string {
  const stem = src.split("/").pop()!.replace(/\.[^.]+$/, "");
  const dir = join("design-sources/templates", id);
  const candidates = readdirSync(dir).filter(
    (name) =>
      name.replace(/\.[^.]+$/, "") === stem && !name.toLowerCase().endsWith(".webp"),
  );
  expect(candidates, `${id}: exactly one master for ${src}`).toEqual([
    expect.stringMatching(new RegExp(`^${stem}\\.(png|jpeg|jpg)$`)),
  ]);
  return join(dir, candidates[0]!);
}

const WEBP_CASES = CASES.filter((c) => !COPIED_ORIGINALS.has(c.src));
const COPY_CASES = CASES.filter((c) => COPIED_ORIGINALS.has(c.src));

describe("GFX-A served template art", () => {
  it("covers every referenced art background: WebP-served or pinned copy-original", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(37);
    for (const { src } of CASES) {
      expect(src.endsWith(".webp") || COPIED_ORIGINALS.has(src), src).toBe(true);
    }
    expect(COPY_CASES.length).toBe(COPIED_ORIGINALS.size);
  });

  it.each(WEBP_CASES)(
    "$id/$variant ($src) is a real WebP in public/ at the capped width with the master's aspect",
    ({ id, src }) => {
      const servedPath = join("public", src);
      expect(existsSync(servedPath), servedPath).toBe(true);
      const served = webpSize(readFileSync(servedPath));
      const master = masterSize(readFileSync(masterPath(id, src)));

      expect(served.w).toBeLessThanOrEqual(ART_MAX_WIDTH);
      expect(served.w).toBe(artOutputWidth(master.w));
      expect(served.h).toBe(artOutputHeight(master.w, master.h));
      // Aspect matches the master within nearest-pixel rounding.
      expect(Math.abs(served.w / served.h - master.w / master.h)).toBeLessThanOrEqual(
        1 / served.h + 1 / served.w,
      );
    },
  );

  it.each(WEBP_CASES)("$id/$variant master no longer sits in public/", ({ id, src }) => {
    const master = masterPath(id, src);
    const publicCopy = join("public/templates", id, master.split("/").pop()!);
    expect(existsSync(publicCopy), publicCopy).toBe(false);
  });

  it.each(COPY_CASES)("$id/$variant copy-original is byte-identical to its master", ({ id, src }) => {
    const served = readFileSync(join("public", src));
    const master = readFileSync(masterPath(id, src));
    expect(served.equals(master), src).toBe(true);
    // Original filename (and therefore format) preserved in public/.
    expect(src.split("/").pop()).toBe(masterPath(id, src).split("/").pop());
  });

  it("never serves a file larger than its master (owner budget rule for non-default skins)", () => {
    for (const { id, src } of CASES) {
      const servedBytes = statSync(join("public", src)).size;
      const masterBytes = statSync(masterPath(id, src)).size;
      expect(servedBytes, src).toBeLessThanOrEqual(masterBytes);
      if (!COPIED_ORIGINALS.has(src)) {
        expect(servedBytes, `${src} webp must be strictly smaller`).toBeLessThan(masterBytes);
      }
    }
  });

  it("keeps the sub-floor files lossless (VP8L)", () => {
    for (const src of KNOWN_SUBFLOOR_LOSSLESS) {
      const bytes = readFileSync(join("public", src));
      expect(bytes.subarray(12, 16).toString("ascii"), src).toBe("VP8L");
    }
  });
});

describe("GFX-A default-skin byte budgets (owner-approved)", () => {
  // Measured at generation time (scripts/optimize-template-art.mjs):
  // pmpl-light standings 73,080 B, pmpl-light announcement 87,086 B,
  // challengers-red mvp 231,108 B — trio 391,274 B (was ~16.2 MB).
  const PER_FILE_BUDGET = 300_000;
  const TRIO_BUDGET = 500_000;

  function defaultArtBytes(variant: GraphicVariant): number {
    const config = AESTHETICS[defaultAestheticId(variant)];
    const bg = config.backgrounds[variant];
    if (bg.type !== "image") throw new Error(`default ${variant} skin has no art`);
    return statSync(join("public", bg.src)).size;
  }

  it("keeps each variant's default skin under the per-file budget", () => {
    for (const variant of ["standings", "mvp", "announcement"] as const) {
      expect(defaultArtBytes(variant), variant).toBeLessThanOrEqual(PER_FILE_BUDGET);
    }
  });

  it("keeps the default trio under the total budget", () => {
    const trio =
      defaultArtBytes("standings") +
      defaultArtBytes("mvp") +
      defaultArtBytes("announcement");
    expect(trio).toBeLessThanOrEqual(TRIO_BUDGET);
  });
});
