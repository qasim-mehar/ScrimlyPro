import { Source_Serif_4 } from "next/font/google";

/**
 * Shared serif declaration for the landing CTA headline (LP-4).
 * Source Serif 4 is a variable font, so omitting `weight` exposes the full
 * axis (the headline uses 560). This is the same declaration the old
 * ReserveSection/Benefits headlines used — no new font weight or file.
 * (The Inter/Yellowtail exports that ReserveSection and the old client
 * SiteFooter loaded were dropped with those components: Inter already
 * ships from the root layout as --font-inter, and Yellowtail's script
 * wordmark is no longer rendered.)
 */
export const sourceSerif4 = Source_Serif_4({
  subsets: ["latin"],
  variable: "--font-serif",
  display: "swap",
});
