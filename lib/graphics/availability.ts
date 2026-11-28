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
 * S1/D8 free-graphics business constant: the aesthetics a FREE-tier user may
 * pick. The OWNER edits this list in code (no admin surface — deliberate).
 * Initial set: the first six registered art skins. Gradients are never in
 * this set (they are never selectable — existing law). Skins outside it stay
 * VISIBLE in the picker (dimmed + PRO badge) — never hidden — and existing
 * sessions with paid skins keep rendering forever (legacy-row law).
 */
export const FREE_AESTHETIC_IDS: readonly AestheticId[] = [
  "pmpl-light",
  "neon-green",
  "challengers-red",
  "ewc-yellow",
  "onyx-green",
  "pmgc-crimson",
] as const;

export type SelectionTier = "default" | "free";

/** The ids that may be offered in the UI. With a variant: only skins that have
 *  art for THAT variant; without one: skins with art for at least one variant.
 *  The default tier keeps every existing caller identical; tier "free" narrows
 *  the result to the art-backed ∩ FREE set (S1/D8). */
export function selectableAestheticIds(
  variant?: GraphicVariant,
  tier: SelectionTier = "default",
): AestheticId[] {
  const artBacked = AESTHETIC_IDS.filter((id) =>
    variant
      ? hasArtForVariant(AESTHETICS[id]!, variant)
      : hasAnyArt(AESTHETICS[id]!),
  );
  if (tier !== "free") return artBacked;
  return artBacked.filter((id) => FREE_AESTHETIC_IDS.includes(id));
}

/** Initial selection for a picker — never boots into a hidden gradient skin. */
export function defaultAestheticId(variant?: GraphicVariant): AestheticId {
  return selectableAestheticIds(variant)[0] ?? "dark-gold";
}

/**
 * The skins a free-tier picker must render DIMMED with a PRO badge: the full
 * selectable set minus the free set. Empty for any other tier.
 */
export function lockedAestheticIds(
  variant?: GraphicVariant,
  tier: SelectionTier = "default",
): AestheticId[] {
  if (tier !== "free") return [];
  const free = new Set(selectableAestheticIds(variant, "free"));
  return selectableAestheticIds(variant).filter((id) => !free.has(id));
}
