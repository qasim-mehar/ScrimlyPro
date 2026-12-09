/**
 * LP-3 "Results showcase" — pure copy/data for the public landing section
 * that replaces the previous benefits section.
 *
 * Truthfulness pins (verified against the codebase, not invented):
 * - Graphic types are exactly the `GraphicVariant` union in
 *   lib/graphics/types.ts: "standings" | "mvp" | "announcement" — the three
 *   posters below are one of each, in that product's own styles.
 * - Export size is the 1080x1620 canvas (lib/graphics/aesthetics.ts:
 *   `canvas: { w: 1080, h: 1620 }`), exported as PNG. The chip pins this
 *   literally for the same reason lib/landing/how-it-works.ts does —
 *   importing the aesthetics module for two numbers would pull it into
 *   the landing bundle. tests/landing-results-showcase.test.ts pins the
 *   literal against the real config.
 * - Discord is named per the owner's LP-1 decision (see how-it-works.ts).
 *   The WhatsApp/Discord chip names the destinations finished PNGs are
 *   shared to — it claims file compatibility for sharing, not an in-app
 *   integration (there is none). The headline makes no time, style-count,
 *   or free/paid claim.
 *
 * Poster art: originals live in design-sources/landing-demo/ (masters,
 * never served); the served files are the optimized 800px WebP encodes in
 * public/landing/demo/ produced by scripts/optimize-landing-demo.mjs
 * (manifest: scripts/optimize-landing-demo-manifest.json). Fan order is
 * left -> center -> right; the center (Standings) is largest and in front.
 */

export const SHOWCASE_HEADLINE_LINES = [
  "Every graphic your scrim needs.",
  "Ready to post.",
] as const;

export const SHOWCASE_SUB =
  "Standings, MVP lists, and team announcements from your scrims — finished graphics, ready to share.";

export const SHOWCASE_CHIPS = [
  "1080 x 1620 PNG",
  "Ready for WhatsApp / Discord",
] as const;

export type ShowcasePosterPosition = "left" | "center" | "right";

export type ShowcasePoster = {
  id: "announcement" | "standings" | "mvp";
  /** Graphic type label (data pin; the img alt carries the description). */
  label: string;
  src: string;
  alt: string;
  /** Served WebP dimensions: 800px wide = 2x the ~400px display size. */
  width: number;
  height: number;
  position: ShowcasePosterPosition;
};

export const SHOWCASE_POSTERS: readonly ShowcasePoster[] = [
  {
    id: "announcement",
    label: "Announcement",
    src: "/landing/demo/announcement-team-participation.webp",
    alt: "Team participation announcement graphic listing the participating PUBG Mobile teams",
    width: 800,
    height: 1200,
    position: "left",
  },
  {
    id: "standings",
    label: "Standings",
    src: "/landing/demo/standings-overall-rankings.webp",
    alt: "Overall standings graphic with team rankings and points",
    width: 800,
    height: 1200,
    position: "center",
  },
  {
    id: "mvp",
    label: "MVP",
    src: "/landing/demo/mvp-top-list.webp",
    alt: "Top MVP list graphic ranking the five players with the most kills",
    width: 800,
    height: 1200,
    position: "right",
  },
];
