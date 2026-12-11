"use client";

import { toPng } from "html-to-image";

const EXPORT_W = 1080;
const EXPORT_H = 1620;
const ART_TIMEOUT_MS = 15_000;

/** Internal cancellation sentinel — never shown to the user. */
export const EXPORT_SUPERSEDED = "EXPORT_SUPERSEDED";

const EXPORT_OPTIONS = {
  width: EXPORT_W,
  height: EXPORT_H,
  pixelRatio: 1,
  backgroundColor: "#0b0d12",
} as const;

// Font inlining is the expensive first-capture work, and it is per document,
// not per graphic. Remember which stages were already warmed so a click never
// repeats it, and share an in-flight warm-up between the idle prewarm and a
// click that arrives while it is still running.
const WARMED_STAGES = new WeakSet<HTMLElement>();
const WARMING_STAGES = new WeakMap<HTMLElement, Promise<void>>();

function assertCurrent(isSuperseded?: () => boolean): void {
  if (isSuperseded?.()) throw new Error(EXPORT_SUPERSEDED);
}

/** Wait for the stage's first image (background art) to settle + decode. */
async function waitForStageArt(stage: HTMLElement): Promise<void> {
  const art = stage.querySelector("img");
  if (art && !art.complete) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        art.removeEventListener("load", done);
        art.removeEventListener("error", done);
        resolve();
      };
      // A detached image can fire neither event — never hang the button.
      const timer = setTimeout(done, ART_TIMEOUT_MS);
      art.addEventListener("load", done, { once: true });
      art.addEventListener("error", done, { once: true });
    });
  }

  if (art && art.naturalWidth === 0) {
    throw new Error("Template art failed to load — retry the download.");
  }
  if (art?.decode) {
    try {
      await art.decode();
    } catch {
      // A failed decode must not block an otherwise valid export.
    }
  }
}

/**
 * Prime html-to-image's font/asset caches with one discarded capture.
 * Safe to call from an idle callback: repeated calls for the same stage share
 * one run, and a completed stage is never warmed again.
 *
 * The first capture on a fresh page can miss webfonts (they are inlined and
 * cached only after the first pass), which is why the very first download used
 * to feel slower than every later one. Warming while the preview is idle moves
 * that cost off the click.
 */
export function warmUpPng(
  stage: HTMLElement,
  isSuperseded?: () => boolean,
): Promise<void> {
  if (WARMED_STAGES.has(stage)) return Promise.resolve();
  const inFlight = WARMING_STAGES.get(stage);
  if (inFlight) return inFlight;

  const run = (async () => {
    await document.fonts.ready;
    assertCurrent(isSuperseded);
    await waitForStageArt(stage);
    assertCurrent(isSuperseded);
    await toPng(stage, EXPORT_OPTIONS); // warm-up, discarded
    WARMED_STAGES.add(stage);
  })().finally(() => WARMING_STAGES.delete(stage));

  WARMING_STAGES.set(stage, run);
  return run;
}

/**
 * Export a graphic stage to a PNG data URL at EXACTLY 1080×1620.
 * - width/height passed EXPLICITLY: the stage's getBoundingClientRect is
 *   affected by the ancestor preview-scale transform, so html-to-image
 *   must never infer size from layout.
 * - pixelRatio 1: the stage is authored at final pixel size.
 * - Reuses the idle warm-up when it already ran; otherwise warms first.
 * - Waits for the background art to actually decode. Aesthetic switches
 *   mid-export are aborted via `isSuperseded` so no PNG mixes new text with
 *   old/blank art.
 */
export async function exportPng(
  stage: HTMLElement,
  isSuperseded?: () => boolean,
): Promise<string> {
  await warmUpPng(stage, isSuperseded);
  assertCurrent(isSuperseded);
  return toPng(stage, EXPORT_OPTIONS);
}

/** Trigger a browser download of a PNG data URL. */
export function downloadPng(dataUrl: string, filename: string): void {
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = filename;
  a.click();
}
