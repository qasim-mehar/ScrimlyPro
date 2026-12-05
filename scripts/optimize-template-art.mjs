// GFX-A template-art diet: re-encode every REFERENCED template master to a
// capped-width WebP in public/, leaving the masters untouched in
// design-sources/templates/<id>/ (committed; never deleted here).
//
//   node scripts/optimize-template-art.mjs [--dry-run]
//
// Referenced art is discovered from the `src` strings in
// lib/graphics/aesthetics.ts, so the script keeps working after those srcs
// point at .webp (the master is then found by stem in design-sources).
// Quality decisions come from lib/graphics/art-quality.ts (the proposed
// ladder: q90 -> q95 -> q98 -> lossless, stepping up while the PSNR against
// the master at the 1080px export width stays under 40 dB). Formats are
// sniffed by content via sharp metadata — several ".png" masters are really
// JPEG payloads. Idempotent: a file is only rewritten when its bytes would
// change, so a second run reports every file unchanged.
//
// sharp is a direct devDependency (GFX-A): encoder bytes are version-
// dependent, so the script must not ride Next's transitive copy — a fresh
// `npm ci` has to reproduce the committed WebPs byte-for-byte.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const isDryRunArg = (arg) =>
  arg === "--dry-run" || arg === "--dryrun" || arg.startsWith("--dry-run=");
const ARGS = process.argv.slice(2);
const DRY_RUN = ARGS.some(isDryRunArg);
if (ARGS.some((arg) => !isDryRunArg(arg))) {
  console.error(
    "optimize-template-art: usage: node scripts/optimize-template-art.mjs [--dry-run]",
  );
  process.exit(1);
}

let sharp;
try {
  sharp = (await import("sharp")).default;
} catch {
  console.error(
    "optimize-template-art: `sharp` is not installed (it is a devDependency); " +
      "run `npm install` first.",
  );
  process.exit(1);
}

const {
  ART_COMPARE_WIDTH,
  ART_MIN_PSNR_DB,
  ART_QUALITY_LADDER,
  artOutputHeight,
  artOutputWidth,
  isAcceptablePsnr,
  nextArtQuality,
} = await import("../lib/graphics/art-quality.ts");

/** Referenced `/templates/<id>/<base>.<ext>` srcs, in registration order. */
function referencedSrcs() {
  const text = readFileSync(join(ROOT, "lib/graphics/aesthetics.ts"), "utf8");
  const seen = new Set();
  const srcs = [];
  for (const match of text.matchAll(/src:\s*"([^"]+)"/g)) {
    if (!seen.has(match[1])) {
      seen.add(match[1]);
      srcs.push(match[1]);
    }
  }
  return srcs;
}

/**
 * The master for one src: the same stem under design-sources/templates/<id>/
 * (any non-WebP extension — sniffed later by content), falling back to the
 * public path for a pre-move tree whose src still names the master.
 */
function masterFor(src) {
  const [, id, file] = /^\/templates\/([^/]+)\/([^/]+)$/.exec(src) ?? [];
  if (!id || !file) return null;
  const stem = file.replace(/\.[^.]+$/, "");
  const dir = join(ROOT, "design-sources/templates", id);
  const candidates = existsSync(dir)
    ? readdirSync(dir).filter(
        (name) =>
          name.replace(/\.[^.]+$/, "") === stem && !name.toLowerCase().endsWith(".webp"),
      )
    : [];
  if (candidates.length > 1) {
    console.error(
      `optimize-template-art: ambiguous masters for ${src}: ${candidates.join(", ")} in ${dir}`,
    );
    process.exit(1);
  }
  if (candidates.length === 1) return join(dir, candidates[0]);
  // Pre-move fallback only: a .webp src names the OUTPUT, never a master —
  // falling back to it would silently re-encode our own product as input.
  if (file.toLowerCase().endsWith(".webp")) return null;
  const publicPath = join(ROOT, "public", src);
  return existsSync(publicPath) ? publicPath : null;
}

/** PSNR (dB) of a candidate buffer vs the master's RGBA compare-width raw. */
function psnrDb(compareRaw, compareHeight, candidate) {
  return sharp(candidate)
    .resize(ART_COMPARE_WIDTH, compareHeight)
    .ensureAlpha()
    .raw()
    .toBuffer()
    .then((raw) => {
      let mse = 0;
      let count = 0;
      for (let i = 0; i < raw.length; i += 4) {
        for (let channel = 0; channel < 3; channel += 1) {
          const delta = compareRaw[i + channel] - raw[i + channel];
          mse += delta * delta;
          count += 1;
        }
      }
      mse /= count;
      return mse === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / mse);
    });
}

const rows = [];
let totalMasterBytes = 0;
let totalOutBytes = 0;
let rewrites = 0;

for (const src of referencedSrcs()) {
  const masterPath = masterFor(src);
  if (!masterPath) {
    console.error(`optimize-template-art: no master found for ${src} (looked in design-sources/templates)`);
    process.exit(1);
  }
  const [, id, file] = /^\/templates\/([^/]+)\/([^/]+)$/.exec(src);
  const stem = file.replace(/\.[^.]+$/, "");
  const outPath = join(ROOT, "public/templates", id, `${stem}.webp`);
  if (masterPath === outPath) {
    console.error(`optimize-template-art: master for ${src} resolves to its own output path`);
    process.exit(1);
  }

  const master = readFileSync(masterPath);
  const meta = await sharp(master).metadata();
  const outWidth = artOutputWidth(meta.width);
  const outHeight = artOutputHeight(meta.width, meta.height);
  const compareHeight = Math.round((ART_COMPARE_WIDTH * meta.height) / meta.width);
  const compareRaw = await sharp(master)
    .resize(ART_COMPARE_WIDTH, compareHeight)
    .ensureAlpha()
    .raw()
    .toBuffer();

  let option = ART_QUALITY_LADDER[0];
  let candidate = null;
  let psnr = Number.NaN;
  for (;;) {
    let pipeline = sharp(master);
    if (outWidth !== meta.width) pipeline = pipeline.resize(outWidth, outHeight);
    candidate = await pipeline
      .webp(option.kind === "lossless" ? { lossless: true } : { quality: option.quality })
      .toBuffer();
    psnr = await psnrDb(compareRaw, compareHeight, candidate);
    const next = nextArtQuality(option, psnr);
    if (!next) break;
    option = next;
  }

  const changed = !existsSync(outPath) || !readFileSync(outPath).equals(candidate);
  if (changed && !DRY_RUN) {
    mkdirSync(dirname(outPath), { recursive: true });
    const tmpPath = `${outPath}.tmp-${process.pid}`;
    writeFileSync(tmpPath, candidate);
    renameSync(tmpPath, outPath);
    rewrites += 1;
  }

  const flags = [];
  if (!isAcceptablePsnr(psnr)) flags.push("FLAGGED");
  if (candidate.length > master.length) flags.push("LARGER-THAN-MASTER");
  totalMasterBytes += master.length;
  totalOutBytes += candidate.length;
  rows.push({
    src,
    masterBytes: master.length,
    outBytes: candidate.length,
    native: `${meta.width}x${meta.height}`,
    out: `${outWidth}x${outHeight}`,
    format: meta.format,
    quality: option.kind === "lossless" ? "lossless" : `q${option.quality}`,
    psnr,
    flags,
    changed,
  });
}

const fmt = (n) => String(n).padStart(9);
const psnrText = (n) => (Number.isFinite(n) ? n.toFixed(2) : "inf");
console.log(
  `${"src".padEnd(48)} ${"master".padStart(9)} ${"webp".padStart(9)}  native -> webp        fmt   quality  psnr(dB) flags`,
);
for (const row of rows) {
  console.log(
    `${row.src.padEnd(48)} ${fmt(row.masterBytes)} ${fmt(row.outBytes)}  ${row.native} -> ${row.out}`.padEnd(79) +
      ` ${row.format.padEnd(5)} ${row.quality.padEnd(8)} ${psnrText(row.psnr).padStart(6)}  ${row.flags.join(" ")}${row.changed ? "" : " (unchanged)"}`,
  );
}
const flagged = rows.filter((row) => row.flags.includes("FLAGGED"));
console.log(
  `\n${rows.length} files: master ${totalMasterBytes} B -> webp ${totalOutBytes} B` +
    (DRY_RUN ? " (dry-run, nothing written)" : ` (${rewrites} written, ${rows.length - rewrites} unchanged)`),
);
if (flagged.length > 0) {
  console.log(
    `FLAGGED below ${ART_MIN_PSNR_DB} dB even at lossless (resize-chain ceiling): ` +
      flagged.map((row) => `${row.src} (${psnrText(row.psnr)} dB)`).join(", "),
  );
}
