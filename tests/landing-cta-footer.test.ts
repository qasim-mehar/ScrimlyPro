import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import CtaSection from "@/components/landing/CtaSection";
import SiteFooter from "@/components/site-footer";
import { WHATSAPP_URL } from "@/lib/contact";
import {
  FOOTER_CURRENT_YEAR,
  FOOTER_GROUPS,
  FOOTER_LEGAL_LINKS,
  FOOTER_SOCIALS,
} from "@/lib/landing/footer";

// next/font/google is a Next-runtime intrinsic; stub it like
// tests/api/role-landing.test.ts does for the landing tree.
vi.mock("next/font/google", () => {
  const stub = () => ({ variable: "--font-stub", style: { fontFamily: "stub" } });
  return { Source_Serif_4: stub };
});

function renderCta(): string {
  return renderToStaticMarkup(h(CtaSection));
}

function renderFooter(): string {
  return renderToStaticMarkup(h(SiteFooter));
}

/** Anchor ids that actually exist on the landing sections. */
function landingAnchorIds(): Set<string> {
  const files = [
    "components/landing/Hero.tsx",
    "components/landing/HowItWorks.tsx",
    "components/landing/BenefitsSection.tsx",
    "components/landing/Pricing.tsx",
    "components/landing/CtaSection.tsx",
  ];
  const ids = new Set<string>();
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const match of src.matchAll(/id="([^"]+)"/g)) ids.add(match[1]!);
  }
  return ids;
}

function allFooterLinks() {
  return [
    ...FOOTER_GROUPS.flatMap((group) => group.links),
    ...FOOTER_SOCIALS,
    ...FOOTER_LEGAL_LINKS,
  ];
}

/** WCAG 2.x relative-luminance contrast ratio for two #rrggbb colors. */
function contrastRatio(a: string, b: string): number {
  const luminance = (hex: string) => {
    const rgb = [0, 2, 4].map((i) => {
      const c = parseInt(hex.slice(1 + i, 3 + i), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

function cssToken(css: string, name: string): string {
  const match = css.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`token ${name} not found in CSS`);
  return match[1]!.toLowerCase();
}

/** The balanced block of the first `@media (<query>)` occurrence. */
function mediaBlock(css: string, query: string): string {
  const start = css.indexOf(`@media (${query})`);
  if (start < 0) throw new Error(`@media (${query}) not found`);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced @media (${query})`);
}

/** Declarations of the first rule whose selector is exactly `selector`. */
function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`rule ${selector} not found`);
  return match[1]!;
}

describe("LP-4 footer link data (lib/landing/footer)", () => {
  it("has the four real groups in order, with no Privacy (no /privacy route exists)", () => {
    expect(FOOTER_GROUPS.map((g) => g.heading)).toEqual([
      "Product",
      "Account",
      "Support",
      "Legal",
    ]);
    const hrefs = allFooterLinks().map((l) => l.href);
    expect(hrefs).not.toContain("/privacy");
    expect(hrefs.some((href) => href.includes("privacy"))).toBe(false);
  });

  it("every href is a real anchor, an on-disk route, or the WhatsApp constant — never '#'", () => {
    const anchorIds = landingAnchorIds();
    // The footer Product anchors and the CTA's #pilot must be real ids.
    expect(anchorIds.has("how-it-works")).toBe(true);
    expect(anchorIds.has("pricing")).toBe(true);
    expect(anchorIds.has("pilot")).toBe(true);

    for (const link of allFooterLinks()) {
      expect(link.label.trim()).not.toBe("");
      expect(link.href.trim()).not.toBe("");
      expect(link.href).not.toBe("#");
      if (link.href.startsWith("#")) {
        expect(anchorIds.has(link.href.slice(1)), `${link.href} must be a landing anchor id`).toBe(true);
      } else if (link.href.startsWith("/")) {
        expect(link.href.startsWith("//")).toBe(false);
        const page = join("app", link.href.slice(1), "page.tsx");
        expect(existsSync(page), `${link.href} must exist on disk (${page})`).toBe(true);
      } else {
        // External: only the repo's single WhatsApp constant.
        expect(link.href).toBe(WHATSAPP_URL);
        expect(link.href.startsWith("https://wa.me/")).toBe(true);
      }
    }
  });

  it("socials are exactly the repo's WhatsApp line — no invented handles", () => {
    expect(FOOTER_SOCIALS).toHaveLength(1);
    expect(FOOTER_SOCIALS[0]!.label).toBe("WhatsApp");
    expect(FOOTER_SOCIALS[0]!.href).toBe(WHATSAPP_URL);
    expect(FOOTER_SOCIALS[0]!.ariaLabel).toBeTruthy();
  });

  it("pins the expected real destinations per group", () => {
    const byHeading = Object.fromEntries(
      FOOTER_GROUPS.map((g) => [g.heading, g.links.map((l) => l.href)]),
    );
    expect(byHeading["Product"]).toEqual(["#how-it-works", "#pricing"]);
    expect(byHeading["Account"]).toEqual(["/login", "/signup"]);
    expect(byHeading["Support"]).toEqual([WHATSAPP_URL]);
    expect(byHeading["Legal"]).toEqual(["/terms"]);
    expect(FOOTER_LEGAL_LINKS.map((l) => l.href)).toEqual(["/terms"]);
  });
});

describe("LP-4 CTA section (render)", () => {
  it("renders the two-line headline, subtext, and the /signup pill", () => {
    const html = renderCta();
    expect(html).toContain('id="pilot"');
    expect(html).toContain('id="cta-heading"');
    // Order: "Ready to post" → sticker → "your" → second line.
    const order = ["Ready to post", "data-cta-sticker", "your", "next scrim results?"].map(
      (needle) => html.indexOf(needle),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The sticker slot must not glue the words together for assistive tech.
    expect(html.replace(/<[^>]+>/g, "")).toContain("Ready to post your next scrim results?");
    // Exactly two explicit line wrappers.
    expect(readFileSync("components/landing/CtaSection.tsx", "utf8").match(/headlineLine/g)).toHaveLength(2);
    expect(html).toContain("Upload your match screenshots");
    expect(html).toContain("standings, MVP and");
    expect(html).toContain('href="/signup"');
    expect(html).toContain("Get started");
  });

  it("makes no time or numeric claims", () => {
    const html = renderCta();
    expect(html.toLowerCase()).not.toContain("minutes");
    expect(html.toLowerCase()).not.toContain("seconds");
    const text = html.replace(/<[^>]+>/g, " ");
    expect(text).not.toMatch(/\d/);
  });

  it("the sticker is decorative: aria-hidden in markup and source, no image", () => {
    const html = renderCta();
    const stickerTag = html.match(/<span[^>]*data-cta-sticker[^>]*>/)?.[0] ?? "";
    expect(stickerTag).not.toBe("");
    expect(stickerTag).toContain('aria-hidden="true"');
    const stickerSrc = readFileSync("components/landing/CtaSticker.tsx", "utf8");
    expect(stickerSrc).toContain('aria-hidden="true"');
    expect(stickerSrc).not.toContain("next/image");
    const css = readFileSync("components/landing/CtaSection.module.css", "utf8");
    expect(css).toContain("clip-path");
    expect(css).toContain("pointer-events: none");
    expect(css).not.toMatch(/url\(/);
  });

  it("is server-rendered with only CtaReveal as the client island", () => {
    const section = readFileSync("components/landing/CtaSection.tsx", "utf8");
    const sticker = readFileSync("components/landing/CtaSticker.tsx", "utf8");
    const reveal = readFileSync("components/landing/CtaReveal.tsx", "utf8");
    expect(section.startsWith('"use client"')).toBe(false);
    expect(sticker.startsWith('"use client"')).toBe(false);
    expect(reveal.startsWith('"use client"')).toBe(true);
  });
});

describe("LP-4 SiteFooter (render + export contract)", () => {
  it("keeps the zero-prop default export", () => {
    expect(typeof SiteFooter).toBe("function");
    expect(SiteFooter.length).toBe(0);
    const src = readFileSync("components/site-footer.tsx", "utf8");
    expect(src).toContain("export default function SiteFooter()");
    expect(src.startsWith('"use client"')).toBe(false);
  });

  it("renders the brand panel, link columns, and copyright strip", () => {
    const html = renderFooter();
    expect(html).toContain("SCRIMLYPRO");
    expect(html).toContain("Follow us");
    expect(html).toContain(`© ${FOOTER_CURRENT_YEAR} ScrimlyPro. All rights reserved.`);
    expect(FOOTER_CURRENT_YEAR).toBe(new Date().getFullYear());
    for (const heading of ["Product", "Account", "Support", "Legal"]) {
      expect(html).toContain(heading);
    }
    expect(html).toContain('href="/terms"');
    expect(html).toContain('href="/login"');
    expect(html).toContain('href="/signup"');
    expect(html).toContain(`href="${WHATSAPP_URL}"`);
  });

  it("has no dead links and every anchor has discernible text or a label", () => {
    const html = renderFooter();
    const anchors = [...html.matchAll(/<a([^>]*)>([\s\S]*?)<\/a>/g)];
    expect(anchors.length).toBeGreaterThan(0);
    for (const [, attrs, inner] of anchors) {
      expect(attrs).not.toContain('href="#"');
      expect(attrs).not.toContain('href=""');
      const text = inner!.replace(/<[^>]+>/g, "").trim();
      const label = /aria-label="([^"]+)"/.exec(attrs!)?.[1];
      expect(text || label, `anchor needs text or aria-label: <a${attrs}>`).toBeTruthy();
    }
    // External anchors open safely in a new tab.
    for (const [, attrs] of anchors) {
      if (attrs!.includes("wa.me")) {
        expect(attrs).toContain('target="_blank"');
        expect(attrs).toContain('rel="noopener noreferrer"');
        expect(attrs).toContain("aria-label=");
      }
    }
  });

  it("headings stay in order after the CTA h2 (column headings are h3)", () => {
    const combined = renderCta() + renderFooter();
    const h2Index = combined.indexOf("<h2");
    const firstH3 = combined.indexOf("<h3");
    expect(h2Index).toBeGreaterThanOrEqual(0);
    expect(firstH3).toBeGreaterThan(h2Index);
    expect(combined.match(/<h3[\s>]/g)).toHaveLength(FOOTER_GROUPS.length);
    expect(combined.match(/<h1[\s>]/g)).toBeNull();
  });
});

describe("LP-4 a11y CSS + contrast tokens", () => {
  it("both modules ship reduced-motion final states, visible focus, and no-JS fallback (CTA)", () => {
    const ctaCss = readFileSync("components/landing/CtaSection.module.css", "utf8");
    const footerCss = readFileSync("components/site-footer.module.css", "utf8");
    for (const css of [ctaCss, footerCss]) {
      expect(css).toContain(":focus-visible");
      expect(css).toContain("overflow-x: clip");
    }

    // The final state must actually be declared inside each media block -
    // an empty block would pass a mere substring check.
    const ctaReduced = mediaBlock(ctaCss, "prefers-reduced-motion: reduce");
    expect(ctaReduced).toMatch(/opacity:\s*1/);
    expect(ctaReduced).toMatch(/animation:\s*none/);
    // The hover rule is more specific than the base one; it must be repeated.
    expect(ctaReduced).toContain(".btn:hover .btnArrow");

    const ctaNoJs = mediaBlock(ctaCss, "scripting: none");
    expect(ctaNoJs).toMatch(/opacity:\s*1/);
    expect(ctaNoJs).toMatch(/animation:\s*none/);

    const footerReduced = mediaBlock(footerCss, "prefers-reduced-motion: reduce");
    expect(footerReduced).toMatch(/transition:\s*none/);
  });

  it("contrast: dark text on the accent and muted links on the dark panel both pass 4.5:1", () => {
    const footerCss = readFileSync("components/site-footer.module.css", "utf8");
    const ctaCss = readFileSync("components/landing/CtaSection.module.css", "utf8");

    const accent = cssToken(footerCss, "--accent");
    const ink = cssToken(footerCss, "--ink");
    const accentMuted = cssToken(footerCss, "--accent-muted");
    const linkMuted = cssToken(footerCss, "--link-muted");
    const body = cssToken(footerCss, "--body");

    // Token mapping pins: globals --color-cta yellow, landing ink,
    // Pricing muted-dark, landing body gray.
    expect(accent).toBe("#ffd23f");
    expect(ink).toBe("#171712");
    expect(linkMuted).toBe("#ddd2bd");

    expect(contrastRatio(ink, accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(accentMuted, accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(linkMuted, ink)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(body, "#ffffff")).toBeGreaterThanOrEqual(4.5);

    // CTA button uses the same accent/ink pair.
    expect(cssToken(ctaCss, "--accent")).toBe(accent);
    expect(cssToken(ctaCss, "--ink")).toBe(ink);
    expect(cssToken(ctaCss, "--mint")).toBe("#d9e8bc");
    expect(contrastRatio(ink, cssToken(ctaCss, "--mint"))).toBeGreaterThanOrEqual(4.5);

    // The tested PAIRS must be the ones actually consumed by the rules -
    // otherwise a restyled selector could silently drop below 4.5:1.
    expect(ruleBody(footerCss, ".brandPanel")).toMatch(/background:\s*var\(--accent\)/);
    expect(ruleBody(footerCss, ".followLink")).toMatch(/color:\s*var\(--accent-muted\)/);
    expect(ruleBody(footerCss, ".linkPanel")).toMatch(/background:\s*var\(--ink\)/);
    expect(ruleBody(footerCss, ".groupLink")).toMatch(/color:\s*var\(--link-muted\)/);
    expect(ruleBody(footerCss, ".strip")).toMatch(/color:\s*var\(--body\)/);

    expect(ruleBody(ctaCss, ".root")).toMatch(/background:\s*#ffffff/);
    expect(ruleBody(ctaCss, ".sub")).toMatch(/color:\s*var\(--body\)/);
    expect(contrastRatio(cssToken(ctaCss, "--body"), "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(ruleBody(ctaCss, ".btn")).toMatch(/background:\s*var\(--accent\)/);
    expect(ruleBody(ctaCss, ".btn")).toMatch(/color:\s*var\(--ink\)/);
  });
});

describe("LP-4 page composition", () => {
  it("app/page.tsx renders CtaSection in the old ReserveSection slot; reserve files are gone", () => {
    const page = readFileSync("app/page.tsx", "utf8");
    expect(page).toContain("<CtaSection />");
    expect(page).not.toContain("ReserveSection");
    expect(existsSync("components/reserve-section.tsx")).toBe(false);
    expect(existsSync("components/reserve-section.module.css")).toBe(false);
  });
});
