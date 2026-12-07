import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import HowItWorks from "@/components/landing/HowItWorks";
import {
  HOW_IT_WORKS_CTA_HREF,
  HOW_IT_WORKS_HEADLINE,
  HOW_IT_WORKS_STEPS,
} from "@/lib/landing/how-it-works";

function read(relativePath: string): string {
  return readFileSync(relativePath, "utf8");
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

describe("how-it-works copy data", () => {
  it("has exactly three steps in upload / choose / download order", () => {
    expect(HOW_IT_WORKS_STEPS.map((s) => s.id)).toEqual([
      "upload",
      "choose",
      "download",
    ]);
    expect(HOW_IT_WORKS_STEPS.map((s) => s.tone)).toEqual([
      "purple",
      "yellow",
      "orange",
    ]);
  });

  it("has non-empty copy on every field of every step", () => {
    expect(HOW_IT_WORKS_HEADLINE.trim().length).toBeGreaterThan(0);
    for (const step of HOW_IT_WORKS_STEPS) {
      for (const field of ["tab", "count", "caption", "description"] as const) {
        expect(step[field].trim(), `${step.id}.${field}`).not.toBe("");
      }
    }
  });

  it("pins step 2's count and labels to the real graphic variants", () => {
    // lib/graphics/types.ts: GraphicVariant = "standings" | "mvp" | "announcement".
    // No runtime variant list is exported, so the count is pinned literally.
    expect(read("lib/graphics/types.ts")).toContain(
      '"standings" | "mvp" | "announcement"',
    );
    const choose = HOW_IT_WORKS_STEPS[1];
    expect(choose.count).toBe("3 graphics");
    expect(choose.description).toContain("Standings");
    expect(choose.description).toContain("MVP");
    expect(choose.description).toContain("Announcement");
  });

  it("pins step 3's count to the real 1080x1620 export canvas", () => {
    // lib/graphics/aesthetics.ts registers canvas: { w: 1080, h: 1620 }.
    expect(read("lib/graphics/aesthetics.ts")).toContain(
      "canvas: { w: 1080, h: 1620 }",
    );
    expect(HOW_IT_WORKS_STEPS[2].count).toBe("1080x1620");
  });

  it("targets the same href as Hero's primary CTA", () => {
    const heroSrc = read("components/landing/Hero.tsx");
    const heroCta = heroSrc.match(/heroCta\} href="([^"]+)"/);
    expect(heroCta, "Hero primary CTA href").not.toBeNull();
    expect(HOW_IT_WORKS_CTA_HREF).toBe(heroCta![1]);
  });
});

describe("HowItWorks render (SSR)", () => {
  const html = renderToStaticMarkup(h(HowItWorks));

  it("renders exactly one h2 inside a labelled section", () => {
    expect((html.match(/<h2[\s>]/g) ?? []).length).toBe(1);
    expect(html).toContain('aria-labelledby="how-it-works-heading"');
    expect(html).toContain('id="how-it-works-heading"');
    expect(html).toContain("Screenshots in.");
    expect(html).toContain("Scorecards out.");
  });

  it("renders one ordered list with three steps, each announced 1..3 of 3", () => {
    expect((html.match(/<ol[\s>]/g) ?? []).length).toBe(1);
    expect((html.match(/<li[\s>]/g) ?? []).length).toBe(3);
    expect(html).toContain("Step 1 of 3");
    expect(html).toContain("Step 2 of 3");
    expect(html).toContain("Step 3 of 3");
    for (const step of HOW_IT_WORKS_STEPS) {
      expect(html).toContain(step.tab);
      expect(html).toContain(step.caption);
      expect(html).toContain(step.description);
    }
  });

  it("keeps every illustration decorative and ships no img without alt", () => {
    const svgs = html.match(/<svg\b[^>]*>/g) ?? [];
    expect(svgs.length).toBe(3);
    for (const svg of svgs) {
      expect(svg).toContain('aria-hidden="true"');
    }
    const imgs = html.match(/<img\b[^>]*>/g) ?? [];
    for (const img of imgs) {
      expect(img).toMatch(/\balt=/);
    }
    expect(imgs.length).toBe(0);
  });

  it("renders the CTA as a link to Hero's primary target", () => {
    expect(html).toContain(`href="${HOW_IT_WORKS_CTA_HREF}"`);
    expect(html).toContain("Get started");
  });
});

describe("HowItWorks CSS guarantees (source)", () => {
  it("forces the final state under prefers-reduced-motion", () => {
    for (const file of [
      "components/landing/HowItWorks.module.css",
      "components/landing/how-it-works/StepCard.module.css",
    ]) {
      expect(read(file), file).toContain(
        "@media (prefers-reduced-motion: reduce)",
      );
    }
  });

  it("clips horizontal overflow inside the section", () => {
    expect(read("components/landing/HowItWorks.module.css")).toContain(
      "overflow-x: clip",
    );
  });

  it("keeps every note caption and the tab counts at WCAG AA contrast", () => {
    const css = read(
      "components/landing/how-it-works/StepCard.module.css",
    );
    // Near-black caption text on each flat note fill must reach 4.5:1.
    for (const tone of ["Purple", "Yellow", "Orange"]) {
      const m = css.match(
        new RegExp(`\\.tone${tone} \\.note \\{[^}]*?(#[0-9a-f]{6})`, "i"),
      );
      expect(m, `${tone} note fill`).not.toBeNull();
      expect(
        contrastRatio(m![1], "#111111"),
        `${tone} caption`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    const rootCss = read("components/landing/HowItWorks.module.css");
    const bg = rootCss.match(/--bg:\s*(#[0-9a-f]{6})/i);
    const count = css.match(/\.count \{[^}]*?color:\s*(#[0-9a-f]{6})/i);
    expect(bg, "section surface").not.toBeNull();
    expect(count, "tab count color").not.toBeNull();
    expect(contrastRatio(count![1], bg![1])).toBeGreaterThanOrEqual(4.5);
  });

  it("overrides the stroke draw-on inside prefers-reduced-motion", () => {
    const css = read("components/landing/HowItWorks.module.css");
    const reduced = css.slice(
      css.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(reduced).not.toBe("");
    // Must re-state the data-inview draw selector (equal specificity,
    // later order wins) and keep data-draw="false" shapes excluded so
    // the dotted arc stays dotted.
    expect(reduced).toContain(':not([data-draw="false"])');
    expect(reduced).toContain("animation: none");
  });

  it("shows the final state when scripting is unavailable", () => {
    expect(read("components/landing/HowItWorks.module.css")).toContain(
      "@media (scripting: none)",
    );
  });
});
