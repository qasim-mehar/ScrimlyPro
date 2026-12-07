/**
 * Browser-only screenshot prep (PRD §F2 + R10): downscale to ≤1600px longest
 * edge, JPEG q0.85, before POSTing to /api/ocr.
 *
 * shouldResize is pure and unit-tested; resizeImageFile touches DOM APIs and
 * is exercised through the upload flow instead.
 *
 * Phase C: prepareImageFile additionally samples a transient 9×8 luminance
 * grid from the already-resized frame and derives its dHash. The sampling
 * canvas is NEVER uploaded — resize dimensions and cropping are untouched.
 */

import {
  dHash,
  DHASH_SAMPLE_CELLS,
  DHASH_SAMPLE_HEIGHT,
  DHASH_SAMPLE_WIDTH,
} from "./dedup";

export const MAX_UPLOAD_EDGE = 1600;
/** Sources at or under this size AND dimension cap skip re-encode entirely. */
export const SKIP_RESIZE_BYTES = 500 * 1024;

export function shouldResize(
  width: number,
  height: number,
  bytes: number,
): boolean {
  return Math.max(width, height) > MAX_UPLOAD_EDGE || bytes > SKIP_RESIZE_BYTES;
}

/** Everything the upload flow needs for one prepared screenshot. */
export type PreparedFrame = {
  /** The exact bytes-to-be-uploaded, as a data URL. */
  dataUrl: string;
  mimeType: "image/jpeg" | "image/png";
  /** 72 luminance samples (8 rows × 9 columns) used only for dedup. */
  luminance: Uint8Array;
  /** 64-bit horizontal-gradient hash of `luminance`. */
  hash: bigint;
};

/**
 * File → prepared frame. Sources already ≤1600px AND ≤500KB are returned as
 * their own data URL with NO canvas re-encode — WhatsApp-compressed shots
 * must not be re-compressed. The 9×8 sample is taken from whichever image is
 * actually uploaded (the resized canvas or the untouched source).
 */
export async function prepareImageFile(file: File): Promise<PreparedFrame> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Screenshots must be JPEG or PNG images.");
  }
  const dataUrl = await readFileAsDataUrl(file);
  const image = await loadImage(dataUrl);
  let uploadUrl = dataUrl;
  let sampleSource: CanvasImageSource = image;

  if (shouldResize(image.width, image.height, file.size)) {
    const scale = MAX_UPLOAD_EDGE / Math.max(image.width, image.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Your browser can't process images right now.");
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    uploadUrl = canvas.toDataURL("image/jpeg", 0.85);
    sampleSource = canvas;
  }

  const luminance = sampleLuminance(sampleSource);
  return {
    dataUrl: uploadUrl,
    mimeType: uploadUrl.startsWith("data:image/png")
      ? "image/png"
      : "image/jpeg",
    luminance,
    hash: dHash(luminance),
  };
}

/** Back-compat helper: same prep without the dedup samples. */
export async function resizeImageFile(file: File): Promise<string> {
  return (await prepareImageFile(file)).dataUrl;
}

/**
 * Downscale to a throwaway 9×8 grid for hashing. This is a sampling view of
 * the frame — it is not cropped, not uploaded, and has no effect on the
 * 1600px/ q0.85 resize contract above.
 */
function sampleLuminance(source: CanvasImageSource): Uint8Array {
  const canvas = document.createElement("canvas");
  canvas.width = DHASH_SAMPLE_WIDTH;
  canvas.height = DHASH_SAMPLE_HEIGHT;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Your browser can't process images right now.");
  ctx.drawImage(source, 0, 0, DHASH_SAMPLE_WIDTH, DHASH_SAMPLE_HEIGHT);
  const { data } = ctx.getImageData(0, 0, DHASH_SAMPLE_WIDTH, DHASH_SAMPLE_HEIGHT);
  const samples = new Uint8Array(DHASH_SAMPLE_CELLS);
  for (let i = 0; i < DHASH_SAMPLE_CELLS; i++) {
    const r = data[i * 4] ?? 0;
    const g = data[i * 4 + 1] ?? 0;
    const b = data[i * 4 + 2] ?? 0;
    // Rec. 601 luma, integer-rounded — the exact weighting is not load-bearing
    // as long as it is identical for every frame in the batch.
    samples[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }
  return samples;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result)));
    reader.addEventListener("error", () =>
      reject(new Error("Could not read that file.")),
    );
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.addEventListener("load", () => {
      if (image.width < 1 || image.height < 1) {
        reject(new Error("That image looks empty or corrupted."));
        return;
      }
      resolve(image);
    });
    image.addEventListener("error", () =>
      reject(new Error("Could not decode that image.")),
    );
    image.src = src;
  });
}
