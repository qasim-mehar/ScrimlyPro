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
// verified pixel-identically). Every candidate is encoded from those
// same served-size pixels and compared at the 1080px compare width
// against the lossless served-size output brought to 1080 from the same
// decode, so resize aliasing cancels out of the measurement. The
// reference is built from the DECODED lossless bytes: resizing the
// pre-encode raw buffer vs a decoded WebP takes different libvips
// paths (a measured 41-45 dB noise floor) and would contaminate the
// reading. The resize-path difference (direct native->1080 vs via the
// served size) is printed as an informational column (`resizePath`),
// never a gate.
//
// Stricter local check (owner follow-up): for art at most 1080px wide
// natively OR with baked-in labels, a candidate must ALSO keep its
// p99.9 absolute error at/below ART_LOCAL_P999_MAX — a pass is not
// decided by flat-colour averages alone while baked glyphs ring.
// Baked-label scope is extracted from aesthetics.ts config flags
// (labelsBakedIn / variantLabelsBakedIn / ranksBakedIn /
// subtitleBakedIn) per skin, with the variant derived from the file
// stem (overall/standings->standings, mvp, announcement — verified
// against the config for every current file; the test suite pins the
// manifest's per-file flags against the real config).
//
// Candidates: WebP q90/q95/q98 + lossless, plus resized-JPEG
// q90/q95/q98 for JPEG-format masters. The SMALLEST passing candidate
// wins (lossless included in the pool); when it is not smaller than
// the master, master bytes are served as-is (owner D1 rule). The
// printed `served` src is the exact string aesthetics.ts must use.
//
// Cleanup is manifest-only: this script records every file it serves
// in scripts/optimize-template-art-manifest.json, and a later run
// deletes ONLY paths recorded there that are no longer served
// (validated to public/templates/ in planManifestDeletions). It never
// guesses: a same-stem file absent from the manifest (e.g. a
// pre-existing unreferenced reference render — Phase C's scope) is
// warned about and left in place. Idempotent: served files are only
// rewritten when bytes change, and the manifest is rewritten only
// when its content changes, so a second run reports no changes.
//
// sharp is a direct devDependency, pinned EXACTLY (owner decision):
// encoder bytes are version-dependent, so the script must not ride
// Next's transitive copy — a fresh `npm ci` has to reproduce the
// committed artifacts byte-for-byte.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MANIFEST_PATH = join(ROOT, "scripts/optimize-template-art-manifest.json");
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
  ART_PER_FILE_EXCEPTIONS,
  ART_QUALITY_LADDER,
  artNeedsLocalCheck,
  artOutputHeight,
  artOutputWidth,
  artPerFileException,
  damageMetrics,
  pickSmallestPassing,
  planManifestDeletions,
} = await import("../lib/graphics/art-quality.ts");

/** Referenced `/templates/<id>/<base>.<ext>` srcs, in registration order. */
function referencedSrcs(text) {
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
 * Baked-label variants per skin, extracted from each TemplateConfig
 * block in aesthetics.ts. Conservative over-approximation is intended
 * (err toward applying the local check): template `labelsBakedIn`
 * applies unless variantLabelsBakedIn overrides that variant;
 * ranksBakedIn bakes the standings ranks; a standalone
 * `subtitleBakedIn: true` is attributed to announcement (the mvp-spec
 * occurrence rides on blocks whose template flag already covers mvp).
 * The test suite pins the resulting flags against the real config.
 */
function bakedVariantsBySkin(text) {
  const starts = [...text.matchAll(/\nconst (\w+): TemplateConfig = \{/g)].map(
    (m) => m.index + 1,
  );
  starts.push(text.length);
  const bySkin = new Map();
  const variantMap = (block, key) => {
    const m = new RegExp(`${key}: \\{([^}]*)\\}`).exec(block);
    const map = {};
    if (m) {
      for (const e of m[1].matchAll(/(\w+): (true|false)/g)) map[e[1]] = e[2] === "true";
    }
    return map;
  };
  for (let i = 0; i + 1 < starts.length; i++) {
    const block = text.slice(starts[i], starts[i + 1]);
    const id = /id: "([^"]+)"/.exec(block)?.[1];
    if (!id) continue;
    const templateFlag = /(?:^|[^A-Za-z])labelsBakedIn: true/.test(block);
    const variantLabels = variantMap(block, "variantLabelsBakedIn");
    const subtitleMap = variantMap(block, "subtitleBakedIn");
    const standaloneSubtitle = /(?:^|[^A-Za-z])subtitleBakedIn: true/.test(block);
    const ranks = /ranksBakedIn: true/.test(block);
    const baked = new Set();
    for (const variant of ["standings", "mvp", "announcement"]) {
      let isBaked = variant in variantLabels ? variantLabels[variant] : templateFlag;
      if (variant === "standings" && (ranks || subtitleMap["standings"] === true)) isBaked = true;
      if (variant === "announcement" && (subtitleMap[variant] === true || standaloneSubtitle)) isBaked = true;
      if (variant === "mvp" && subtitleMap[variant] === true) isBaked = true;
      if (isBaked) baked.add(variant);
    }
    bySkin.set(id, baked);
  }
  return bySkin;
}

/** Variant from the served file stem (verified against the config for all current files). */
function variantForStem(stem) {
  if (stem.includes("mvp")) return "mvp";
  if (stem.includes("announcement")) return "announcement";
  return "standings";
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

// Damage metrics (PSNR + p99.9 + max) live in lib/graphics/art-quality.ts
// (damageMetrics) so the percentile semantics are unit-tested there.

/** Write `bytes` to `path` only when they differ (atomic tmp+rename). */
function writeIfChanged(path, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (existsSync(path) && readFileSync(path).equals(buf)) return false;
  if (!DRY_RUN) {
    mkdirSync(dirname(path), { recursive: true });
    const tmpPath = `${path}.tmp-${process.pid}`;
    writeFileSync(tmpPath, buf);
    renameSync(tmpPath, path);
  }
  return true;
}

/** Previous run's served paths from the manifest (never guessed). */
function previousManifestFiles() {
  if (!existsSync(MANIFEST_PATH)) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  } catch {
    console.error("optimize-template-art: manifest is not valid JSON — refusing to guess cleanup");
    process.exit(1);
  }
  if (!parsed || !Array.isArray(parsed.files)) {
    console.error("optimize-template-art: manifest has no files array — refusing to guess cleanup");
    process.exit(1);
  }
  for (const entry of parsed.files) {
    if (!entry || typeof entry !== "object" || typeof entry.path !== "string") {
      console.error(
        "optimize-template-art: manifest entry without a string path — refusing to guess cleanup",
      );
      process.exit(1);
    }
  }
  return parsed.files.map((f) => f.path);
}

const aestheticsText = readFileSync(join(ROOT, "lib/graphics/aesthetics.ts"), "utf8");
const bakedBySkin = bakedVariantsBySkin(aestheticsText);
const prevManifestPaths = previousManifestFiles();

const rows = [];
const manifestEntries = [];
const exceptionsMatched = new Set();
let totalMasterBytes = 0;
let totalServedBytes = 0;
let rewrites = 0;

for (const src of referencedSrcs(aestheticsText)) {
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
  const variant = variantForStem(stem);
  const localCheck = artNeedsLocalCheck(meta.width, bakedBySkin.get(id)?.has(variant) ?? false);

  // Decode ONCE, fully. Everything below derives from this decode:
  // candidates are encoded from the served-size pixels, the damage
  // reference is the decoded lossless served-size output, and both
  // sides are brought to the compare width from these same pixels.
  const nativeRawInput = { raw: { width: meta.width, height: meta.height, channels: 4 } };
  const nativeRaw = await sharp(master).ensureAlpha().raw().toBuffer();
  const targetRaw =
    outWidth === meta.width
      ? nativeRaw
      : await sharp(nativeRaw, nativeRawInput).resize(outWidth, outHeight).raw().toBuffer();
  const targetInput = { raw: { width: outWidth, height: outHeight, channels: 4 } };

  // The damage reference is the DECODED lossless output brought to the
  // compare width — the same decode+resize path every candidate takes.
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
  const resizePathDb = damageMetrics(direct1080, targetAtDirect1080).damageDb;

  const damageOf = async (candidate) => {
    const decoded = await sharp(candidate)
      .resize(ART_COMPARE_WIDTH, targetCompareHeight)
      .ensureAlpha()
      .raw()
      .toBuffer();
    return damageMetrics(target1080, decoded);
  };

  const attempts = [];
  for (const option of ART_QUALITY_LADDER) {
    if (option.kind !== "lossy") continue;
    const buf = await sharp(targetRaw, targetInput).webp({ quality: option.quality }).toBuffer();
    attempts.push({ label: `webq${option.quality}`, kind: "webp", bytes: buf.length, ...(await damageOf(buf)), buf });
  }
  if (meta.format === "jpeg") {
    for (const quality of ART_JPEG_CANDIDATE_QUALITIES) {
      const buf = await sharp(targetRaw, targetInput).jpeg({ quality }).toBuffer();
      attempts.push({ label: `jpegq${quality}`, kind: "jpeg", bytes: buf.length, ...(await damageOf(buf)), buf });
    }
  }
  // Lossless is a full pool member (damage vs itself = inf, p99.9 = 0):
  // the optimizer picks the smallest passing candidate overall.
  attempts.push({ label: "lossless", kind: "webp", bytes: losslessBuf.length, ...(await damageOf(losslessBuf)), buf: losslessBuf });

  let picked = pickSmallestPassing(attempts, { localCheck });
  if (!picked) throw new Error("internal: lossless candidate must always pass");

  // Named per-file exceptions (owner decision): force the pinned
  // candidate despite the floors, after verifying its measured
  // damage/p99.9 still match the pinned values. The floors themselves
  // are unchanged for every other file.
  const fileKey = `${id}/${stem}`;
  const exception = artPerFileException(fileKey);
  let modeLabel = picked.label;
  if (exception) {
    const forced = attempts.find((a) => a.label === `webq${exception.quality}`);
    if (!forced) {
      console.error(`optimize-template-art: exception ${fileKey} candidate webq${exception.quality} missing`);
      process.exit(1);
    }
    if (Math.abs(forced.damageDb - exception.damageDb) > 0.01 || forced.p999 !== exception.p999) {
      console.error(
        `optimize-template-art: exception ${fileKey} measured drift (damage ${forced.damageDb.toFixed(3)} vs pinned ${exception.damageDb}, p999 ${forced.p999} vs pinned ${exception.p999}) — refusing to serve unreviewed bytes`,
      );
      process.exit(1);
    }
    if (forced.bytes >= master.length) {
      console.error(`optimize-template-art: exception ${fileKey} candidate is not smaller than its master`);
      process.exit(1);
    }
    picked = forced;
    modeLabel = `exception-${forced.label}`;
    exceptionsMatched.add(fileKey);
    console.log(`  note: per-file exception ${fileKey} (${exception.reason})`);
  }
  const lossyAttempts = attempts.filter((a) => a.label !== "lossless");
  const bestLossy = lossyAttempts.reduce((a, b) => (b.damageDb > a.damageDb ? b : a), lossyAttempts[0]);

  // D1: chosen candidate not smaller than the master -> serve master bytes.
  const serveCopy = picked.bytes >= master.length;
  const servedBytes = serveCopy ? master : picked.buf;
  const servedMeta = await sharp(servedBytes).metadata();
  const servedPath = serveCopy ? copyPath : picked.kind === "jpeg" ? jpegPath : webpPath;
  const servedSrc = `/templates/${id}/${serveCopy ? masterFile : picked.kind === "jpeg" ? `${stem}.jpeg` : `${stem}.webp`}`;
  const servedRel = `public/templates/${id}/${serveCopy ? masterFile : picked.kind === "jpeg" ? `${stem}.jpeg` : `${stem}.webp`}`;

  const changed = writeIfChanged(servedPath, servedBytes);
  if (changed) rewrites += 1;

  // Warn (never delete) about same-stem files that are neither served
  // now nor recorded in the previous manifest.
  for (const candidatePath of new Set([webpPath, jpegPath, copyPath])) {
    if (candidatePath === servedPath || !existsSync(candidatePath)) continue;
    const rel = relative(ROOT, candidatePath);
    if (!prevManifestPaths.includes(rel)) {
      console.log(`  warning: leaving ${candidatePath} in place (not in previous manifest; not deleting)`);
    }
  }

  const report = serveCopy ? bestLossy : picked;
  totalMasterBytes += master.length;
  totalServedBytes += servedBytes.length;
  manifestEntries.push({
    src: servedSrc,
    path: servedRel,
    mode: serveCopy ? "copy-original" : modeLabel,
    bytes: servedBytes.length,
    localCheck,
  });
  rows.push({
    src: servedSrc,
    masterBytes: master.length,
    servedBytes: servedBytes.length,
    servedDims: `${servedMeta.width}x${servedMeta.height}`,
    format: meta.format,
    mode: serveCopy ? "copy-original" : modeLabel,
    damageDb: report.damageDb,
    p999: report.p999,
    max: report.max,
    resizePathDb,
    localCheck,
    losslessBytes: losslessBuf.length,
    changed,
  });
}

// Every named exception must have matched exactly one referenced file —
// a stale entry that matches nothing fails loudly instead of rotting.
for (const exception of ART_PER_FILE_EXCEPTIONS) {
  if (!exceptionsMatched.has(exception.file)) {
    console.error(
      `optimize-template-art: per-file exception ${exception.file} matched no referenced art — refusing (stale exception?)`,
    );
    process.exit(1);
  }
}

// Manifest-recorded cleanup: delete only paths the PREVIOUS run served
// that are no longer served. Nothing else is ever removed by this script.
const currentPaths = manifestEntries.map((e) => e.path);
const deletions = planManifestDeletions(prevManifestPaths, currentPaths);
let removedStale = 0;
for (const rel of deletions) {
  if (DRY_RUN) {
    console.log(`  would delete (in previous manifest, no longer served): ${rel}`);
    continue;
  }
  const abs = join(ROOT, rel);
  if (existsSync(abs) && statSync(abs).isFile()) {
    rmSync(abs);
    removedStale += 1;
  } else if (existsSync(abs)) {
    console.log(`  warning: manifest entry ${rel} is not a file — leaving in place`);
  }
}

// Record this run's served set (only on real runs; content-stable so a
// second run detects no change).
manifestEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const manifestText = `${JSON.stringify({ version: 1, files: manifestEntries }, null, 2)}\n`;
const manifestChanged = writeIfChanged(MANIFEST_PATH, manifestText);

const fmt = (n) => String(n).padStart(9);
const dbText = (n) => (Number.isFinite(n) ? n.toFixed(3) : "inf");
console.log(
  `${"served src".padEnd(44)} ${"master".padStart(9)} ${"served".padStart(9)}  served dims        fmt   mode           damage     p999  max  resizePath(info) local`,
);
for (const row of rows) {
  console.log(
    `${row.src.padEnd(44)} ${fmt(row.masterBytes)} ${fmt(row.servedBytes)}  ${row.servedDims}`.padEnd(81) +
      ` ${row.format.padEnd(5)} ${row.mode.padEnd(14)} ${dbText(row.damageDb).padStart(7)} ${String(row.p999).padStart(4)} ${String(row.max).padStart(4)}  ${dbText(row.resizePathDb).padStart(6)}  ${row.localCheck ? "yes" : "no"}${row.changed ? "" : " (unchanged)"}`,
  );
}
const copies = rows.filter((row) => row.mode === "copy-original");
console.log(
  `\n${rows.length} files: master ${totalMasterBytes} B -> served ${totalServedBytes} B` +
    (DRY_RUN
      ? ` (dry-run, nothing written; ${deletions.length} manifest deletions pending)`
      : ` (${rewrites} written, ${removedStale} manifest deletions, manifest ${manifestChanged ? "updated" : "unchanged"})`),
);
if (copies.length > 0) {
  console.log(
    `COPY-ORIGINAL (smallest passing candidate not smaller than master; ` +
      `best lossy damage shown, lossless not smaller either): ` +
      copies.map((row) => `${row.src} (best lossy ${dbText(row.damageDb)} dB p999=${row.p999}, lossless ${row.losslessBytes}B)`).join(", "),
  );
}
