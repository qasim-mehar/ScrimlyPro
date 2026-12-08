import { WHATSAPP_URL } from "@/lib/contact";

/**
 * LP-4 — data for the two-panel site footer.
 *
 * Every destination here is real (pinned by tests/landing-cta-footer.test.ts):
 * - Product anchors are section ids on the landing page
 *   (#how-it-works on HowItWorks, #pricing on Pricing).
 * - Account routes are app/login and app/signup.
 * - Support is the single WhatsApp contact line from lib/contact — the only
 *   social/contact destination in the repo. No other handles exist, so no
 *   other "Follow us" links are rendered.
 * - Legal: /terms exists (app/terms). There is no /privacy route in the repo,
 *   so Privacy is deliberately omitted rather than linked to a dead page.
 */

export const FOOTER_CURRENT_YEAR = new Date().getFullYear();

export type FooterLink = {
  label: string;
  href: string;
  external?: boolean;
  ariaLabel?: string;
};

export type FooterLinkGroup = {
  heading: string;
  links: readonly FooterLink[];
};

export const FOOTER_GROUPS: readonly FooterLinkGroup[] = [
  {
    heading: "Product",
    links: [
      { label: "How it works", href: "#how-it-works" },
      { label: "Pricing", href: "#pricing" },
    ],
  },
  {
    heading: "Account",
    links: [
      { label: "Sign in", href: "/login" },
      { label: "Sign up", href: "/signup" },
    ],
  },
  {
    heading: "Support",
    links: [
      {
        label: "WhatsApp",
        href: WHATSAPP_URL,
        external: true,
        ariaLabel: "Chat with ScrimlyPro support on WhatsApp",
      },
    ],
  },
  {
    heading: "Legal",
    links: [{ label: "Terms", href: "/terms" }],
  },
];

/** Only socials that already exist in the repo (lib/contact). WhatsApp only. */
export const FOOTER_SOCIALS: readonly FooterLink[] = [
  {
    label: "WhatsApp",
    href: WHATSAPP_URL,
    external: true,
    ariaLabel: "ScrimlyPro on WhatsApp",
  },
];

/** Legal links for the thin strip under the panels. Terms only — no Privacy page exists. */
export const FOOTER_LEGAL_LINKS: readonly FooterLink[] = [
  { label: "Terms", href: "/terms" },
];
