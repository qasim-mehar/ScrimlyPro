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
 * GFX-A served-asset pins: every art src in aesthetics.ts is a real WebP in
 * public/ at the capped width with the master's exact aspect, and the master
 * itself has moved out of public/ to design-sources/templates/<id>/.
 * Measurement/geometry pins stay in the per-skin suites (they read the
 * masters); this file pins the SERVED bytes.
 *
 * The "no unreferenced files in public/templates" pin from the campaign
 * test plan lands in GFX-C, which owns moving those files — asserting it
 * here would be red for the whole of GFX-A.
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

describe("GFX-A served template art", () => {
  it("covers every referenced art background", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(37);
    for (const { src } of CASES) {
      expect(src.endsWith(".webp"), src).toBe(true);
    }
  });

  it.each(CASES)(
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

  it.each(CASES)("$id/$variant master no longer sits in public/", ({ id, src }) => {
    const master = masterPath(id, src);
    const publicCopy = join("public/templates", id, master.split("/").pop()!);
    expect(existsSync(publicCopy), publicCopy).toBe(false);
  });
});

/**
 * Pinned GFX-A exceptions (owner decision pending in the PR — see the PR's
 * proposal list). The proposed ladder (step up while PSNR < 40 dB, lossless
 * last resort) has two mechanical consequences the suites now pin exactly:
 *
 * - 10 JPEG masters encode LARGER as lossless WebP than as their original
 *   JPEG payload (lossless preserves JPEG noise). Every other served file
 *   must stay <= its master; an allowlist entry that stops being larger
 *   fails here so the list cannot go stale silently.
 * - 4 files miss the 40 dB floor even at lossless (resize-chain ceiling,
 *   flagged by the optimizer script). They are pinned to still BE lossless
 *   (VP8L), so nobody can silently downgrade them to a smaller lossy file.
 *   The PSNR values themselves are the script's printout (no WebP decoder
 *   is a devDependency) — re-run `node scripts/optimize-template-art.mjs`
 *   to re-derive them.
 */
const KNOWN_LARGER_THAN_MASTER = new Set([
  "/templates/challengers-red/overall.webp",
  "/templates/ewc-yellow/overall.webp",
  "/templates/onyx-green/announcement.webp",
  "/templates/pmgc-crimson/overall.webp",
  "/templates/pmgc-aqua/overall.webp",
  "/templates/rundown-orange/announcement.webp",
  "/templates/royal-blue/announcement.webp",
  "/templates/court-orange/mvp.webp",
  "/templates/dusk-amber/mvp.webp",
  "/templates/cardinal-gold/mvp.webp",
]);

const KNOWN_SUBFLOOR_LOSSLESS = new Set([
  "/templates/grunge-red/mvp.webp",
  "/templates/urban-slate/mvp.webp",
  "/templates/dusk-amber/mvp.webp",
  "/templates/onyx-green/announcement.webp",
]);

describe("GFX-A pinned exceptions", () => {
  it("keeps every non-allowlisted served file <= its master, and the allowlist exact", () => {
    for (const { id, src } of CASES) {
      const servedBytes = statSync(join("public", src)).size;
      const masterBytes = statSync(masterPath(id, src)).size;
      if (KNOWN_LARGER_THAN_MASTER.has(src)) {
        expect(servedBytes, `${src} allowlist entry is stale`).toBeGreaterThan(masterBytes);
      } else {
        expect(servedBytes, src).toBeLessThanOrEqual(masterBytes);
      }
    }
    for (const src of KNOWN_LARGER_THAN_MASTER) {
      expect(CASES.some((c) => c.src === src), src).toBe(true);
    }
  });

  it("keeps the sub-floor files lossless (VP8L)", () => {
    for (const src of KNOWN_SUBFLOOR_LOSSLESS) {
      const bytes = readFileSync(join("public", src));
      expect(bytes.subarray(12, 16).toString("ascii"), src).toBe("VP8L");
    }
  });
});

describe("GFX-A default-skin byte budget (PROPOSAL — owner approval pending in PR)", () => {
  // Measured at generation time (scripts/optimize-template-art.mjs):
  // pmpl-light standings 73,080 B, pmpl-light announcement 87,086 B,
  // challengers-red mvp 231,108 B — trio 391,274 B (was ~16.2 MB).
  // Budgets below leave ~25% headroom for a byte-identical re-encode drift
  // (e.g. a sharp/libwebp upgrade) while still failing a quality-ladder
  // regression that silently inflates the default skins. Scope: ONLY these
  // three default files — the pinned larger-than-master exceptions above
  // legitimately exceed 300,000 B and are not budget failures.
  const PER_FILE_BUDGET = 300_000;
  const TRIO_BUDGET = 500_000;

  function defaultArtBytes(variant: GraphicVariant): number {
    const config = AESTHETICS[defaultAestheticId(variant)];
    const bg = config.backgrounds[variant];
    if (bg.type !== "image") throw new Error(`default ${variant} skin has no art`);
    return statSync(join("public", bg.src)).size;
  }

  it("keeps each variant's default skin under the proposed per-file budget", () => {
    for (const variant of ["standings", "mvp", "announcement"] as const) {
      expect(defaultArtBytes(variant), variant).toBeLessThanOrEqual(PER_FILE_BUDGET);
    }
  });

  it("keeps the default trio under the proposed total budget", () => {
    const trio =
      defaultArtBytes("standings") +
      defaultArtBytes("mvp") +
      defaultArtBytes("announcement");
    expect(trio).toBeLessThanOrEqual(TRIO_BUDGET);
  });
});
