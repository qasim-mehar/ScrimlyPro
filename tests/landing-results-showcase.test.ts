import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

import ResultsShowcase from "@/components/landing/ResultsShowcase";
import {
  SHOWCASE_CHIPS,
  SHOWCASE_HEADLINE_LINES,
  SHOWCASE_POSTERS,
  SHOWCASE_SUB,
} from "@/lib/landing/results-showcase";

// Constructed obliquely so this literal never appears in the source tree
// the guard test below scans.
const OLD_HEADING = ["One upload,", "zero typos"].join(" ");

function read(relativePath: string): string {
  return readFileSync(relativePath, "utf8");
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** WCAG relative-luminance contrast ratio for two hex colors. */
function contrastRatio(hexA: string, hexB: string): number {
  const luminance = (hex: string): number => {
    const rgb = [0, 2, 4].map((i) => {
      const c = parseInt(hex.slice(1 + i, 3 + i), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  };
  const [hi, lo] = [luminance(hexA), luminance(hexB)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

describe("results-showcase posters data", () => {
  it("has exactly three posters: announcement left, standings center, mvp right", () => {
    expect(SHOWCASE_POSTERS).toHaveLength(3);
    expect(SHOWCASE_POSTERS.map((p) => p.id)).toEqual([
      "announcement",
      "standings",
      "mvp",
    ]);
    expect(SHOWCASE_POSTERS.map((p) => p.position)).toEqual([
      "left",
      "center",
      "right",
    ]);
    // One poster per GraphicVariant (lib/graphics/types.ts union).
    expect(read("lib/graphics/types.ts")).toContain(
      '"standings" | "mvp" | "announcement"',
    );
  });

  it("serves every poster as an optimized WebP under /landing/demo/ that exists on disk", () => {
    for (const poster of SHOWCASE_POSTERS) {
      expect(poster.src, poster.id).toMatch(/^\/landing\/demo\/[^/]+\.webp$/);
      const diskPath = join("public", poster.src);
      expect(existsSync(diskPath), `${poster.id} file ${diskPath}`).toBe(true);
    }
  });

  it("pins width/height to the real served WebP dimensions", async () => {
    for (const poster of SHOWCASE_POSTERS) {
      const meta = await sharp(join("public", poster.src)).metadata();
      expect(meta.format, poster.id).toBe("webp");
      expect({ width: meta.width, height: meta.height }, poster.id).toEqual({
        width: poster.width,
        height: poster.height,
      });
    }
  });

  it("gives every poster a non-empty, unique alt/label", () => {
    const alts = SHOWCASE_POSTERS.map((p) => p.alt);
    const labels = SHOWCASE_POSTERS.map((p) => p.label);
    for (const poster of SHOWCASE_POSTERS) {
      expect(poster.alt.trim(), poster.id).not.toBe("");
      expect(poster.label.trim(), poster.id).not.toBe("");
    }
    expect(new Set(alts).size).toBe(alts.length);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("keeps every served WebP <= 120 KB and the total <= 300 KB", () => {
    let total = 0;
    for (const poster of SHOWCASE_POSTERS) {
      const size = statSync(join("public", poster.src)).size;
      expect(size, `${poster.id} bytes`).toBeLessThanOrEqual(120 * 1024);
      total += size;
    }
    expect(total).toBeLessThanOrEqual(300 * 1024);
  });

  it("ships no PNG/JPG/JPEG anywhere under public/landing/", () => {
    const dir = "public/landing";
    expect(existsSync(dir)).toBe(true);
    const offenders = walk(dir).filter((f) =>
      /\.(png|jpe?g)$/i.test(f),
    );
    expect(offenders).toEqual([]);
  });

  it("matches the sharp optimizer manifest (masters in design-sources, served in public/)", () => {
    const manifest = JSON.parse(
      read("scripts/optimize-landing-demo-manifest.json"),
    ) as {
      files: Array<{
        src: string;
        path: string;
        master: string;
        width: number;
        height: number;
        quality: number;
        bytes: number;
      }>;
    };
    expect(manifest.files.map((f) => f.src).sort()).toEqual(
      SHOWCASE_POSTERS.map((p) => p.src).sort(),
    );
    for (const entry of manifest.files) {
      expect(entry.master.startsWith("design-sources/landing-demo/")).toBe(true);
      expect(existsSync(entry.master), entry.master).toBe(true);
      expect(existsSync(entry.path), entry.path).toBe(true);
      expect(entry.bytes).toBe(statSync(entry.path).size);
      const poster = SHOWCASE_POSTERS.find((p) => p.src === entry.src)!;
      expect({ width: entry.width, height: entry.height }).toEqual({
        width: poster.width,
        height: poster.height,
      });
    }
  });
});

describe("results-showcase copy", () => {
  it("uses the brief's headline and chips, without borrowing HowItWorks' headline", () => {
    expect(SHOWCASE_HEADLINE_LINES.join(" ")).toBe(
      "Every graphic your scrim needs. Ready to post.",
    );
    expect([...SHOWCASE_CHIPS]).toEqual([
      "1080 x 1620 PNG",
      "Ready for WhatsApp / Discord",
    ]);
    const allCopy = [
      ...SHOWCASE_HEADLINE_LINES,
      SHOWCASE_SUB,
      ...SHOWCASE_CHIPS,
    ].join(" ");
    expect(allCopy).not.toContain("Screenshots in. Scorecards out.");
  });

  it("pins the chip size to the real 1080x1620 export canvas", () => {
    expect(read("lib/graphics/aesthetics.ts")).toContain(
      "canvas: { w: 1080, h: 1620 }",
    );
  });

  it("makes no time, style-count, or free/paid claims", () => {
    const allCopy = [
      ...SHOWCASE_HEADLINE_LINES,
      SHOWCASE_SUB,
      ...SHOWCASE_CHIPS,
    ].join(" ");
    expect(allCopy).not.toMatch(
      /\bminutes?\b|\bseconds?\b|\bmins?\b|\binstant|\bfast\b|\bquick\b|\bswift\b/i,
    );
    expect(allCopy).not.toMatch(/\bfree\b|\bpaid\b|\bpremium\b/i);
    expect(allCopy).not.toMatch(/\d+\s+(styles|graphics|templates)/i);
  });
});

describe("ResultsShowcase render (SSR)", () => {
  const html = renderToStaticMarkup(h(ResultsShowcase));

  it("renders one labelled h2 and preserves the #features / #who anchors", () => {
    expect((html.match(/<h2[\s>]/g) ?? []).length).toBe(1);
    expect(html).toContain('aria-labelledby="results-showcase-heading"');
    expect(html).toContain("Every graphic your scrim needs.");
    expect(html).toContain("Ready to post.");
    // Hero + footer link here; the replaced section owned these anchors.
    expect(html).toContain('id="features"');
    expect(html).toContain('id="who"');
  });

  it("renders exactly three poster images with the data alts and dimensions", () => {
    const imgs = html.match(/<img\b[^>]*>/g) ?? [];
    expect(imgs).toHaveLength(3);
    for (const poster of SHOWCASE_POSTERS) {
      expect(html).toContain(`src="${poster.src}"`);
      expect(html).toContain(`alt="${poster.alt}"`);
      expect(html).toContain(`width="${poster.width}"`);
      expect(html).toContain(`height="${poster.height}"`);
    }
    for (const img of imgs) {
      expect(img).toMatch(/\balt="[^"]+"/);
    }
  });

  it("renders both floating chips", () => {
    for (const chip of SHOWCASE_CHIPS) {
      expect(html).toContain(chip);
    }
  });

  it("is server-rendered: only the reveal island carries 'use client'", () => {
    const section = read("components/landing/ResultsShowcase.tsx");
    const reveal = read(
      "components/landing/results-showcase/ResultsShowcaseReveal.tsx",
    );
    expect(section.startsWith('"use client"')).toBe(false);
    expect(reveal.startsWith('"use client"')).toBe(true);
    // The island observes once at the HowItWorks threshold, then disconnects.
    expect(reveal).toContain("threshold: 0.1");
    expect(reveal).toContain("observer.disconnect()");
    expect(reveal).toContain("useReducedMotion");
  });
});

describe("page composition", () => {
  it("swaps the old section for the showcase in the same slot (HowItWorks -> showcase -> Pricing)", () => {
    const page = read("app/page.tsx");
    expect(page).toContain(
      'import ResultsShowcase from "@/components/landing/ResultsShowcase";',
    );
    expect(page).toContain("<ResultsShowcase />");
    expect(page).not.toContain("BenefitsSection");
    const order = ["<Hero />", "<HowItWorks />", "<ResultsShowcase />", "<Pricing />"];
    const indexes = order.map((s) => page.indexOf(s));
    for (const [i, idx] of indexes.entries()) {
      expect(idx, order[i]).toBeGreaterThanOrEqual(0);
    }
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
  });

  it("removes the old section component and the old heading from the source", () => {
    expect(existsSync("components/landing/BenefitsSection.tsx")).toBe(false);
    expect(
      existsSync("components/landing/BenefitsSection.module.css"),
    ).toBe(false);
    for (const dir of ["app", "components", "lib"]) {
      for (const file of walk(dir)) {
        if (!/\.(ts|tsx|css)$/.test(file)) continue;
        expect(read(file), file).not.toContain(OLD_HEADING);
        expect(read(file), file).not.toContain("zero typos");
      }
    }
  });
});

describe("ResultsShowcase CSS guarantees (source)", () => {
  const css = read("components/landing/ResultsShowcase.module.css");

  it("clips horizontal overflow inside the section", () => {
    expect(css).toContain("overflow-x: clip");
  });

  it("forces the final state under prefers-reduced-motion and without JS", () => {
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("@media (scripting: none)");
    // Scope to the reduced-motion block only (up to the scripting block).
    const reducedStart = css.indexOf("@media (prefers-reduced-motion: reduce)");
    const reduced = css.slice(
      reducedStart,
      css.indexOf("@media (scripting: none)"),
    );
    expect(reduced).not.toBe("");
    // The static tilt is layout, not motion: it survives reduced motion,
    // but the hover lift and transitions do not.
    expect(reduced).toContain("transition: none");
    expect(reduced).toContain("rotate(var(--tilt))");
    // Chips keep their rotation even pre-hydration (data-inview=false).
    expect(reduced).toContain(".reveal .chip[data-reveal]");
    expect(reduced).toContain("rotate(var(--chip-tilt, 0deg))");
  });

  it("lifts posters on hover only on hover-capable devices", () => {
    expect(css).toContain("@media (hover: hover) and (pointer: fine)");
  });

  it("keeps body and chip text at WCAG AA contrast on the section surface", () => {
    const bg = css.match(/--bg:\s*(#[0-9a-f]{6})/i)?.[1];
    const body = css.match(/--body:\s*(#[0-9a-f]{6})/i)?.[1];
    const ink = css.match(/--ink:\s*(#[0-9a-f]{6})/i)?.[1];
    expect(bg).toBeTruthy();
    expect(body).toBeTruthy();
    expect(ink).toBeTruthy();
    expect(contrastRatio(body!, bg!)).toBeGreaterThanOrEqual(4.5);
    // Chips are ink text on the pill background declared in the CSS.
    const chipBg = css.match(/\.chip \{[^}]*?background:\s*(#[0-9a-f]{6})/i)?.[1];
    expect(chipBg, "chip background").toBeTruthy();
    expect(contrastRatio(ink!, chipBg!)).toBeGreaterThanOrEqual(4.5);
    // Headline ink on the section surface, and on its lime marker accent.
    expect(contrastRatio(ink!, bg!)).toBeGreaterThanOrEqual(4.5);
    const lime = css.match(/--lime:\s*(#[0-9a-f]{6})/i)?.[1];
    expect(lime, "accent lime").toBeTruthy();
    expect(contrastRatio(ink!, lime!)).toBeGreaterThanOrEqual(4.5);
  });
});
