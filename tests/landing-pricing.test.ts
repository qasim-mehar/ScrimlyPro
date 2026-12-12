import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import Pricing from "@/components/landing/Pricing";
import { selectableAestheticIds } from "@/lib/graphics/availability";
import {
  PLANS,
  buildWhatsAppUrl,
  costPerScan,
  formatPKR,
  monthlySavingsVsWeekly,
  planById,
} from "@/lib/landing/pricing";

function renderPricing(): string {
  return renderToStaticMarkup(h(Pricing));
}

describe("LP-2 pricing facts (lib/landing/pricing)", () => {
  it("states the owner-confirmed PKR prices and OCR allowances exactly", () => {
    expect(PLANS.map((p) => [p.id, p.price])).toEqual([
      ["free", 0],
      ["weekly", 300],
      ["monthly", 1000],
    ]);
    expect(planById("weekly").ocrScans).toBe(150);
    expect(planById("monthly").ocrScans).toBe(600);
    expect(planById("free").tag).toBeNull();
    expect(planById("weekly").tag).toBe("FLEXIBLE");
    expect(planById("monthly").tag).toBe("BEST VALUE");
  });

  it("derives per-scan cost from the facts (weekly 2.00, monthly 1.67)", () => {
    expect(costPerScan(planById("weekly"))).toBe(2);
    const monthly = costPerScan(planById("monthly"));
    expect(monthly).not.toBeNull();
    expect(Number(monthly!.toFixed(2))).toBe(1.67);
    expect(formatPKR(monthly!)).toBe("PKR 1.67");
    expect(formatPKR(1000)).toBe("PKR 1,000");
    expect(costPerScan(planById("free"))).toBeNull();
  });

  it("derives monthly savings vs four weekly plans as PKR 200", () => {
    expect(monthlySavingsVsWeekly()).toBe(200);
  });

  it("builds wa.me links with a digits-only number and the plan in the text", () => {
    for (const id of ["weekly", "monthly"] as const) {
      const url = buildWhatsAppUrl(id);
      expect(url.startsWith("https://wa.me/923095451510?text=")).toBe(true);
      const decoded = decodeURIComponent(url.split("?text=")[1]!);
      expect(decoded).toContain(planById(id).name);
      expect(decoded).toContain(formatPKR(planById(id).price));
      expect(decoded).toContain("My account email:");
      // digits only in the path — no '+' or separators
      expect(url.split("?")[0]).toBe("https://wa.me/923095451510");
    }
  });

  it("gives the free-week trial and support links their own messages", () => {
    const trial = decodeURIComponent(buildWhatsAppUrl("trial").split("?text=")[1]!);
    expect(trial).toContain("free week");
    expect(trial).not.toBe(
      decodeURIComponent(buildWhatsAppUrl("weekly").split("?text=")[1]!),
    );
    const support = decodeURIComponent(buildWhatsAppUrl("support").split("?text=")[1]!);
    expect(support.toLowerCase()).toContain("question");
  });

  it("keeps the WhatsApp number in exactly one source literal", () => {
    const src = readFileSync("lib/landing/pricing.ts", "utf8");
    expect(src.split("923095451510").length - 1).toBe(1);
    expect(src).not.toContain("use client");
    expect(src).not.toContain("lib/graphics");
  });
});

describe("LP-2 Pricing section (render)", () => {
  it("renders one h2 and three plan articles with h3 headings", () => {
    const html = renderPricing();
    expect(html).toContain('id="pricing"');
    expect(html.match(/<h2[\s>]/g)).toHaveLength(1);
    expect(html.match(/data-plan="(free|weekly|monthly)"/g)).toHaveLength(3);
    for (const name of ["Free", "Weekly", "Monthly"]) {
      expect(html).toContain(`<h3`);
      expect(html).toContain(name);
    }
    expect(html).toContain("PKR 300");
    expect(html).toContain("PKR 1,000");
  });

  it("every external (WhatsApp) link opens in a new tab safely; CTAs are distinct", () => {
    const html = renderPricing();
    const anchors = html.match(/<a [^>]*>/g) ?? [];
    const external = anchors.filter((a) => a.includes("wa.me"));
    expect(external.length).toBeGreaterThanOrEqual(4);
    for (const a of external) {
      expect(a).toContain('target="_blank"');
      expect(a).toContain('rel="noopener noreferrer"');
    }
    const labels = [...html.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]!);
    const ctaLabels = labels.filter((l) => /WhatsApp/.test(l));
    expect(new Set(ctaLabels).size).toBe(ctaLabels.length);
    for (const plan of ["Weekly", "Monthly"]) {
      expect(html).toContain(`aria-label="Activate ${plan} plan on WhatsApp`);
    }
    expect(html).toContain("free week on WhatsApp");
    // Free plan CTA reuses the Hero primary target (/signup), not WhatsApp.
    expect(html).toContain('href="/signup"');
  });

  it("marks all decorative SVGs aria-hidden", () => {
    const html = renderPricing();
    const svgs = html.match(/<svg[^>]*>/g) ?? [];
    expect(svgs.length).toBeGreaterThan(0);
    for (const s of svgs) expect(s).toContain('aria-hidden="true"');
  });

  it("renders no unconfirmed claims", () => {
    const html = renderPricing().toLowerCase();
    for (const banned of ["most popular", "auto-renew", "cancel"]) {
      expect(html).not.toContain(banned);
    }
  });

  it("renders none of the removed claims (owner decisions, PR #31 round 2)", () => {
    const html = renderPricing();
    for (const removed of [
      "every style, every type",
      "Re-scans count as a scan",
      "We activate your plan on WhatsApp",
    ]) {
      expect(html).not.toContain(removed);
    }
    // …and renders their replacements exactly.
    expect(html).toContain("Prices in PKR. Paid plans are activated on WhatsApp.");
    expect(html).toContain("One AI read covers one match&#x27;s screenshots.");
    expect(html).toContain("Free plan does not include AI screenshot reading");
    expect(html).toContain("Enter results by hand");
    // Normal users don't know the acronym.
    expect(html).not.toMatch(/\bOCR\b/);
  });

  it("shows the real all-graphics counts on the FREE card only (graphics are free for everyone)", () => {
    const html = renderPricing();
    const allS = selectableAestheticIds("standings").length;
    const allM = selectableAestheticIds("mvp").length;
    const allA = selectableAestheticIds("announcement").length;
    const allGraphics = `All ${allS + allM + allA} graphics: ${allS} Standings, ${allM} MVP, ${allA} Announcement`;
    // Exactly one card carries the all-graphics line: the free one. Paid
    // cards differentiate on AI scans, not graphics.
    expect(html.split(allGraphics).length - 1).toBe(1);
    expect(html).toContain("Premium ◆ designs included — free for everyone");
    expect(html).not.toContain("Starter styles");
    expect(html).toContain("150 AI screenshot reads every week");
    expect(html).toContain("600 AI screenshot reads every month");
    // price is readable by screen readers as a full phrase
    expect(html).toContain("PKR 300 per week");
    expect(html).toContain("PKR 1,000 per month");
  });

  it("is server-rendered: only PricingReveal carries 'use client'", () => {
    const pricing = readFileSync("components/landing/Pricing.tsx", "utf8");
    const reveal = readFileSync("components/landing/pricing/PricingReveal.tsx", "utf8");
    const card = readFileSync("components/landing/pricing/PlanCard.tsx", "utf8");
    expect(pricing.startsWith('"use client"')).toBe(false);
    expect(reveal.startsWith('"use client"')).toBe(true);
    // lib/graphics is read on the server only — never in the client graph.
    expect(reveal).not.toContain("lib/graphics");
    expect(card).not.toContain("lib/graphics");
    expect(pricing).toContain("selectableAestheticIds");
  });

  it("CSS meta-test: reduced-motion final state and visible focus exist", () => {
    const css = readFileSync("components/landing/pricing/Pricing.module.css", "utf8");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain(":focus-visible");
    expect(css).toContain("overflow-x: clip");
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : [path];
  });
}

describe("marketing copy sweep — graphics are free, AI scans are paid", () => {
  it("hero names scrims and tournament organizations, not just teams", () => {
    const hero = readFileSync("components/landing/Hero.tsx", "utf8");
    expect(hero).toContain(
      "For PUBG Mobile scrims and tournament organizations",
    );
    expect(hero).not.toContain("For PUBG Mobile teams");
  });

  it("no customer-facing surface claims graphics are paid or limited", () => {
    const files = [
      ...sourceFiles("components/landing"),
      ...sourceFiles("lib/landing"),
      "app/page.tsx",
      "components/site-footer.tsx",
    ];
    const forbidden = [
      /Starter styles/i,
      /Pro aesthetic/i,
      /PRO-badged/i,
      /paid[^.]*graphic/i,
      /graphics? (?:are|is) (?:a )?paid/i,
      /unlock[^.]*graphic/i,
    ];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const pattern of forbidden) {
        expect(text, `${file} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("the free plan advertises premium designs as included and free", () => {
    const html = renderPricing();
    expect(html).toContain("Premium ◆ designs included — free for everyone");
    expect(html).toContain("Free plan does not include AI screenshot reading");
  });
});
