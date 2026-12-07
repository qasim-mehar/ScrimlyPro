import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  AESTHETICS,
  defaultAestheticId,
  labelsBakedInFor,
  subtitleBakedInFor,
} from "@/lib/graphics";
import {
  ART_MAX_WIDTH,
  ART_PER_FILE_EXCEPTIONS,
  artNeedsLocalCheck,
  artOutputHeight,
  artOutputWidth,
  artPerFileException,
} from "@/lib/graphics/art-quality";
import type { GraphicVariant } from "@/lib/graphics/types";

/**
 * A2 served-asset pins. Every art src in aesthetics.ts resolves in
 * public/ under exactly one served form:
 * - WebP at the capped width with the master's exact aspect (lossy or
 *   lossless — the optimizer's encoder-damage gate picks the smallest
 *   passing candidate; damage is measured vs the decoded lossless
 *   output at the served size, never by these tests, which pin the
 *   served bytes' format/dimensions/size instead),
 * - resized JPEG (same candidate pool; currently no skin picks it —
 *   the exact set below pins that until a generation changes it),
 * - copy-original (D1: smallest passing candidate not smaller than the
 *   master — master bytes served as-is, byte-identical pin).
 * Masters live in design-sources/templates/<id>/; geometry pins stay in
 * the per-skin suites (they read the masters).
 *
 * The "no unreferenced files in public/templates" pin lands in GFX-C.
 */

/** WebP dimensions + chunk from magic bytes: VP8X canvas, VP8 frame, or VP8L header. */
function webpInfo(bytes: Buffer): { w: number; h: number; chunk: string } {
  expect(bytes.length).toBeGreaterThanOrEqual(30);
  expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(bytes.subarray(8, 12).toString("ascii")).toBe("WEBP");
  const chunk = bytes.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    return { chunk, w: bytes.readUIntLE(24, 3) + 1, h: bytes.readUIntLE(27, 3) + 1 };
  }
  if (chunk === "VP8 ") {
    return { chunk, w: bytes.readUInt16LE(26) & 0x3fff, h: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    const packed = bytes.readUInt32LE(21);
    return { chunk, w: (packed & 0x3fff) + 1, h: ((packed >> 14) & 0x3fff) + 1 };
  }
  throw new Error(`WebP with unrecognized chunk ${chunk}`);
}

/** Dimensions by content sniff: PNG → IHDR, JPEG → first SOF marker. */
function sniffSize(bytes: Buffer): { w: number; h: number } {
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
  throw new Error("unrecognized payload");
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
 * D1 copy-originals: smallest passing candidate not smaller than master.
 * Currently empty: the last two (ewc-yellow, pmgc-crimson) moved to
 * named per-file exceptions below (owner decision, PR #30) and now
 * serve exception-webq95. Exact pin — a future copy-original must be
 * added here deliberately.
 */
const COPIED_ORIGINALS = new Set<string>([]);

/**
 * Resized-JPEG-served skins (A2 candidate pool). Currently empty: under
 * the encoder-damage gate WebP q90 is smaller-and-passing on every JPEG
 * master, so no skin picks JPEG. Exact pin — a future generation that
 * picks JPEG must update this set deliberately.
 */
const RESIZED_JPEG_SERVED = new Set<string>([]);

/** Lossless-WebP-served skins (VP8L chunk), exact pin for the same reason. */
const LOSSLESS_WEBP_SERVED = new Set([
  "/templates/varsity-yellow/announcement.webp",
  "/templates/ewc-teal/overall.webp",
  "/templates/pmgc-league-blue/overall.webp",
  "/templates/pmpl-sea-purple/standings.webp",
  "/templates/pmwc-orange/standings.webp",
  // pmrc-lime: lossy damage passes (40.05 dB) but p99.9 = 35 breaches
  // the local check, so the smallest passing candidate is lossless.
  "/templates/pmrc-lime/overall.webp",
]);

/** Baked-in labels per config semantics (mirrors labelsBakedInFor + ranks/subtitle). */
function bakedFor(
  config: (typeof AESTHETICS)[keyof typeof AESTHETICS],
  variant: GraphicVariant,
): boolean {
  if (labelsBakedInFor(config, variant)) return true;
  if (subtitleBakedInFor(config, variant)) return true;
  if (
    variant === "standings" &&
    (config.standings.ranksBakedIn === true ||
      config.standings.columns.some((c) => c.ranksBakedIn === true))
  ) {
    return true;
  }
  if (variant === "announcement" && config.announcement.subtitleBakedIn === true) return true;
  if (variant === "mvp" && config.mvp.subtitleBakedIn === true) return true;
  return false;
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

const COPY_CASES = CASES.filter((c) => COPIED_ORIGINALS.has(c.src));
const JPEG_CASES = CASES.filter((c) => !COPIED_ORIGINALS.has(c.src) && c.src.endsWith(".jpeg"));
const WEBP_CASES = CASES.filter(
  (c) => !COPIED_ORIGINALS.has(c.src) && c.src.endsWith(".webp"),
);

describe("A2 served template art", () => {
  it("classifies every referenced art background exactly once", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(37);
    expect(COPY_CASES.length + JPEG_CASES.length + WEBP_CASES.length).toBe(CASES.length);
    expect(new Set(COPY_CASES.map((c) => c.src))).toEqual(COPIED_ORIGINALS);
    expect(new Set(JPEG_CASES.map((c) => c.src))).toEqual(RESIZED_JPEG_SERVED);
    for (const { src } of CASES) {
      expect(
        src.endsWith(".webp") || src.endsWith(".jpeg") || src.endsWith(".png"),
        src,
      ).toBe(true);
    }
  });

  it.each(WEBP_CASES)(
    "$id/$variant ($src) is a real WebP in public/ at the capped width with the master's aspect",
    ({ id, src }) => {
      const servedPath = join("public", src);
      expect(existsSync(servedPath), servedPath).toBe(true);
      const served = webpInfo(readFileSync(servedPath));
      const master = sniffSize(readFileSync(masterPath(id, src)));

      expect(served.w).toBeLessThanOrEqual(ART_MAX_WIDTH);
      expect(served.w).toBe(artOutputWidth(master.w));
      expect(served.h).toBe(artOutputHeight(master.w, master.h));
      expect(Math.abs(served.w / served.h - master.w / master.h)).toBeLessThanOrEqual(
        1 / served.h + 1 / served.w,
      );
      // Lossless (VP8L) exactly on the pinned set, lossy elsewhere.
      expect(served.chunk === "VP8L", src).toBe(LOSSLESS_WEBP_SERVED.has(src));
    },
  );

  it.each(JPEG_CASES)(
    "$id/$variant ($src) is a resized JPEG in public/ at the capped width with the master's aspect",
    ({ id, src }) => {
      const servedPath = join("public", src);
      expect(existsSync(servedPath), servedPath).toBe(true);
      const bytes = readFileSync(servedPath);
      expect(bytes[0]).toBe(0xff);
      expect(bytes[1]).toBe(0xd8);
      const served = sniffSize(bytes);
      const master = sniffSize(readFileSync(masterPath(id, src)));
      expect(served.w).toBeLessThanOrEqual(ART_MAX_WIDTH);
      expect(served.w).toBe(artOutputWidth(master.w));
      expect(served.h).toBe(artOutputHeight(master.w, master.h));
    },
  );

  it.each(COPY_CASES)("$id/$variant copy-original is byte-identical to its master", ({ id, src }) => {
    const served = readFileSync(join("public", src));
    const master = readFileSync(masterPath(id, src));
    expect(served.equals(master), src).toBe(true);
    expect(src.split("/").pop()).toBe(masterPath(id, src).split("/").pop());
  });

  it("keeps masters out of public/ except the pinned copies", () => {
    for (const { id, src } of CASES) {
      if (COPIED_ORIGINALS.has(src)) continue;
      const masterFile = masterPath(id, src).split("/").pop()!;
      // Exempt the legitimate overlap: a resized-JPEG served file whose
      // master is itself .jpeg (apex-blaze is the only .jpeg master) —
      // there the served file IS at the master's public path by design.
      if (join("public", src) === join("public/templates", id, masterFile)) continue;
      expect(existsSync(join("public/templates", id, masterFile)), `${id}/${masterFile}`).toBe(false);
    }
  });

  it("manifest records exactly the served set, with config-derived local-check flags", () => {
    const manifest = JSON.parse(
      readFileSync("scripts/optimize-template-art-manifest.json", "utf8"),
    ) as {
      version: number;
      files: { src: string; path: string; mode: string; bytes: number; localCheck: boolean }[];
    };
    expect(manifest.version).toBe(1);
    expect(manifest.files.length).toBe(CASES.length);
    // Deterministic ordering (idempotent rewrites are byte-stable).
    expect(manifest.files.map((f) => f.path)).toEqual(
      manifest.files.map((f) => f.path).slice().sort(),
    );
    const byPath = new Map(manifest.files.map((f) => [f.path, f]));
    const matchedExceptions = new Set<string>();
    for (const { id, variant, src } of CASES) {
      const entry = byPath.get(`public${src}`);
      expect(entry, src).toBeDefined();
      expect(entry!.src).toBe(src);
      expect(entry!.bytes).toBe(statSync(join("public", src)).size);
      const master = sniffSize(readFileSync(masterPath(id, src)));
      const expectedLocal = artNeedsLocalCheck(
        master.w,
        bakedFor(AESTHETICS[id as keyof typeof AESTHETICS], variant),
      );
      expect(entry!.localCheck, src).toBe(expectedLocal);
      const fileKey = `${id}/${src.split("/").pop()!.replace(/\.[^.]+$/, "")}`;
      const exception = artPerFileException(fileKey);
      if (COPIED_ORIGINALS.has(src)) {
        expect(entry!.mode, src).toBe("copy-original");
      } else if (exception) {
        // Named per-file exception: exactly the lib list, nothing wider.
        expect(entry!.mode, src).toBe(`exception-webq${exception.quality}`);
        matchedExceptions.add(fileKey);
      } else if (LOSSLESS_WEBP_SERVED.has(src)) {
        expect(entry!.mode, src).toBe("lossless");
      } else {
        expect(entry!.mode, src).toMatch(/^(webq(90|95|98)|jpegq(90|95|98))$/);
      }
    }
    // The exception set matches the lib list exactly, in both
    // directions: no exception may silently widen to another file, and
    // no listed exception may silently stop applying.
    expect([...matchedExceptions].sort()).toEqual(
      ART_PER_FILE_EXCEPTIONS.map((e) => e.file).sort(),
    );
    // No manifest entry points outside the served public art tree.
    for (const f of manifest.files) {
      expect(f.path.startsWith("public/templates/"), f.path).toBe(true);
    }
  });

  it("never serves a file larger than its master (owner budget rule)", () => {
    for (const { id, src } of CASES) {
      const servedBytes = statSync(join("public", src)).size;
      const masterBytes = statSync(masterPath(id, src)).size;
      expect(servedBytes, src).toBeLessThanOrEqual(masterBytes);
      if (!COPIED_ORIGINALS.has(src)) {
        expect(servedBytes, `${src} recompressed file must be strictly smaller`).toBeLessThan(masterBytes);
      }
    }
  });
});

describe("A2 default-skin byte budgets (owner-approved)", () => {
  // Defaults are now the first premium-but-free skin per variant (owner
  // decision: premium designs first). Measured: pmgc-crimson standings
  // 308,978 B, esports-clash mvp 188,834 B, rundown-orange announcement
  // 130,966 B — trio 628,778 B. Budgets re-pinned to those skins with modest
  // headroom (previously pinned to pmpl-light/challengers-red registry
  // defaults at 300,000 / 500,000 B).
  const PER_FILE_BUDGET = 325_000;
  const TRIO_BUDGET = 650_000;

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
