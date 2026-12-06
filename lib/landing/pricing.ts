/**
 * LP-2 pricing facts — PURE data + derivations for the public landing
 * "Pricing" section. No React, no graphics import (style counts are read
 * from the graphics availability module by the SERVER Pricing component
 * and passed down as plain numbers, so this module stays bundle-trivial).
 *
 * Every number here is an owner-stated fact (PKR prices, OCR allowances,
 * the public WhatsApp number) or derived from those facts by the helpers
 * below. Nothing else is claimed: no payment methods, renewal or
 * cancellation terms — those stay unrendered pending owner confirmation.
 */

export type PlanId = "free" | "weekly" | "monthly";

/** WhatsApp intents that need a prefilled chat: the paid plans, the
 *  free-week trial, and a general pricing question. */
export type WhatsAppPlanId = PlanId | "trial" | "support";

export type Plan = {
  id: PlanId;
  name: string;
  /** PKR price (0 for Free). */
  price: number;
  /** Billing period label for the visible price; null = no period. */
  period: "week" | "month" | null;
  /** AI OCR scans included per period; null = not an OCR allowance. */
  ocrScans: number | null;
  /** Tilted corner tag; null = no tag. */
  tag: string | null;
};

/** The one public WhatsApp number (digits only, wa.me format). */
export const WHATSAPP_NUMBER = "923095451510";

export const PLANS: readonly Plan[] = [
  { id: "free", name: "Free", price: 0, period: null, ocrScans: null, tag: null },
  { id: "weekly", name: "Weekly", price: 300, period: "week", ocrScans: 150, tag: "FLEXIBLE" },
  { id: "monthly", name: "Monthly", price: 1000, period: "month", ocrScans: 600, tag: "BEST VALUE" },
];

export function planById(id: PlanId): Plan {
  const plan = PLANS.find((p) => p.id === id);
  if (!plan) throw new Error(`Unknown plan: ${id}`);
  return plan;
}

/** PKR per OCR scan, derived (300/150 = 2, 1000/600 = 1.666… → 1.67). */
export function costPerScan(plan: Pick<Plan, "price" | "ocrScans">): number | null {
  if (plan.ocrScans === null || plan.ocrScans === 0) return null;
  return plan.price / plan.ocrScans;
}

/** What four weekly plans would cost minus one monthly plan (4×300−1000). */
export function monthlySavingsVsWeekly(): number {
  return 4 * planById("weekly").price - planById("monthly").price;
}

/** Deterministic PKR formatting: whole amounts get thousands separators,
 *  fractional amounts (per-scan prices) keep two decimals. */
export function formatPKR(amount: number): string {
  const rounded = Math.round(amount * 100) / 100;
  const formatted = rounded.toLocaleString("en-US", {
    minimumFractionDigits: Number.isInteger(rounded) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `PKR ${formatted}`;
}

/** Visible price, e.g. "PKR 300/week" ("PKR 0" for Free). */
export function priceLabel(plan: Plan): string {
  return plan.period ? `${formatPKR(plan.price)}/${plan.period}` : formatPKR(plan.price);
}

/** Screen-reader price, e.g. "PKR 300 per week". */
export function priceAriaLabel(plan: Plan): string {
  return plan.period
    ? `${formatPKR(plan.price)} per ${plan.period}`
    : formatPKR(plan.price);
}

const WHATSAPP_MESSAGES: Record<WhatsAppPlanId, string> = {
  free: "Hi! I'd like to start the Free plan (PKR 0) on ScrimlyPro. My account email: ",
  weekly:
    "Hi! I'd like to activate the Weekly plan (PKR 300/week) on ScrimlyPro. My account email: ",
  monthly:
    "Hi! I'd like to activate the Monthly plan (PKR 1,000/month) on ScrimlyPro. My account email: ",
  trial:
    "Hi! I just signed up for ScrimlyPro and I'd like to switch on a free week trial. My account email: ",
  support: "Hi! I have a question about ScrimlyPro pricing.",
};

/** wa.me deep link with the plan named in the prefilled message. */
export function buildWhatsAppUrl(planId: WhatsAppPlanId): string {
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(WHATSAPP_MESSAGES[planId])}`;
}

/** Paid-plan graphics line, derived from the per-variant selectable counts:
 *  "All 37 graphics: 21 Standings, 8 MVP, 8 Announcement" — the total is
 *  the sum of the three per-type counts (style×type offerings). */
export function allGraphicsLabel(standings: number, mvp: number, announcement: number): string {
  return `All ${standings + mvp + announcement} graphics: ${standings} Standings, ${mvp} MVP, ${announcement} Announcement`;
}

/** All rendered copy lives here so the owner can edit strings in one place.
 *  Dynamic fragments (style counts, derived prices) are functions of the
 *  real facts passed in by the server component. */
export const COPY = {
  heading: "Simple pricing for scrim organizers",
  subheading: "Prices in PKR. Paid plans are activated on WhatsApp.",
  footnote: "One scan reads one match's screenshots.",
  free: {
    subline: "Generate as many graphics as you want",
    chip: (standings: number, mvp: number, announcement: number) =>
      `${standings} Standings, ${mvp} MVP, ${announcement} Announcement styles`,
    bullets: [
      "Unlimited graphics",
      "Enter results by hand",
      "AI scans are on paid plans",
      "Download as a 1080x1620 PNG",
      "Starter styles for every graphic type",
      "Upgrade anytime on WhatsApp",
    ],
    ctaLabel: "Start free",
    ctaAriaLabel: "Start free: create your Free ScrimlyPro account",
  },
  weekly: {
    subline: "150 AI scans per week",
    chip: () => `${formatPKR(costPerScan(planById("weekly"))!)} per scan`,
    bulletWithScans: "150 AI OCR scans every week",
    bulletAllGraphics: (standings: number, mvp: number, announcement: number) =>
      allGraphicsLabel(standings, mvp, announcement),
    bulletsTail: ["Download as a 1080x1620 PNG", "Activated on WhatsApp"],
    ctaLabel: "Activate on WhatsApp",
    ctaAriaLabel: "Activate Weekly plan on WhatsApp (opens in a new tab)",
  },
  monthly: {
    subline: "600 AI scans per month",
    chip: () =>
      `${formatPKR(costPerScan(planById("monthly"))!)} per scan, save ${formatPKR(monthlySavingsVsWeekly())} vs 4 weekly plans`,
    bulletWithScans: "600 AI OCR scans every month",
    bulletAllGraphics: (standings: number, mvp: number, announcement: number) =>
      allGraphicsLabel(standings, mvp, announcement),
    bulletsTail: ["Download as a 1080x1620 PNG", "The lowest price per scan"],
    ctaLabel: "Activate on WhatsApp",
    ctaAriaLabel: "Activate Monthly plan on WhatsApp (opens in a new tab)",
  },
  trial: {
    title: "Try it free for a week",
    text: "Sign up, then message us on WhatsApp. We will switch on a free week with every feature.",
    ctaLabel: "Get my free week on WhatsApp",
    ctaAriaLabel: "Get a free week trial on WhatsApp (opens in a new tab)",
  },
  support: {
    title: "Questions first?",
    text: "Ask us anything on WhatsApp before you decide.",
    ctaLabel: "Chat with us",
    ctaAriaLabel: "Chat with us about ScrimlyPro pricing on WhatsApp (opens in a new tab)",
  },
} as const;
