import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_IMAGE_BYTES } from "@/lib/ocr/form";
import {
  FIXTURE_FILES,
  MAX_IMAGE_BYTES as SCRIPT_MAX_IMAGE_BYTES,
  generateQaFixtures,
} from "../scripts/qa-fixtures.mjs";

/**
 * Smoke test for scripts/qa-fixtures.mjs (the fixture generator behind
 * docs/QA/ocr-failure-paths.md): every fixture kind is produced, the corrupt
 * file really does not decode, the oversized file really exceeds the upload
 * cap, the valid files carry the right magic bytes, and a rerun is
 * byte-identical on this machine. Generated into a fresh temp dir.
 */

let outDir: string;
let hashesFirstRun: Map<string, string>;

async function hashDir(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const file of (await readdir(dir)).sort()) {
    const body = await readFile(join(dir, file));
    out.set(file, createHash("sha256").update(body).digest("hex"));
  }
  return out;
}

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), "scrimly-qa-fixtures-test-"));
  await generateQaFixtures(outDir);
  hashesFirstRun = await hashDir(outDir);
});

afterAll(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(outDir, { recursive: true, force: true });
});

describe("qa-fixtures generator", () => {
  it("produces exactly the manifest files inside the temp dir", async () => {
    const files = (await readdir(outDir)).sort();
    expect(files).toEqual(FIXTURE_FILES.map((f) => f.file).sort());
  });

  it("corrupt.jpg is not a decodable image", async () => {
    const body = await readFile(join(outDir, "corrupt.jpg"));
    // JPEG magic up front (so it reaches the decoder), truncated after that.
    expect(body.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    await expect(sharp(body).metadata()).rejects.toThrow();
  });

  it("oversized.jpg exceeds MAX_IMAGE_BYTES with JPEG magic", async () => {
    // Drift guard: the script mirrors the cap from lib/ocr/form.ts.
    expect(SCRIPT_MAX_IMAGE_BYTES).toBe(MAX_IMAGE_BYTES);
    const body = await readFile(join(outDir, "oversized.jpg"));
    expect(body.length).toBeGreaterThan(MAX_IMAGE_BYTES);
    expect(body.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  });

  it("wrong-type.txt is not an image", async () => {
    const body = await readFile(join(outDir, "wrong-type.txt"));
    expect(body.subarray(0, 2)).not.toEqual(Buffer.from([0xff, 0xd8]));
    expect(body.subarray(0, 4)).not.toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
  });

  it("valid fixtures carry correct magic bytes and decode", async () => {
    const jpg = await readFile(join(outDir, "valid-match-1.jpg"));
    expect(jpg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect((await sharp(jpg).metadata()).format).toBe("jpeg");

    const png = await readFile(join(outDir, "valid-match-2.png"));
    expect(png.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect((await sharp(png).metadata()).format).toBe("png");
  });

  it("rerun is byte-identical (deterministic, safe to rerun)", async () => {
    await generateQaFixtures(outDir);
    expect(await hashDir(outDir)).toEqual(hashesFirstRun);
  });
});
