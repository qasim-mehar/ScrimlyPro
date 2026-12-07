import type { CSSProperties } from "react";
import type { PlanId } from "@/lib/landing/pricing";
import styles from "./Pricing.module.css";

/**
 * Original geometric pictograms (decorative, aria-hidden):
 * Free = one simple shape, Weekly = a row of 7 dots (days),
 * Monthly = a grid of 30 dots (days). Dots light up in sequence once
 * the section is in view (CSS; static under reduced motion).
 */

function dots(count: number, columns: number, cx: number, cy: number, gap: number, r: number) {
  return Array.from({ length: count }, (_, i) => {
    const col = i % columns;
    const row = Math.floor(i / columns);
    const rows = Math.ceil(count / columns);
    const x = cx + (col - (columns - 1) / 2) * gap;
    const y = cy + (row - (rows - 1) / 2) * gap;
    return (
      <circle
        key={i}
        className={styles.glyphDot}
        style={{ "--dot-delay": `${i * 45}ms` } as CSSProperties}
        cx={x}
        cy={y}
        r={r}
      />
    );
  });
}

export default function PlanGlyph({ planId }: { planId: PlanId }) {
  return (
    <span className={styles.glyphTile} aria-hidden="true">
      <svg
        className={styles.glyphSvg}
        viewBox="0 0 64 64"
        fill="currentColor"
        focusable="false"
        aria-hidden="true"
      >
        {planId === "free" && (
          <>
            <path
              className={styles.glyphRing}
              d="M32 7 L57 32 L32 57 L7 32 Z"
              fill="none"
              strokeWidth="6"
              strokeLinejoin="round"
            />
            <circle
              className={styles.glyphDot}
              style={{ "--dot-delay": "0ms" } as CSSProperties}
              cx="32"
              cy="32"
              r="5"
            />
          </>
        )}
        {planId === "weekly" && dots(7, 7, 32, 32, 9, 4.2)}
        {planId === "monthly" && dots(30, 6, 32, 32, 10, 3.6)}
      </svg>
    </span>
  );
}
