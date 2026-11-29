import { describe, expect, it } from "vitest";

import { parseOcrFormData, readImageDimensions } from "@/lib/ocr/form";

function jpegFile(name: string, bytes: Uint8Array): File {
  return new File([bytes as unknown as BlobPart], name, { type: "image/jpeg" });
}

function pngFile(name: string, bytes: Uint8Array): File {
  return new File([bytes as unknown as BlobPart], name, { type: "image/png" });
}

/** Minimal PNG: signature + 13-byte IHDR declaring the requested dimensions. */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  bytes.set([(width >>> 24) & 255, (width >>> 16) & 255, (width >>> 8) & 255, width & 255], 16);
  bytes.set([(height >>> 24) & 255, (height >>> 16) & 255, (height >>> 8) & 255, height & 255], 20);
  bytes[24] = 8; // bit depth
  bytes[25] = 2; // truecolour
  return bytes;
}

/** Minimal baseline/progressive JPEG: SOI + SOF segment declaring dimensions. */
function jpegHeader(width: number, height: number, sof = 0xc0): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, sof, 0x00, 0x07, 0x08,
    (height >>> 8) & 255, height & 255,
    (width >>> 8) & 255, width & 255,
  ]);
}

function baseForm(extra?: (form: FormData) => void): FormData {
  const form = new FormData();
  form.set("sessionId", "s1");
  form.set("matchNo", "1");
  extra?.(form);
  return form;
}

describe("parseOcrFormData", () => {
  it("happy path: 2 jpegs decode back to the original bytes", async () => {
    const a = jpegHeader(1, 1);
    const b = jpegHeader(2, 2);
    const form = baseForm((f) => {
      f.append("images", jpegFile("a.jpg", a));
      f.append("images", jpegFile("b.jpg", b));
    });

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sessionId).toBe("s1");
    expect(result.matchNo).toBe(1);
    expect(result.images).toHaveLength(2);
    expect(result.images[0]?.mimeType).toBe("image/jpeg");
    expect(Buffer.from(result.images[0]?.dataBase64 ?? "", "base64")).toEqual(
      Buffer.from(a),
    );
    expect(Buffer.from(result.images[1]?.dataBase64 ?? "", "base64")).toEqual(
      Buffer.from(b),
    );
  });

  it("missing sessionId → BAD_REQUEST", async () => {
    const form = new FormData();
    form.set("matchNo", "1");
    form.append("images", jpegFile("a.jpg", new Uint8Array([1])));

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/sessionId/i);
  });

  it('matchNo "abc" → BAD_REQUEST', async () => {
    const form = baseForm((f) => {
      f.set("matchNo", "abc");
      f.append("images", jpegFile("a.jpg", new Uint8Array([1])));
    });

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/matchNo/i);
  });

  it("0 images → BAD_REQUEST", async () => {
    const result = await parseOcrFormData(baseForm());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/at least 1 image/i);
  });

  it("15 images → BAD_REQUEST", async () => {
    const form = baseForm((f) => {
      for (let i = 0; i < 15; i++) {
        f.append("images", jpegFile(`s${i}.jpg`, new Uint8Array([i])));
      }
    });

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/15.*max 14/i);
  });

  it("wrong mime (image/webp) → BAD_REQUEST", async () => {
    const form = baseForm((f) => {
      f.append(
        "images",
        new File([new Uint8Array([1, 2])], "a.webp", { type: "image/webp" }),
      );
    });

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/image\/webp/i);
  });

  it("empty file → BAD_REQUEST", async () => {
    const form = baseForm((f) => {
      f.append("images", jpegFile("empty.jpg", new Uint8Array(0)));
    });

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/empty/i);
  });

  it("6MB file → BAD_REQUEST", async () => {
    const form = baseForm((f) => {
      f.append(
        "images",
        jpegFile("big.jpg", new Uint8Array(6 * 1024 * 1024)),
      );
    });

    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/max 5MB/i);
  });
});

describe("parseOcrFormData — pixel dimension backstop (Phase C C3)", () => {
  it("4001×1000 PNG header → 400 BAD_REQUEST with a dimension message", async () => {
    const form = baseForm((f) => {
      f.append("images", pngFile("wide.png", pngHeader(4001, 1000)));
    });
    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/4000.*(edge|limit)/i);
  });

  it("1000×5000 JPEG header → BAD_REQUEST", async () => {
    const form = baseForm((f) => {
      f.append("images", jpegFile("tall.jpg", jpegHeader(1000, 5000)));
    });
    const result = await parseOcrFormData(form);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/4000.*(edge|limit)/i);
  });

  it("1080×1920 PNG and JPEG headers pass", async () => {
    const form = baseForm((f) => {
      f.append("images", pngFile("p.png", pngHeader(1080, 1920)));
      f.append("images", jpegFile("j.jpg", jpegHeader(1080, 1920)));
    });
    const result = await parseOcrFormData(form);
    expect(result.ok).toBe(true);
  });

  it("exactly 4000px on either edge is allowed", () => {
    expect(readImageDimensions(pngHeader(4000, 4000), "image/png")).toEqual({
      width: 4000,
      height: 4000,
    });
    expect(readImageDimensions(jpegHeader(4000, 1), "image/jpeg")).toEqual({
      width: 4000,
      height: 1,
    });
  });

  it("truncated PNG/JPEG headers fail closed (never throw)", async () => {
    const truncatedPng = pngHeader(1, 1).subarray(0, 20);
    const truncatedJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00]);
    expect(readImageDimensions(truncatedPng, "image/png")).toBeNull();
    expect(readImageDimensions(truncatedJpeg, "image/jpeg")).toBeNull();

    const form = baseForm((f) => {
      f.append("images", pngFile("short.png", truncatedPng));
    });
    const result = await parseOcrFormData(form);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("BAD_REQUEST");
    expect(result.error.message).toMatch(/dimension/i);
  });

  it("zero-dimension and non-image headers fail closed", () => {
    expect(readImageDimensions(pngHeader(0, 0), "image/png")).toBeNull();
    expect(readImageDimensions(jpegHeader(0, 10), "image/jpeg")).toBeNull();
    expect(readImageDimensions(new Uint8Array([1, 2, 3]), "image/png")).toBeNull();
    expect(readImageDimensions(pngHeader(1, 1), "image/webp")).toBeNull();
  });

  it("progressive JPEG (SOF2) with 0xFF fill bytes decodes dimensions", () => {
    // SOI + two fill 0xFF bytes + SOF2 + precision + height + width.
    const bytes = new Uint8Array([
      0xff, 0xd8, 0xff, 0xff, 0xff, 0xc2, 0x00, 0x07, 0x08,
      0x07, 0x80, // 1920
      0x04, 0x38, // 1080
    ]);
    expect(readImageDimensions(bytes, "image/jpeg")).toEqual({
      width: 1080,
      height: 1920,
    });
  });
});
