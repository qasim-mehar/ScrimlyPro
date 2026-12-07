/**
 * LP-1 "How it works" — pure copy/data for the public landing section.
 *
 * Truthfulness pins (verified against the codebase, not invented):
 * - Graphic types are exactly the `GraphicVariant` union in
 *   lib/graphics/types.ts: "standings" | "mvp" | "announcement"
 *   (display labels: Standings, MVP, Announcement). There is no exported
 *   runtime list of variants to derive from (lib/graphics/availability.ts
 *   keeps its VARIANTS list private), so the count string below is pinned
 *   literally and covered by tests/landing-how-it-works.test.ts.
 * - Export size is the 1080x1620 canvas (lib/graphics/aesthetics.ts:
 *   `canvas: { w: 1080, h: 1620 }`), exported as PNG. Pinned literally
 *   for the same reason — importing the aesthetics module for two numbers
 *   would pull it into the landing bundle.
 * - Step 1's count is the owner's own estimate, confirmed by the owner
 *   (LP-1 decision, 2026-12-06): "~7 shots".
 * - Step 3 names Discord explicitly per the owner's LP-1 decision
 *   (2026-12-06), overriding the prompt's no-trademark-names rule for
 *   this factual destination mention.
 *
 * Headline (owner-chosen 2026-12-06): "Screenshots in. Scorecards out."
 * Alternatives considered, kept here for the record:
 * - "Your scrim results made effortless"
 * - "From lobby screenshots to ready-to-post graphics"
 */

export const HOW_IT_WORKS_HEADLINE = "Screenshots in. Scorecards out.";

/** Explicit two-line break, mirroring the reference's two-line headline. */
export const HOW_IT_WORKS_HEADLINE_LINES = [
  "Screenshots in.",
  "Scorecards out.",
] as const;

export const HOW_IT_WORKS_PARAGRAPH =
  "Upload your match screenshots, pick a graphic, and download a ready-to-post scorecard.";

export const HOW_IT_WORKS_CTA_LABEL = "Get started";

/** Same target as Hero's primary CTA (components/landing/Hero.tsx: /signup). */
export const HOW_IT_WORKS_CTA_HREF = "/signup";

/** Owner-confirmed estimate (~7 match screenshots per session). */
export const HOW_IT_WORKS_UPLOAD_COUNT = "~7 shots";

export type HowItWorksTone = "purple" | "yellow" | "orange";

export type HowItWorksStep = {
  id: "upload" | "choose" | "download";
  tab: string;
  count: string;
  caption: string;
  description: string;
  tone: HowItWorksTone;
};

export const HOW_IT_WORKS_STEPS: readonly HowItWorksStep[] = [
  {
    id: "upload",
    tab: "Upload",
    count: HOW_IT_WORKS_UPLOAD_COUNT,
    caption: "Match screenshots",
    description: "Drop in the screenshots from your game results screen.",
    tone: "purple",
  },
  {
    id: "choose",
    tab: "Choose",
    count: "3 graphics",
    caption: "Pick your style",
    description:
      "Select Standings, MVP, or Announcement in the style you want.",
    tone: "yellow",
  },
  {
    id: "download",
    tab: "Download",
    count: "1080x1620",
    caption: "Ready to post",
    description: "Download a clean PNG, ready for Discord and social.",
    tone: "orange",
  },
];
