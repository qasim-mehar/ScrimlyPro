import { describe, expect, it } from "vitest";

import {
  FREE_AESTHETIC_IDS,
  lockedAestheticIds,
  selectableAestheticIds,
} from "@/lib/graphics/availability";
import { getTemplate, type AestheticId } from "@/lib/graphics";
import {
  VALID_TEMPLATE_IDS,
  validateSessionDraft,
  type SessionDraft,
} from "@/lib/sessions/input";

/**
 * S1/D8 graphics entitlement: FREE_AESTHETIC_IDS is a business constant; the
 * "free" tier narrows the picker to art-backed ∩ FREE; the default tier keeps
 * every existing caller identical (all graphics pins stay green); the wizard/
 * server validation rejects a paid skin for the free tier and accepts it for
 * trial/paid/admin; legacy template ids still resolve via getTemplate.
 */

const ALL_VARIANTS = ["standings", "mvp", "announcement"] as const;

function baseDraft(templateId: string): SessionDraft {
  return {
    name: "Entitlement Scrim",
    plannedMatches: 3,
    teamCount: 4,
    templateId,
    teams: [
      { name: "Alpha", logoUrl: null, slotNumber: null },
      { name: "Bravo", logoUrl: null, slotNumber: null },
      { name: "Charlie", logoUrl: null, slotNumber: null },
      { name: "Delta", logoUrl: null, slotNumber: null },
    ],
    orgId: "0123abcd-0000-4000-8000-00000000abcd",
  };
}

describe("FREE_AESTHETIC_IDS — the business constant", () => {
  it("holds exactly the first six registered art skins", () => {
    expect([...FREE_AESTHETIC_IDS]).toEqual([
      "pmpl-light",
      "neon-green",
      "challengers-red",
      "ewc-yellow",
      "onyx-green",
      "pmgc-crimson",
    ]);
  });

  it("every free id is art-backed for at least one variant (never a gradient-only row)", () => {
    for (const id of FREE_AESTHETIC_IDS) {
      expect(selectableAestheticIds().includes(id)).toBe(true);
    }
  });
});

describe("selectableAestheticIds — tier behavior", () => {
  it("default tier is unchanged by S1 (every existing caller identical)", () => {
    // The S1 edit must not alter the no-tier result: art-backed ids only.
    const all = selectableAestheticIds();
    expect(all.length).toBeGreaterThan(0);
    for (const variant of ALL_VARIANTS) {
      expect(selectableAestheticIds(variant).length).toBeGreaterThan(0);
    }
    // Default and explicit-"default" agree.
    expect(selectableAestheticIds(undefined, "default")).toEqual(all);
  });

  it('tier "free" = art-backed ∩ FREE set, per variant and overall', () => {
    const overallFree = selectableAestheticIds(undefined, "free");
    expect(overallFree).toEqual(
      selectableAestheticIds().filter((id) => FREE_AESTHETIC_IDS.includes(id)),
    );
    // At least one variant selection matches the per-variant intersection.
    for (const variant of ALL_VARIANTS) {
      const freeForVariant = selectableAestheticIds(variant, "free");
      expect(freeForVariant).toEqual(
        selectableAestheticIds(variant).filter((id) => FREE_AESTHETIC_IDS.includes(id)),
      );
      // Every free-for-variant id is also free overall (subset property).
      for (const id of freeForVariant) {
        expect(overallFree.includes(id)).toBe(true);
      }
    }
  });

  it("lockedAestheticIds = full selectable set minus the free set (only for free tier)", () => {
    expect(lockedAestheticIds(undefined, "default")).toEqual([]);
    const locked = lockedAestheticIds(undefined, "free");
    expect(locked).toEqual(
      selectableAestheticIds().filter((id) => !FREE_AESTHETIC_IDS.includes(id)),
    );
    // Locked ids are non-empty today (there are more art skins than free ones).
    expect(locked.length).toBeGreaterThan(0);
  });
});

describe("VALID_TEMPLATE_IDS — unchanged derivation", () => {
  it("still equals the default-tier selectable set", () => {
    expect(VALID_TEMPLATE_IDS).toEqual(selectableAestheticIds());
  });

  it("legacy/unknown template ids still resolve (fallback, never crash)", () => {
    // dev-dark-gold is a legacy seed id (not in the AestheticId union) —
    // getTemplate must fall back instead of crashing.
    const legacy = getTemplate("dev-dark-gold" as AestheticId);
    expect(legacy.backgrounds.standings).toBeDefined();
    const unknown = getTemplate("not-a-real-template" as AestheticId);
    expect(unknown.backgrounds.standings).toBeDefined();
  });
});

describe("validateSessionDraft — the allowed-template gate (server boundary)", () => {
  const FREE_ID = FREE_AESTHETIC_IDS[0]!;
  // A paid id: any selectable id outside the free set.
  const PAID_ID = lockedAestheticIds(undefined, "free")[0]!;

  it("free tier (allowed list) rejects a paid skin", () => {
    const allowed = selectableAestheticIds(undefined, "free");
    const issues = validateSessionDraft(baseDraft(PAID_ID), allowed);
    expect(issues.some((i) => i.field === "templateId")).toBe(true);
  });

  it("free tier accepts a free skin", () => {
    const allowed = selectableAestheticIds(undefined, "free");
    const issues = validateSessionDraft(baseDraft(FREE_ID), allowed);
    expect(issues.some((i) => i.field === "templateId")).toBe(false);
  });

  it("trial/paid/admin (undefined allowed list) accepts a paid skin", () => {
    const issues = validateSessionDraft(baseDraft(PAID_ID));
    expect(issues.some((i) => i.field === "templateId")).toBe(false);
  });

  it("the base registry check still applies inside an allowed list (bogus id rejected)", () => {
    const allowed = selectableAestheticIds(undefined, "free");
    const issues = validateSessionDraft(baseDraft("not-a-real-template"), allowed);
    expect(issues.some((i) => i.field === "templateId")).toBe(true);
  });

  it("the paid id used here is a real registered art skin (fixture honesty)", () => {
    expect(selectableAestheticIds().includes(PAID_ID)).toBe(true);
    expect(FREE_AESTHETIC_IDS.includes(PAID_ID as never)).toBe(false);
  });
});
