// GFX-A/A2 template-art diet: re-encode every REFERENCED template master
// to a capped-width served file in public/, leaving the masters untouched
// in design-sources/templates/<id>/ (committed; never deleted here).
//
//   node scripts/optimize-template-art.mjs [--dry-run]
//
// Referenced art is discovered from the `src` strings in
// lib/graphics/aesthetics.ts (masters are found by stem in
// design-sources, so served .webp/.jpeg/original srcs all resolve).
// Formats are sniffed by content via sharp metadata — several ".png"
// masters are really JPEG payloads.
//
// Quality gate (A2): ENCODER DAMAGE only. The master is decoded ONCE,
// fully, to raw pixels; the served-size pixels derived from that decode
// are the reference (identical to the lossless output at that size —
// verified pixel-identical). Every candidate is encoded from those same
// served-size pixels and compared at the 1080px compare width against
// the lossless served-size output brought to 1080 from the same decode,
// so resize aliasing cancels out of the measurement. The resize-path
// difference (direct native->1080 vs via the served size) is printed as
// an informational column (`resizePath`), never a gate. Candidates:
// WebP q90/q95/q98 + lossless last resort (lib/graphics/art-quality.ts),
// plus resized-JPEG q90/q95/q98 for JPEG-format masters (grainy JPEG
// masters that WebP cannot pass; proposal — see the PR). The SMALLEST
// passing candidate wins; when it is not smaller than the master, the
// master bytes are served as-is (owner D1 rule: original filename and
// format copied into public/). The printed `served` src is the exact
// string aesthetics.ts must use for that skin.
//
// Idempotent: a file is only rewritten when its bytes would change, and
// stale script artifacts are removed (.webp outputs, and public copies
// byte-equal to the master). A same-stem .jpeg is never deleted — it may
// be a pre-existing unreferenced file (Phase C's scope) — only warned
// about. A second run reports every served file unchanged.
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
const DRY_RUN = ARGS.some(
  (arg) => isDryRunArg(arg) && arg !== "--dry-run=false",
);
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
  ART_JPEG_CANDIDATE_QUALITIES,
  ART_QUALITY_LADDER,
  artOutputHeight,
  artOutputWidth,
  pickSmallestPassing,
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

/** The master for one src: same stem under design-sources/templates/<id>/. */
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
  return candidates.length === 1 ? join(dir, candidates[0]) : null;
}

/** PSNR (dB) between two RGBA raw buffers of identical shape (RGB channels). */
function psnrDb(a, b) {
  if (a.length !== b.length) {
    throw new Error(`psnrDb: buffer length mismatch (${a.length} vs ${b.length})`);
  }
  let mse = 0;
  let count = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      const delta = a[i + channel] - b[i + channel];
      mse += delta * delta;
      count += 1;
    }
  }
  mse /= count;
  return mse === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / mse);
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
  const jpegPath = join(ROOT, "public/templates", id, `${stem}.jpeg`);
  const copyPath = join(ROOT, "public/templates", id, masterFile);

  const master = readFileSync(masterPath);
  const meta = await sharp(master).metadata();
  const outWidth = artOutputWidth(meta.width);
  const outHeight = artOutputHeight(meta.width, meta.height);
  const compareHeight = Math.round((ART_COMPARE_WIDTH * meta.height) / meta.width);
  const targetCompareHeight = Math.round((ART_COMPARE_WIDTH * outHeight) / outWidth);

  // Decode ONCE, fully. Everything below derives from this decode:
  // candidates are encoded from the served-size pixels, the damage
  // reference is the lossless served-size output, and both sides are
  // brought to the compare width from these same pixels.
  const nativeRawInput = { raw: { width: meta.width, height: meta.height, channels: 4 } };
  const nativeRaw = await sharp(master).ensureAlpha().raw().toBuffer();
  const targetRaw =
    outWidth === meta.width
      ? nativeRaw
      : await sharp(nativeRaw, nativeRawInput).resize(outWidth, outHeight).raw().toBuffer();
  const targetInput = { raw: { width: outWidth, height: outHeight, channels: 4 } };

  // The damage reference is the DECODED lossless output brought to the
  // compare width — the same decode+resize path every candidate takes.
  // (Referencing the pre-encode raw buffer instead mixes resize paths:
  // resizing a 4-channel raw buffer vs a decoded 3-channel WebP differs
  // measurably in libvips, which would contaminate the damage reading
  // with a ~41-45 dB path-noise floor. Verified empirically: decoded
  // lossless == targetRaw pixel-identically, yet resize() outputs from
  // the two inputs differ.)
  const losslessBuf = await sharp(targetRaw, targetInput).webp({ lossless: true }).toBuffer();
  const target1080 = await sharp(losslessBuf)
    .resize(ART_COMPARE_WIDTH, targetCompareHeight)
    .ensureAlpha()
    .raw()
    .toBuffer();
  // Informational only: resize-path difference (direct native->1080 vs
  // via served size), both at the native-ratio compare size.
  const direct1080 = await sharp(nativeRaw, nativeRawInput)
    .resize(ART_COMPARE_WIDTH, compareHeight)
    .ensureAlpha()
    .raw()
    .toBuffer();
  const targetAtDirect1080 = await sharp(targetRaw, targetInput)
    .resize(ART_COMPARE_WIDTH, compareHeight)
    .ensureAlpha()
    .raw()
    .toBuffer();
  const resizePathDb = psnrDb(direct1080, targetAtDirect1080);

  const damageDb = async (candidate) => {
    const decoded = await sharp(candidate)
      .resize(ART_COMPARE_WIDTH, targetCompareHeight)
      .ensureAlpha()
      .raw()
      .toBuffer();
    return psnrDb(target1080, decoded);
  };

  const attempts = [];
  for (const option of ART_QUALITY_LADDER) {
    if (option.kind !== "lossy") continue;
    const buf = await sharp(targetRaw, targetInput).webp({ quality: option.quality }).toBuffer();
    attempts.push({ label: `webq${option.quality}`, kind: "webp", bytes: buf.length, damageDb: await damageDb(buf), buf });
  }
  if (meta.format === "jpeg") {
    for (const quality of ART_JPEG_CANDIDATE_QUALITIES) {
      const buf = await sharp(targetRaw, targetInput).jpeg({ quality }).toBuffer();
      attempts.push({ label: `jpegq${quality}`, kind: "jpeg", bytes: buf.length, damageDb: await damageDb(buf), buf });
    }
  }

  // Lossless is a full pool member (damage vs itself = inf): the
  // optimizer picks the smallest passing candidate overall, lossless
  // included, rather than treating it as a post-hoc fallback.
  attempts.push({ label: "lossless", kind: "webp", bytes: losslessBuf.length, damageDb: await damageDb(losslessBuf), buf: losslessBuf });
  const picked = pickSmallestPassing(attempts);
  if (!picked) throw new Error("internal: lossless candidate must always pass");
  const bestLossyDamageDb = Math.max(
    ...attempts.filter((a) => a.label !== "lossless").map((a) => a.damageDb),
  );

  // D1: chosen candidate not smaller than the master -> serve master bytes.
  const serveCopy = picked.bytes >= master.length;
  const servedBytes = serveCopy ? master : picked.buf;
  const servedMeta = await sharp(servedBytes).metadata();
  const servedPath = serveCopy ? copyPath : picked.kind === "jpeg" ? jpegPath : webpPath;
  const servedSrc = `/templates/${id}/${serveCopy ? masterFile : picked.kind === "jpeg" ? `${stem}.jpeg` : `${stem}.webp`}`;

  const changed = writeIfChanged(servedPath, servedBytes);
  if (changed) rewrites += 1;
  let removedStale = false;
  // Stale-artifact cleanup is deliberately conservative: origin/main had
  // no .webp files and copies it writes equal the master, so those two
  // are provably script artifacts. A same-stem .jpeg may be a pre-existing
  // unreferenced file (Phase C's scope — e.g. varsity-yellow's reference
  // render), so it is only ever warned about, never deleted here.
  if (webpPath !== servedPath && existsSync(webpPath)) {
    if (!DRY_RUN) rmSync(webpPath);
    removedStale = true;
    removals += 1;
  }
  if (copyPath !== servedPath && existsSync(copyPath) && readFileSync(copyPath).equals(master)) {
    if (!DRY_RUN) rmSync(copyPath);
    removedStale = true;
    removals += 1;
  }
  if (jpegPath !== servedPath && existsSync(jpegPath)) {
    console.log(`  warning: leaving ${jpegPath} in place (not deleting possible pre-existing file)`);
  }

  totalMasterBytes += master.length;
  totalServedBytes += servedBytes.length;
  rows.push({
    src: servedSrc,
    masterBytes: master.length,
    servedBytes: servedBytes.length,
    native: `${meta.width}x${meta.height}`,
    servedDims: `${servedMeta.width}x${servedMeta.height}`,
    format: meta.format,
    mode: serveCopy ? "copy-original" : picked.label,
    // For copies the served bytes have zero damage by definition; the
    // informative number is the best LOSSy damage that still failed.
    damageDb: serveCopy ? bestLossyDamageDb : picked.damageDb,
    losslessBytes: losslessBuf.length,
    resizePathDb,
    changed: changed || removedStale,
  });
}

const fmt = (n) => String(n).padStart(9);
const dbText = (n) => (Number.isFinite(n) ? n.toFixed(3) : "inf");
console.log(
  `${"served src".padEnd(44)} ${"master".padStart(9)} ${"served".padStart(9)}  served dims        fmt   mode           damage  resizePath(info)`,
);
for (const row of rows) {
  console.log(
    `${row.src.padEnd(44)} ${fmt(row.masterBytes)} ${fmt(row.servedBytes)}  ${row.servedDims}`.padEnd(79) +
      ` ${row.format.padEnd(5)} ${row.mode.padEnd(14)} ${dbText(row.damageDb).padStart(6)}  ${dbText(row.resizePathDb).padStart(6)}${row.changed ? "" : " (unchanged)"}`,
  );
}
const copies = rows.filter((row) => row.mode === "copy-original");
console.log(
  `\n${rows.length} files: master ${totalMasterBytes} B -> served ${totalServedBytes} B` +
    (DRY_RUN
      ? " (dry-run, nothing written)"
      : ` (${rewrites} written, ${removals} stale removed)`),
);
if (copies.length > 0) {
  console.log(
    `COPY-ORIGINAL (smallest passing candidate not smaller than master; ` +
      `best lossy damage shown, lossless not smaller either): ` +
      copies.map((row) => `${row.src} (best lossy ${dbText(row.damageDb)} dB, lossless ${row.losslessBytes}B)`).join(", "),
  );
}
