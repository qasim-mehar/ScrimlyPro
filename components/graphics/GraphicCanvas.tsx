"use client";

import { useEffect, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import {
  imageFitStyle,
  slotToStyle,
  type DecorShape,
  type GraphicVariant,
  type Slot,
  type TemplateConfig,
} from "@/lib/graphics";

import { GraphicLoadingOverlay } from "./GraphicLoadingOverlay";

export type { GraphicVariant };

const FONT_STACK = '"Exo 2", "Rajdhani", "Noto Sans Symbols 2", sans-serif';

// brand law — position + text fixed (PRD §4: watermark always rendered; it is
// the growth engine). Only the INK is per-theme (palette.watermarkColor) and
// the announcement variant may drop it lower (config.watermarkYOffset, P7).
const WATERMARK_SLOT: Slot = { x: 730, y: 1570, w: 280, align: "right" };
const WATERMARK_FONT = `600 26px ${FONT_STACK}`;

// Module-level settled art (precedent: prefetchedSrcs in AestheticChips):
// previews unmount when the session tab switches away, so per-instance
// state alone would re-flash the skeleton on return. Mutated only from
// load/error handlers and the commit-phase ref callback — never during
// render — so SSR renders cannot leak into it.
const SETTLED_SRCS = new Set<string>();

// How long preview art may load before the canvas offers a retry instead of
// shimmering indefinitely. Timing out never settles: `loading` stays true
// (and Download stays disabled) until the art actually arrives or errors.
const PREVIEW_LOAD_TIMEOUT_MS = 20_000;

function DecorShapeView({ shape }: { shape: DecorShape }) {
  const style: CSSProperties = {
    position: "absolute",
    left: shape.x,
    top: shape.y,
    width: shape.w,
    height: shape.kind === "circle" ? shape.w : (shape.h ?? shape.w),
    background: shape.color,
    opacity: shape.opacity ?? 1,
    pointerEvents: "none",
  };
  if (shape.kind === "circle") style.borderRadius = "50%";
  return <div style={style} />;
}

type GraphicCanvasProps = {
  config: TemplateConfig;
  variant: GraphicVariant;
  stageRef?: RefObject<HTMLDivElement | null>;
  /** Notifies previews so they can hold PNG export until the art is ready. */
  onLoadingChange?: (loading: boolean) => void;
  children?: ReactNode;
};

export function GraphicCanvas({ config, variant, stageRef, onLoadingChange, children }: GraphicCanvasProps) {
  const background = config.backgrounds[variant];
  const imageSrc = background.type === "image" ? background.src : null;
  // Switching aesthetics swaps the config (text + palette) immediately, but
  // the new 2–8 MB art arrives later. Track the src that actually settled so
  // the skeleton covers the whole poster until art and text agree again.
  // Settled srcs stay settled: switching back to a skin already seen must not
  // re-flash the skeleton. A failed art is settled too, so no infinite shimmer.
  const [settledSrcs, setSettledSrcs] = useState<Set<string>>(
    () => new Set(SETTLED_SRCS),
  );
  // The src whose preview load timed out (Retry target), keyed by src so a
  // stale timeout can never flash Retry for a different skin.
  const [timedOutSrc, setTimedOutSrc] = useState<string | null>(null);
  // Bumped on each Retry so the img remounts (fresh fetch) and the timer
  // re-arms; repeated timeouts re-show Retry.
  const [retryNonce, setRetryNonce] = useState(0);
  function settle(src: string): void {
    SETTLED_SRCS.add(src);
    setSettledSrcs((prev) =>
      prev.has(src) ? prev : new Set(prev).add(src),
    );
  }
  const loading = imageSrc !== null && !settledSrcs.has(imageSrc);
  const timedOut = loading && timedOutSrc === imageSrc;

  useEffect(() => {
    onLoadingChange?.(loading);
  }, [loading, onLoadingChange]);

  // Arm the preview-load timeout while art for the current src is pending.
  // Cleanup (on settle, src change, retry, unmount) clears the timer; the
  // callback deliberately does NOT settle — loading stays true.
  useEffect(() => {
    if (!loading || imageSrc === null) return;
    const src = imageSrc;
    const timer = setTimeout(() => {
      setTimedOutSrc(src);
    }, PREVIEW_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [loading, imageSrc, retryNonce]);

  function handleRetry(): void {
    setTimedOutSrc(null);
    setRetryNonce((nonce) => nonce + 1);
  }

  // P7: only the announcement variant honors watermarkYOffset (pmpl-light's
  // footer strip); standings/mvp keep the brand-law y exactly.
  const watermarkY = WATERMARK_SLOT.y + (variant === "announcement" ? (config.watermarkYOffset ?? 0) : 0);
  return (
    <div
      aria-busy={loading || undefined}
      style={{
        position: "relative",
        width: "100%",
        aspectRatio: "1080 / 1620",
        containerType: "inline-size",
      }}
    >
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: 1080,
          height: 1620,
          // scale() needs a NUMBER: the spec's "calc(100cqw / 1080)" is length-typed
          // (length ÷ number) and engines drop it; length ÷ length → number is the
          // equivalent expression (verified in-browser: matrix(0.592593, …) at 640px).
          transform: "scale(calc(100cqw / 1080px))",
          transformOrigin: "top left",
        }}
      >
        <div
          ref={stageRef}
          style={{
            position: "relative",
            width: 1080,
            height: 1620,
            overflow: "hidden",
            // A uniformly fitted portrait art may leave side bars; fill them
            // with the art's own edge ink instead of exposing a transparent
            // strip in the exported PNG. Full-cover arts are unaffected.
            background:
              background.type === "gradient" ? background.css : (config.canvasBackground ?? undefined),
            fontFamily: FONT_STACK,
            color: config.palette.text,
          }}
        >
          {background.type === "gradient" ? (
            background.decor.map((shape) => <DecorShapeView key={`${shape.kind}-${shape.x}-${shape.y}`} shape={shape} />)
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={`${background.src}#${retryNonce}`}
              src={background.src}
              alt=""
              decoding="async"
              style={imageFitStyle(background)}
              // A cached image can finish before React attaches onLoad —
              // `complete` in the commit-phase ref closes that gap.
              ref={(node) => {
                if (node?.complete && node.naturalWidth > 0) {
                  settle(background.src);
                }
              }}
              onLoad={() => settle(background.src)}
              onError={() => settle(background.src)}
            />
          )}
          {children}
          <div
            style={{
              ...slotToStyle(WATERMARK_SLOT),
              top: watermarkY,
              font: WATERMARK_FONT,
              color: config.palette.watermarkColor,
            }}
          >
            scrimlypro.com
          </div>
        </div>
      </div>
      <GraphicLoadingOverlay loading={loading} />
      {/* Retry lives outside stageRef (export must never capture it) and
          outside the aria-hidden overlay (it must stay focusable). */}
      {timedOut ? (
        <div
          style={{
            position: "absolute",
            left: "50%",
            bottom: "8%",
            transform: "translateX(-50%)",
            zIndex: 3,
            pointerEvents: "auto",
            display: "flex",
            alignItems: "center",
            gap: 12,
            color: "#fff",
            fontFamily: FONT_STACK,
            fontSize: 14,
          }}
        >
          <span>Still loading…</span>
          <button
            type="button"
            onClick={handleRetry}
            style={{
              pointerEvents: "auto",
              minHeight: 36,
              padding: "0 16px",
              borderRadius: 999,
              border: "none",
              background: "#fff",
              color: "#0b0d12",
              fontFamily: FONT_STACK,
              fontSize: 14,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Retry
          </button>
        </div>
      ) : null}
      {/* Live region stays mounted so assistive tech reliably announces it. */}
      <span className="sr-only" role="status">
        {timedOut
          ? "Still loading… graphic background is taking longer than expected."
          : loading
            ? "Loading graphic background…"
            : ""}
      </span>
    </div>
  );
}
