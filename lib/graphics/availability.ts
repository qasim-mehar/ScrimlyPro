import { AESTHETIC_IDS, AESTHETICS } from "./aesthetics";
import type { AestheticId, GraphicVariant, TemplateConfig } from "./types";

const VARIANTS: readonly GraphicVariant[] = ["standings", "mvp", "announcement"];

/** A variant is selectable only when it is backed by a real template image.
 *  Gradient backgrounds are internal fallbacks (legacy rows, dev tools), never
 *  an option the user can pick and export. */
export function hasArtForVariant(
  config: TemplateConfig,
  variant: GraphicVariant,
): boolean {
  return config.backgrounds[variant].type === "image";
}

/** True when at least one of the three variants has real art. */
export function hasAnyArt(config: TemplateConfig): boolean {
  return VARIANTS.some((variant) => hasArtForVariant(config, variant));
}

/**
 * Premium-but-free ordering (owner decision): every graphic is free for
 * everyone; these skins are PREMIUM DESIGNS shown FIRST in their picker and
 * marked with a diamond meaning "premium design, still free". The lists are
 * per-variant, exact, and ordered — every id here has art for its variant
 * (pinned by tests/graphics-premium-free.test.ts). An id listed for one
 * variant is NOT premium in any other variant.
 */
export const PREMIUM_FREE_BY_VARIANT: Record<
  GraphicVariant,
  readonly AestheticId[]
> = {
  standings: [
    "pmgc-crimson",
    "pmsl-cobalt",
    "ewc-teal",
    "pmgo-brazil-green",
    "pmhi-crimson",
    "pmsl-csa-amber",
  ] as const,
  announcement: ["rundown-orange", "varsity-yellow"] as const,
  mvp: ["esports-clash", "urban-slate"] as const,
};

/** Premium-first lists in a single order for the no-variant (all-art) view:
 *  standings, then announcement, then MVP — the §2.1 listing order. */
const PREMIUM_FREE_ALL: readonly AestheticId[] = [
  ...PREMIUM_FREE_BY_VARIANT.standings,
  ...PREMIUM_FREE_BY_VARIANT.announcement,
  ...PREMIUM_FREE_BY_VARIANT.mvp,
];

/**
 * True when `id` is a premium design for `variant` (diamond-marked, first in
 * its picker, still free). Without a variant: true when the id is premium in
 * ANY variant — note an id premium for standings is never premium for mvp.
 */
export function isPremiumFreeAesthetic(
  id: AestheticId,
  variant?: GraphicVariant,
): boolean {
  if (variant) return PREMIUM_FREE_BY_VARIANT[variant].includes(id);
  return PREMIUM_FREE_ALL.includes(id);
}

export type SelectionTier = "default" | "free";

/** Premium ids first (pinned order, art-backed only), then the rest of the
 *  art-backed set in registry order. The selectable SET is unchanged by
 *  ordering — only positions move. */
function premiumFirstReorder(
  artBacked: AestheticId[],
  premiumOrder: readonly AestheticId[],
): AestheticId[] {
  const premium = premiumOrder.filter((id) => artBacked.includes(id));
  const rest = artBacked.filter((id) => !premium.includes(id));
  return [...premium, ...rest];
}

/** The ids that may be offered in the UI. With a variant: only skins that have
 *  art for THAT variant; without one: skins with art for at least one variant.
 *  Every graphic is free for everyone — the `tier` parameter is retained for
 *  caller compatibility only and no longer narrows the set: both tiers return
 *  the full art-backed set, premium-first ordered. */
export function selectableAestheticIds(
  variant?: GraphicVariant,
  tier: SelectionTier = "default",
): AestheticId[] {
  void tier;
  const artBacked = AESTHETIC_IDS.filter((id) =>
    variant
      ? hasArtForVariant(AESTHETICS[id]!, variant)
      : hasAnyArt(AESTHETICS[id]!),
  );
  return premiumFirstReorder(
    artBacked,
    variant ? PREMIUM_FREE_BY_VARIANT[variant] : PREMIUM_FREE_ALL,
  );
}

/** Initial selection for a picker — never boots into a hidden gradient skin.
 *  With a variant this is its first premium design; without one it is the
 *  first standings premium design. */
export function defaultAestheticId(variant?: GraphicVariant): AestheticId {
  return selectableAestheticIds(variant)[0] ?? "dark-gold";
}
