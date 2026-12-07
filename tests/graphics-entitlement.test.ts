import { describe, expect, it } from "vitest";

import * as availability from "@/lib/graphics/availability";
import { selectableAestheticIds } from "@/lib/graphics/availability";
import { getTemplate, type AestheticId } from "@/lib/graphics";
import {
  VALID_TEMPLATE_IDS,
  validateSessionDraft,
  type SessionDraft,
} from "@/lib/sessions/input";

/**
 * Graphics are free for everyone (owner decision, supersedes S1/D8): there
 * is no free-tier graphics set and no locked set. Every art-backed skin is
 * selectable on every tier; the retired exports stay retired; session
 * validation accepts any selectable template and still rejects bogus ids;
 * legacy template ids still resolve via getTemplate.
 */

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

describe("retired graphics-locking exports", () => {
  it("FREE_AESTHETIC_IDS and lockedAestheticIds no longer exist", () => {
    expect("FREE_AESTHETIC_IDS" in availability).toBe(false);
    expect("lockedAestheticIds" in availability).toBe(false);
  });
});

describe("selectableAestheticIds — every tier gets every graphic", () => {
  it("the free tier equals the default tier (set and order), per variant and overall", () => {
    expect(selectableAestheticIds(undefined, "free")).toEqual(
      selectableAestheticIds(),
    );
    for (const variant of ["standings", "mvp", "announcement"] as const) {
      expect(selectableAestheticIds(variant, "free")).toEqual(
        selectableAestheticIds(variant),
      );
    }
  });
});

describe("VALID_TEMPLATE_IDS — the full art-backed set", () => {
  it("still equals the default-tier selectable set", () => {
    expect(VALID_TEMPLATE_IDS).toEqual(selectableAestheticIds());
  });

  it("legacy/unknown template ids still resolve (fallback, never crash)", () => {
    const legacy = getTemplate("dev-dark-gold" as AestheticId);
    expect(legacy.backgrounds.standings).toBeDefined();
    const unknown = getTemplate("not-a-real-template" as AestheticId);
    expect(unknown.backgrounds.standings).toBeDefined();
  });
});

describe("validateSessionDraft — no tier narrowing at creation", () => {
  it("accepts every selectable template (premium and plain alike)", () => {
    for (const id of selectableAestheticIds()) {
      const issues = validateSessionDraft(baseDraft(id));
      expect(
        issues.some((i) => i.field === "templateId"),
        id,
      ).toBe(false);
    }
  });

  it("still rejects a bogus template id", () => {
    const issues = validateSessionDraft(baseDraft("not-a-real-template"));
    expect(issues.some((i) => i.field === "templateId")).toBe(true);
  });
});
