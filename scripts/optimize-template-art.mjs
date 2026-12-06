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
// the master at the 1080px export width stays under 40 dB). The first
// passing rung is the smallest passing candidate (libwebp output grows
// monotonically along this ladder — see the printed attempt sizes in
// git history / PR table). Formats are sniffed by content via sharp
// metadata — several ".png" masters are really JPEG payloads.
//
// PSNR metric: the master is decoded ONCE to raw pixels and both the
// 1080px reference and every candidate are built from that decode.
// (Direct sharp(master).resize() references are path-dependent for JPEG
// masters — libvips shrink-on-load — while candidate pixels were
// identical either way; decoding once makes the metric consistent.
// Sanity: lossless output vs same-size master resize is pixel-identical
// for every file, i.e. the encoder itself is truly lossless.)
//
// D1 rule (owner decision): when the chosen WebP (smallest passing, or
// lossless last resort) is NOT smaller than the master, serve the master
// bytes as-is instead — original filename/format copied into public/,
// no format change. The printed `served` src is the exact string
// aesthetics.ts must use for that skin.
//
// Idempotent: a file is only rewritten when its bytes would change, and
// the non-served artifact (stale .webp or stale copy) is removed, so a
// second run reports every file unchanged.
//
// sharp is a direct devDependency, pinned EXACTLY (owner decision):
// encoder bytes are version-dependent, so the script must not ride
// Next's transitive copy — a fresh `npm ci` has to reproduce the
// committed artifacts byte-for-byte.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** Write `bytes` to `path` only when they differ (atomic tmp+rename). */
function writeIfChanged(path, bytes) {
  if (existsSync(path) && readFileSync(path).equals(bytes)) return false;
  if (!DRY_RUN) {
    mkdirSync(dirname(path), { recursive: true });
    const tmpPath = `${path}.tmp-${process.pid}`;
    writeFileSync(tmpPath, bytes);
    renameSync(tmpPath, path);
  }
  return true;
}

const rows = [];
let totalMasterBytes = 0;
let totalServedBytes = 0;
let rewrites = 0;
let removals = 0;

for (const src of referencedSrcs()) {
  const masterPath = masterFor(src);
  if (!masterPath) {
    console.error(`optimize-template-art: no master found for ${src} (looked in design-sources/templates)`);
    process.exit(1);
  }
  const [, id, file] = /^\/templates\/([^/]+)\/([^/]+)$/.exec(src);
  const stem = file.replace(/\.[^.]+$/, "");
  const masterFile = masterPath.slice(masterPath.lastIndexOf("/") + 1);
  const webpPath = join(ROOT, "public/templates", id, `${stem}.webp`);
  const copyPath = join(ROOT, "public/templates", id, masterFile);
  if (masterPath === webpPath) {
    console.error(`optimize-template-art: master for ${src} resolves to its own output path`);
    process.exit(1);
  }

  const master = readFileSync(masterPath);
  const meta = await sharp(master).metadata();
  const outWidth = artOutputWidth(meta.width);
  const outHeight = artOutputHeight(meta.width, meta.height);
  const compareHeight = Math.round((ART_COMPARE_WIDTH * meta.height) / meta.width);

  // Decode ONCE, fully: reference and candidates all derive from this raw
  // buffer (see header — JPEG shrink-on-load makes direct-resize
  // references path-dependent).
  const rawInput = { raw: { width: meta.width, height: meta.height, channels: 4 } };
  const masterRaw = await sharp(master).ensureAlpha().raw().toBuffer();
  const compareRaw = await sharp(masterRaw, rawInput)
    .resize(ART_COMPARE_WIDTH, compareHeight)
    .raw()
    .toBuffer();

  let option = ART_QUALITY_LADDER[0];
  let candidate = null;
  let psnr = Number.NaN;
  for (;;) {
    let pipeline = sharp(masterRaw, rawInput);
    if (outWidth !== meta.width) pipeline = pipeline.resize(outWidth, outHeight);
    candidate = await pipeline
      .webp(option.kind === "lossless" ? { lossless: true } : { quality: option.quality })
      .toBuffer();
    psnr = await psnrDb(compareRaw, compareHeight, candidate);
    const next = nextArtQuality(option, psnr);
    if (!next) break;
    option = next;
  }

  // D1: chosen WebP not smaller than the master -> serve master bytes.
  const serveCopy = candidate.length >= master.length;
  const servedPath = serveCopy ? copyPath : webpPath;
  const servedBytes = serveCopy ? master : candidate;
  const stalePath = serveCopy ? webpPath : copyPath;
  const servedSrc = `/templates/${id}/${serveCopy ? masterFile : `${stem}.webp`}`;

  const changed = writeIfChanged(servedPath, servedBytes);
  if (changed) rewrites += 1;
  let removedStale = false;
  if (existsSync(stalePath)) {
    if (!DRY_RUN) rmSync(stalePath);
    removedStale = true;
    removals += 1;
  }

  const flags = [];
  if (!serveCopy && !isAcceptablePsnr(psnr)) flags.push("FLAGGED");
  totalMasterBytes += master.length;
  totalServedBytes += servedBytes.length;
  rows.push({
    src: servedSrc,
    masterBytes: master.length,
    servedBytes: servedBytes.length,
    native: `${meta.width}x${meta.height}`,
    out: serveCopy ? `${meta.width}x${meta.height}` : `${outWidth}x${outHeight}`,
    format: meta.format,
    mode: serveCopy ? "copy-original" : option.kind === "lossless" ? "lossless" : `q${option.quality}`,
    psnr,
    flags,
    changed: changed || removedStale,
  });
}

const fmt = (n) => String(n).padStart(9);
const psnrText = (n) => (Number.isFinite(n) ? n.toFixed(2) : "inf");
console.log(
  `${"served src".padEnd(48)} ${"master".padStart(9)} ${"served".padStart(9)}  native -> served      fmt   mode          psnr(dB) flags`,
);
for (const row of rows) {
  console.log(
    `${row.src.padEnd(48)} ${fmt(row.masterBytes)} ${fmt(row.servedBytes)}  ${row.native} -> ${row.out}`.padEnd(79) +
      ` ${row.format.padEnd(5)} ${row.mode.padEnd(13)} ${psnrText(row.psnr).padStart(6)}  ${row.flags.join(" ")}${row.changed ? "" : " (unchanged)"}`,
  );
}
const flagged = rows.filter((row) => row.flags.includes("FLAGGED"));
const copies = rows.filter((row) => row.mode === "copy-original");
console.log(
  `\n${rows.length} files: master ${totalMasterBytes} B -> served ${totalServedBytes} B` +
    (DRY_RUN
      ? " (dry-run, nothing written)"
      : ` (${rewrites} written, ${removals} stale removed, ${rows.length - rewrites} unchanged)`),
);
if (copies.length > 0) {
  console.log(
    `COPY-ORIGINAL (chosen WebP not smaller than master): ` +
      copies.map((row) => `${row.src} (${psnrText(row.psnr)} dB)`).join(", "),
  );
}
if (flagged.length > 0) {
  console.log(
    `FLAGGED below ${ART_MIN_PSNR_DB} dB even at lossless (resize-chain ceiling): ` +
      flagged.map((row) => `${row.src} (${psnrText(row.psnr)} dB)`).join(", "),
  );
}
