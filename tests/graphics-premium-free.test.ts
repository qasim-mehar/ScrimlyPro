import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AestheticChips } from "@/components/graphics/AestheticChips";
import {
  AESTHETICS,
  AESTHETIC_IDS,
  defaultAestheticId,
  selectableAestheticIds,
  type GraphicVariant,
} from "@/lib/graphics";
import {
  PREMIUM_FREE_BY_VARIANT,
  isPremiumFreeAesthetic,
} from "@/lib/graphics/availability";

/** Exact §2.1 premium lists — pinned here independently of the source so a
 *  typo in either place fails loudly. */
const EXPECTED_PREMIUM: Record<GraphicVariant, readonly string[]> = {
  standings: [
    "pmgc-crimson",
    "pmsl-cobalt",
    "ewc-teal",
    "pmgo-brazil-green",
    "pmhi-crimson",
    "pmsl-csa-amber",
  ],
  announcement: ["rundown-orange", "varsity-yellow"],
  mvp: ["esports-clash", "urban-slate"],
};

const VARIANTS = ["standings", "mvp", "announcement"] as const;

describe("PREMIUM_FREE_BY_VARIANT — pinned lists", () => {
  it("matches the owner-decided lists exactly, per variant", () => {
    for (const variant of VARIANTS) {
      expect([...PREMIUM_FREE_BY_VARIANT[variant]]).toEqual([
        ...EXPECTED_PREMIUM[variant],
      ]);
    }
  });

  it("every premium id has art for its variant and is selectable there", () => {
    for (const variant of VARIANTS) {
      for (const id of EXPECTED_PREMIUM[variant]!) {
        expect(
          AESTHETICS[id as keyof typeof AESTHETICS]!.backgrounds[variant].type,
          `${id}/${variant}`,
        ).toBe("image");
        expect(selectableAestheticIds(variant)).toContain(id);
      }
    }
  });
});

describe("premium-first ordering in selectableAestheticIds", () => {
  it("premium ids occupy the first positions, in pinned order, per variant", () => {
    for (const variant of VARIANTS) {
      const ids = selectableAestheticIds(variant);
      expect(ids.slice(0, EXPECTED_PREMIUM[variant]!.length)).toEqual([
        ...EXPECTED_PREMIUM[variant],
      ]);
    }
  });

  it("non-premium ids follow in registry order (stable, set unchanged)", () => {
    for (const variant of VARIANTS) {
      const ids = selectableAestheticIds(variant);
      const premium = new Set(EXPECTED_PREMIUM[variant]);
      const registryOrder = AESTHETIC_IDS.filter(
        (id) =>
          AESTHETICS[id]!.backgrounds[variant].type === "image" &&
          !premium.has(id),
      );
      expect(ids.slice(EXPECTED_PREMIUM[variant]!.length)).toEqual(
        registryOrder,
      );
    }
  });

  it("free tier and default tier return the identical full set", () => {
    for (const variant of VARIANTS) {
      expect(selectableAestheticIds(variant, "free")).toEqual(
        selectableAestheticIds(variant),
      );
      expect(new Set(selectableAestheticIds(variant, "free"))).toEqual(
        new Set(selectableAestheticIds(variant)),
      );
    }
    expect(selectableAestheticIds(undefined, "free")).toEqual(
      selectableAestheticIds(),
    );
  });

  it("no-variant ordering is premium union first (standings, announcement, mvp)", () => {
    const ids = selectableAestheticIds();
    expect(ids.slice(0, 10)).toEqual([
      ...EXPECTED_PREMIUM.standings,
      ...EXPECTED_PREMIUM.announcement,
      ...EXPECTED_PREMIUM.mvp,
    ]);
  });

  it("defaultAestheticId(variant) is the first premium id for that variant", () => {
    for (const variant of VARIANTS) {
      expect(defaultAestheticId(variant)).toBe(EXPECTED_PREMIUM[variant]![0]);
    }
    expect(defaultAestheticId()).toBe("pmgc-crimson");
  });
});

describe("isPremiumFreeAesthetic — per-variant marking", () => {
  it("marks premium ids in their own variant only", () => {
    expect(isPremiumFreeAesthetic("pmgc-crimson", "standings")).toBe(true);
    expect(isPremiumFreeAesthetic("pmgc-crimson", "mvp")).toBe(false);
    expect(isPremiumFreeAesthetic("pmgc-crimson", "announcement")).toBe(false);
    expect(isPremiumFreeAesthetic("esports-clash", "mvp")).toBe(true);
    expect(isPremiumFreeAesthetic("esports-clash", "standings")).toBe(false);
    expect(isPremiumFreeAesthetic("rundown-orange", "announcement")).toBe(true);
    expect(isPremiumFreeAesthetic("rundown-orange", "standings")).toBe(false);
  });

  it("without a variant, marks any premium id — and no plain id", () => {
    expect(isPremiumFreeAesthetic("urban-slate")).toBe(true);
    expect(isPremiumFreeAesthetic("pmsl-csa-amber")).toBe(true);
    expect(isPremiumFreeAesthetic("pmpl-light")).toBe(false);
    expect(isPremiumFreeAesthetic("dark-gold")).toBe(false);
  });
});

describe("AestheticChips — premium diamond, no Pro gating", () => {
  function renderChips(variant: GraphicVariant): string {
    return renderToStaticMarkup(
      h(AestheticChips, {
        variant,
        activeId: selectableAestheticIds(variant)[0]!,
        onSelect: () => {},
      }),
    );
  }

  it("premium chips carry the diamond + premium/free aria-label (standings)", () => {
    const html = renderChips("standings");
    expect(html).toContain("PMGC Crimson — premium design, free for everyone");
    expect(html).toContain('title="Premium design, free for everyone"');
    // the diamond is an aria-hidden svg next to the name (§7: text redundancy)
    expect(html).toContain('aria-hidden="true"');
  });

  it("premium-first order is visible in the rendered chip order (mvp)", () => {
    const html = renderChips("mvp");
    const clash = html.indexOf("Esports Clash");
    const urban = html.indexOf("Urban Slate");
    const challengers = html.indexOf("Challengers Red");
    expect(clash).toBeGreaterThan(-1);
    expect(clash).toBeLessThan(urban);
    expect(urban).toBeLessThan(challengers);
  });

  it("no chip renders a Pro badge or upgrade hint anywhere", () => {
    for (const variant of VARIANTS) {
      const html = renderChips(variant);
      expect(html).not.toContain("Pro aesthetic");
      expect(html).not.toContain(">Pro<");
      expect(html).not.toContain("Upgrade on WhatsApp");
      expect(html).not.toContain("aria-disabled");
    }
  });
});
