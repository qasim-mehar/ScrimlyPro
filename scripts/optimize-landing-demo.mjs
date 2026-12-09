// LP-3 landing demo art diet: re-encode the three ResultsShowcase poster
// masters (design-sources/landing-demo/, committed, never served) to
// capped-width WebP under public/landing/demo/.
//
//   node scripts/optimize-landing-demo.mjs [--dry-run]
//
// Mirrors scripts/optimize-template-art.mjs at landing scale: referenced
// masters are listed explicitly below (the landing data module
// lib/landing/results-showcase.ts is the consumer-side source of truth;
// tests/landing-results-showcase.test.ts pins the two together), served
// files are written only when bytes change, and the served set is recorded
// in scripts/optimize-landing-demo-manifest.json. PNG/JPEG masters are
// NEVER copied into public/ — the only served format is WebP.
//
// Served size is 800px wide (2x of the ~400px center-poster display size).
// Quality 80 measured 50-56 KB per poster at encode time; the script fails
// loudly if any served file exceeds the 120 KB landing gate so a future
// re-encode cannot silently ship oversized art into public/.
//
// sharp is a direct devDependency, pinned EXACTLY (0.35.6): encoder bytes
// are version-dependent, so a fresh `npm ci` must reproduce the committed
// artifacts byte-for-byte.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MANIFEST_PATH = join(ROOT, "scripts/optimize-landing-demo-manifest.json");
const WIDTH = 800;
const MAX_SERVED_BYTES = 120 * 1024;

const isDryRunArg = (arg) =>
  arg === "--dry-run" || arg === "--dryrun" || arg.startsWith("--dry-run=");
const ARGS = process.argv.slice(2);
const DRY_RUN = ARGS.some(
  (arg) => isDryRunArg(arg) && arg !== "--dry-run=false",
);
if (ARGS.some((arg) => !isDryRunArg(arg))) {
  console.error(
    "optimize-landing-demo: usage: node scripts/optimize-landing-demo.mjs [--dry-run]",
  );
  process.exit(1);
}

let sharp;
try {
  sharp = (await import("sharp")).default;
} catch {
  console.error(
    "optimize-landing-demo: `sharp` is not installed (it is a devDependency); " +
      "run `npm install` first.",
  );
  process.exit(1);
}

/** Master -> served pairs for the ResultsShowcase fan. */
const FILES = [
  {
    master: "design-sources/landing-demo/announcement-team-participation.png",
    output: "public/landing/demo/announcement-team-participation.webp",
    src: "/landing/demo/announcement-team-participation.webp",
    quality: 80,
  },
  {
    master: "design-sources/landing-demo/standings-overall-rankings.png",
    output: "public/landing/demo/standings-overall-rankings.webp",
    src: "/landing/demo/standings-overall-rankings.webp",
    quality: 80,
  },
  {
    master: "design-sources/landing-demo/mvp-top-list.png",
    output: "public/landing/demo/mvp-top-list.webp",
    src: "/landing/demo/mvp-top-list.webp",
    quality: 80,
  },
];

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

const rows = [];
const manifestEntries = [];
let totalMasterBytes = 0;
let totalServedBytes = 0;
let rewrites = 0;

for (const file of FILES) {
  const masterPath = join(ROOT, file.master);
  if (!existsSync(masterPath)) {
    console.error(
      `optimize-landing-demo: master not found: ${file.master} (looked in design-sources/landing-demo)`,
    );
    process.exit(1);
  }
  const master = readFileSync(masterPath);
  const meta = await sharp(master).metadata();
  if (!meta.width || !meta.height) {
    console.error(`optimize-landing-demo: cannot read dimensions of ${file.master}`);
    process.exit(1);
  }
  const outWidth = Math.min(WIDTH, meta.width);
  const outHeight = Math.round((outWidth * meta.height) / meta.width);
  const buf = await sharp(master)
    .resize(outWidth, outHeight)
    .webp({ quality: file.quality })
    .toBuffer();

  if (buf.length > MAX_SERVED_BYTES) {
    console.error(
      `optimize-landing-demo: ${file.output} is ${buf.length} B, over the ` +
        `${MAX_SERVED_BYTES} B served-size gate — refusing to write oversized art into public/`,
    );
    process.exit(1);
  }

  const changed = writeIfChanged(join(ROOT, file.output), buf);
  if (changed) rewrites += 1;

  totalMasterBytes += master.length;
  totalServedBytes += buf.length;
  manifestEntries.push({
    src: file.src,
    path: file.output,
    master: file.master,
    width: outWidth,
    height: outHeight,
    quality: file.quality,
    bytes: buf.length,
  });
  rows.push({
    src: file.src,
    masterBytes: master.length,
    servedBytes: buf.length,
    servedDims: `${outWidth}x${outHeight}`,
    quality: file.quality,
    changed,
  });
}

manifestEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const manifestText = `${JSON.stringify({ version: 1, files: manifestEntries }, null, 2)}\n`;
const manifestChanged = writeIfChanged(MANIFEST_PATH, manifestText);

const fmt = (n) => String(n).padStart(9);
console.log(
  `${"served src".padEnd(50)} ${"master".padStart(9)} ${"served".padStart(9)}  served dims   quality`,
);
for (const row of rows) {
  console.log(
    `${row.src.padEnd(50)} ${fmt(row.masterBytes)} ${fmt(row.servedBytes)}  ${row.servedDims}`.padEnd(84) +
      ` ${row.quality}${row.changed ? "" : " (unchanged)"}`,
  );
}
console.log(
  `\n${rows.length} files: master ${totalMasterBytes} B -> served ${totalServedBytes} B` +
    (DRY_RUN
      ? " (dry-run, nothing written)"
      : ` (${rewrites} written, manifest ${manifestChanged ? "updated" : "unchanged"})`),
);
