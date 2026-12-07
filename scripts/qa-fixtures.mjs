// QA fixture generator for the OCR failure-path runbook
// (docs/QA/ocr-failure-paths.md). Run: node scripts/qa-fixtures.mjs [--out <dir>]
//
// Generates small, deterministic stand-in screenshots into a temp dir
// (default: <os.tmpdir()>/scrimlypro-qa-fixtures) so a human can force each
// UploadPanel failure path in a real browser:
//   corrupt.jpg          truncated JPEG bytes — cannot decode (prep-fail)
//   oversized.jpg        valid JPEG magic, padded past MAX_IMAGE_BYTES
//                        (lib/ocr/form.ts: 5 * 1024 * 1024) — client size gate
//   wrong-type.txt       plain text — client type gate
//   valid-match-1.jpg    small decodable result-like JPEG (happy-path prep)
//   valid-match-2.png    small decodable result-like PNG (happy-path prep)
//
// No new dependencies: uses the existing `sharp` package. Deterministic on
// a given machine/sharp version and safe to rerun (same filenames overwritten;
// valid-fixture bytes may differ across hosts — the SVG stand-ins rasterize
// the system sans-serif). Writes only inside the chosen out dir, and refuses
// the repo root / filesystem root as the out dir.
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import sharp from "sharp";

/** Mirror of lib/ocr/form.ts MAX_IMAGE_BYTES (plain ESM cannot import TS). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const FIXTURE_FILES = [
  { file: "corrupt.jpg", kind: "corrupt", purpose: "Truncated JPEG — browser cannot decode it (prep-fail path)" },
  { file: "oversized.jpg", kind: "oversized", purpose: `JPEG magic padded past MAX_IMAGE_BYTES (${MAX_IMAGE_BYTES}) (client size gate)` },
  { file: "wrong-type.txt", kind: "wrong-type", purpose: "Plain text file — client JPEG/PNG type gate" },
  { file: "valid-match-1.jpg", kind: "valid", purpose: "Small decodable result-like JPEG (prep succeeds)" },
  { file: "valid-match-2.png", kind: "valid", purpose: "Small decodable result-like PNG (prep succeeds)" },
];

/** Deterministic result-like stand-in: dark panel with ranked bars. */
function resultLikeSvg(label) {
  const rows = Array.from({ length: 5 }, (_, i) => {
    const y = 120 + i * 56;
    const w = 420 - i * 40;
    return `<rect x="40" y="${y}" width="${w}" height="36" rx="6" fill="#2a2f3a"/><text x="52" y="${y + 25}" font-family="sans-serif" font-size="20" fill="#e8eaf0">Team ${i + 1}</text>`;
  }).join("");
  return Buffer.from(
    `<svg width="480" height="440" xmlns="http://www.w3.org/2000/svg">` +
      `<rect width="480" height="440" fill="#12151c"/>` +
      `<text x="40" y="64" font-family="sans-serif" font-size="28" font-weight="bold" fill="#f5c542">${label}</text>` +
      rows +
      `</svg>`,
  );
}

async function buildCorruptJpeg() {
  // SOI + a dangling APP0 header, then EOF mid-segment: starts like a JPEG,
  // decodes like nothing. Deterministic bytes.
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43,
    0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05,
  ]);
}

async function buildValidJpeg() {
  return sharp(resultLikeSvg("RESULTS")).jpeg({ quality: 85 }).toBuffer();
}

export async function generateQaFixtures(outDir) {
  await mkdir(outDir, { recursive: true });

  const validJpeg = await buildValidJpeg();
  const validPng = await sharp(resultLikeSvg("RESULTS")).png().toBuffer();

  // Oversized: a real (decodable-prefix) JPEG padded with NUL bytes to just
  // past the per-image cap. The client size gate reads File.size before any
  // decode, which is exactly the path this fixture exists to trigger.
  const oversized = Buffer.alloc(MAX_IMAGE_BYTES + 1024);
  validJpeg.copy(oversized);

  const contents = {
    "corrupt.jpg": await buildCorruptJpeg(),
    "oversized.jpg": oversized,
    "wrong-type.txt": Buffer.from(
      "This is not an image. The upload type gate should reject it.\n",
    ),
    "valid-match-1.jpg": validJpeg,
    "valid-match-2.png": validPng,
  };

  const written = [];
  for (const { file, kind, purpose } of FIXTURE_FILES) {
    const body = contents[file];
    await writeFile(join(outDir, file), body);
    written.push({ file, kind, purpose, bytes: body.length });
  }
  return written;
}

function parseOutDir(argv) {
  let outDir = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      if (!argv[i + 1]) throw new Error("--out requires a directory argument");
      outDir = argv[++i];
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
      if (!outDir) throw new Error("--out requires a directory argument");
    } else {
      throw new Error(`Unknown argument: ${arg} (expected --out <dir>)`);
    }
  }
  const resolved = resolve(outDir ?? join(tmpdir(), "scrimlypro-qa-fixtures"));
  // Refuse to write fixtures over a working tree or filesystem root: the
  // generator overwrites its five fixed filenames without prompting.
  if (resolved === resolve(process.cwd()) || resolved === resolve("/")) {
    throw new Error(
      `Refusing to use ${resolved} as --out (working tree / filesystem root); pick a temp dir.`,
    );
  }
  return resolved;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const outDir = parseOutDir(process.argv.slice(2));
  const written = await generateQaFixtures(outDir);
  console.log(`QA fixtures written to ${outDir}`);
  for (const { file, bytes, purpose } of written) {
    console.log(`  ${file} (${bytes} bytes) — ${purpose}`);
  }
}
