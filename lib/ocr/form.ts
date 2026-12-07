import type { ImageInput } from "@/lib/gemini/client";

/**
 * Multipart payload limits for POST /api/ocr (PRD §F2 + R10).
 * The client downscales before upload; the route re-enforces the caps.
 */
export const MIN_IMAGES = 1;
export const MAX_IMAGES = 14;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5MB per image
/** Total across all images — the client mirrors this before uploading. */
export const TOTAL_PAYLOAD_BYTES = 20 * 1024 * 1024; // 20MB total
/** Phase C: decoded header dimensions may not exceed this on either edge. */
export const MAX_IMAGE_EDGE = 4000;
const ALLOWED_MIME_TYPES = ["image/jpeg", "image/png"] as const;

export type OcrFormError = { code: "BAD_REQUEST"; message: string };

export type ParsedOcrForm = {
  sessionId: string;
  matchNo: number;
  images: ImageInput[];
  /**
   * Opt-in consensus double-read. Only an explicit truthy field value
   * ("1" / "true" / "on") enables it — missing or anything else is OFF,
   * exactly today's single-read behaviour.
   */
  consensus: boolean;
};

type ParseResult =
  | { ok: true; sessionId: string; matchNo: number; images: ImageInput[]; consensus: boolean }
  | { ok: false; error: OcrFormError };

function fail(message: string): ParseResult {
  return { ok: false, error: { code: "BAD_REQUEST", message } };
}

/* ------------------------------------------------------------------ */
/* Phase C — pure byte-header dimension backstop (zero dependencies).  */
/* ------------------------------------------------------------------ */

export type ImageDimensions = { width: number; height: number };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
/** SOF0–SOF3, SOF5–SOF7, SOF9–SOF11, SOF13–SOF15 (no DHT/JPG/DAC). */
const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function u16be(b: Uint8Array, offset: number): number {
  return (b[offset] ?? 0) * 256 + (b[offset + 1] ?? 0);
}

function u32be(b: Uint8Array, offset: number): number {
  return (
    (b[offset] ?? 0) * 2 ** 24 +
    (b[offset + 1] ?? 0) * 2 ** 16 +
    (b[offset + 2] ?? 0) * 256 +
    (b[offset + 3] ?? 0)
  );
}

function pngDimensions(bytes: Uint8Array): ImageDimensions | null {
  // 8-byte signature + 4-byte length + "IHDR" + 8-byte width/height.
  if (bytes.length < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  if (u32be(bytes, 8) !== 13) return null; // IHDR payload is always 13 bytes
  if (
    bytes[12] !== 0x49 || // I
    bytes[13] !== 0x48 || // H
    bytes[14] !== 0x44 || // D
    bytes[15] !== 0x52 // R
  ) {
    return null;
  }
  const width = u32be(bytes, 16);
  const height = u32be(bytes, 20);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function jpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2; // skip SOI
  while (i < bytes.length) {
    while (i < bytes.length && bytes[i] === 0xff) i++; // fill 0xFF bytes
    if (i >= bytes.length) return null;
    const marker = bytes[i++]!;
    if (marker === 0x00) return null; // stuffed byte outside entropy data
    if (marker === 0x01 || marker === 0xd8) continue; // standalone markers
    if (marker === 0xd9 || marker === 0xda) return null; // EOI/SOS, no SOF
    if (i + 2 > bytes.length) return null; // truncated segment length
    const length = u16be(bytes, i);
    if (length < 2 || i + length > bytes.length) return null; // truncated body
    if (SOF_MARKERS.has(marker)) {
      // precision(1) + height(2) + width(2) must be present in the segment.
      if (length < 7) return null;
      const height = u16be(bytes, i + 3);
      const width = u16be(bytes, i + 5);
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }
    i += length; // skip variable-length segment payload
  }
  return null; // no SOF before EOF — fail closed
}

/**
 * Decode ONLY the header dimensions. Returns null for truncated, corrupt,
 * non-PNG/JPEG, or zero-dimension buffers — callers must reject, never throw.
 */
export function readImageDimensions(
  bytes: Uint8Array,
  mimeType: string,
): ImageDimensions | null {
  if (mimeType === "image/png") return pngDimensions(bytes);
  if (mimeType === "image/jpeg") return jpegDimensions(bytes);
  return null;
}

/**
 * Parse + validate the multipart upload payload. Pure apart from reading
 * the File bytes (base64 for the Gemini inlineData parts).
 *
 * Raw image bytes are converted to base64 transiently for the model call —
 * they are never written to disk or the DB (see lib/ocr/ingest.ts).
 */
export async function parseOcrFormData(form: FormData): Promise<ParseResult> {
  const sessionRaw = form.get("sessionId");
  const sessionId =
    typeof sessionRaw === "string" ? sessionRaw.trim() : "";
  if (!sessionId) {
    return fail("sessionId is required (non-empty string).");
  }

  const matchRaw = form.get("matchNo");
  const matchText = typeof matchRaw === "string" ? matchRaw.trim() : "";
  if (!matchText || !/^-?\d+$/.test(matchText)) {
    return fail(
      `matchNo must be an integer string (got ${typeof matchRaw === "string" ? `"${matchText}"` : "no matchNo"}).`,
    );
  }
  const matchNo = Number(matchText);
  if (!Number.isSafeInteger(matchNo)) {
    return fail(`matchNo must be an integer string (got "${matchText}").`);
  }

  const entries = form.getAll("images");
  if (entries.length < MIN_IMAGES) {
    return fail("Upload at least 1 image (field name \"images\").");
  }
  if (entries.length > MAX_IMAGES) {
    return fail(
      `Too many images: got ${entries.length} (max ${MAX_IMAGES}).`,
    );
  }

  const images: ImageInput[] = [];
  let totalBytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry instanceof File) totalBytes += entry.size;
  }
  if (totalBytes > TOTAL_PAYLOAD_BYTES) {
    return fail(
      `Total upload ${(totalBytes / 1024 / 1024).toFixed(1)}MB exceeds 20MB — re-capture fewer/smaller screenshots.`,
    );
  }

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const label = `image ${i + 1}`;
    if (!(entry instanceof File)) {
      return fail(`${label}: expected a file upload, got text.`);
    }
    if (!ALLOWED_MIME_TYPES.includes(entry.type as (typeof ALLOWED_MIME_TYPES)[number])) {
      return fail(
        `${label}: unsupported type "${entry.type || "unknown"}" (expected image/jpeg or image/png).`,
      );
    }
    if (entry.size <= 0) {
      return fail(`${label} ("${entry.name}"): file is empty.`);
    }
    if (entry.size > MAX_IMAGE_BYTES) {
      return fail(
        `${label} ("${entry.name}"): file is ${(entry.size / 1024 / 1024).toFixed(1)}MB (max 5MB).`,
      );
    }
    const bytes = new Uint8Array(await entry.arrayBuffer());
    // Fail-closed header backstop: malformed/truncated images and anything
    // wider or taller than 4000px are rejected before any queue memory or
    // model tokens are spent (Phase C C3).
    const dimensions = readImageDimensions(bytes, entry.type);
    if (!dimensions) {
      return fail(
        `${label} ("${entry.name}"): invalid image header — can't read dimensions (expected PNG or JPEG).`,
      );
    }
    if (
      dimensions.width > MAX_IMAGE_EDGE ||
      dimensions.height > MAX_IMAGE_EDGE
    ) {
      return fail(
        `${label} ("${entry.name}"): ${dimensions.width}×${dimensions.height} exceeds the ${MAX_IMAGE_EDGE}px-per-edge limit — resize before uploading.`,
      );
    }
    images.push({
      mimeType: entry.type as ImageInput["mimeType"],
      dataBase64: Buffer.from(bytes).toString("base64"),
    });
  }

  const consensusRaw = form.get("consensus");
  const consensus =
    consensusRaw === "1" || consensusRaw === "true" || consensusRaw === "on";

  return { ok: true, sessionId, matchNo, images, consensus };
}
