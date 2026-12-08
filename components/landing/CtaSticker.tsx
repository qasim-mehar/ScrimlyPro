import styles from "./CtaSection.module.css";

/**
 * LP-4 — the torn-paper sticker overlapping the CTA headline.
 *
 * Pure markup (server component): a mint CSS clip-path "torn paper" card
 * carrying a hand-drawn style inline SVG of a standings poster — a sheet
 * with a header rule, a star, and three score rows. No raster image.
 * Decorative only: aria-hidden and pointer-events none (see module CSS),
 * and positioned in the gap between headline words so no letter that makes
 * a word unreadable is covered.
 */
export default function CtaSticker() {
  return (
    <span className={styles.sticker} aria-hidden="true" data-cta-sticker>
      <span className={styles.stickerPaper}>
        <svg
          className={styles.stickerSvg}
          viewBox="0 0 120 120"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          {/* poster sheet — slightly wobbly, hand-drawn outline */}
          <path d="M24 26.5C40 23.8 62 25.2 97 24.6C98.6 42 97.4 70 98.2 96.8C80 99.4 52 97.6 23.4 98.6C22.4 76 24.8 48 24 26.5Z" />
          {/* tape strips at the top corners, lying on the sheet */}
          <path d="M33 28.5L47 33M89 27.8L75 32.4" strokeWidth="3.2" />
          {/* header rule + star */}
          <path d="M33 40.5C48 38.9 62 40.2 76 39.6" />
          <path
            d="M86.5 33.5L88.3 38.6L93.7 38.7L89.5 41.8L91 46.9L86.6 43.9L82.3 47L83.7 41.9L79.5 38.8L84.9 38.6Z"
            strokeWidth="1.9"
          />
          {/* score rows: rank box + bars */}
          <path d="M32.5 56.5L43 55.8L42.6 65.8L32.8 65.2Z" strokeWidth="2" />
          <path d="M49 58.5C60 57.4 72 58.6 84 57.8" />
          <path d="M32.8 72.5L42.8 73.2L42.2 82.6L33 82.2Z" strokeWidth="2" />
          <path d="M49.5 76.5C58 75.6 68 76.4 78 75.8" />
          <path d="M33 88.5L42.5 89L42 94.5L33.4 94.2Z" strokeWidth="2" />
          <path d="M49 91.5C55 90.8 62 91.4 69 90.8" />
        </svg>
      </span>
    </span>
  );
}
