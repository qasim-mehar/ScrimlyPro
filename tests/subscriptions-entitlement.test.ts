import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  addDays,
  defaultGrantDurationDays,
  deriveSubscriptionStatus,
  EXPIRING_WINDOW_DAYS,
  PLAN_DEFAULT_OCR_QUOTA,
  resolveEntitlement,
  SUBSCRIPTION_PLANS,
  type SubscriptionRow,
} from "@/lib/subscriptions/entitlement";

import {
  activeSubscription,
  DAY_MS,
  expiredSubscription,
  expiringSubscription,
  iso,
  makeSubscription,
  NO_SUBSCRIPTION,
  NOW,
  revokedWithCredits,
  USER_A,
} from "./helpers/subscriptions";

/**
 * S2 entitlement matrix: admin override; paid (active, expiring,
 * expired-by-1ms, revoked) for any plan; no row → free (no trial fallback);
 * deriveSubscriptionStatus boundaries; addDays week math.
 */

describe("resolveEntitlement — tier matrix", () => {
  it("platform-admin override → unlimited, regardless of any row", () => {
    const admin = resolveEntitlement({
      sub: expiredSubscription(),
      now: NOW,
      isPlatformAdmin: true,
    });
    expect(admin.tier).toBe("admin");
    expect(admin.aiEnabled).toBe(true);
    expect(admin.ocrAllowance).toBeNull();
    expect(admin.legacyAllGraphics).toBe(true);
    expect(admin.expiringAt).toBeNull();
  });

  it("paid: active row → allowance = ocr_quota, window = period_started_at", () => {
    const sub = activeSubscription({ ocrQuota: 750 });
    const ent = resolveEntitlement({ sub, now: NOW, isPlatformAdmin: false });
    expect(ent.tier).toBe("paid");
    expect(ent.aiEnabled).toBe(true);
    expect(ent.ocrAllowance).toBe(750);
    expect(ent.ocrWindowStart).toEqual(new Date(sub.periodStartedAt));
    expect(ent.expiringAt).toEqual(new Date(sub.expiresAt));
    expect(ent.legacyAllGraphics).toBe(true);
  });

  it("paid: inside the expiring window is STILL paid (expiring is derived, not a tier)", () => {
    const ent = resolveEntitlement({
      sub: expiringSubscription(),
      now: NOW,
      isPlatformAdmin: false,
    });
    expect(ent.tier).toBe("paid");
    expect(ent.aiEnabled).toBe(true);
  });

  it("paid expired-by-1ms → FREE (403 path): a lapsed row is a cancel, never a trial fallback (D4)", () => {
    const sub = activeSubscription({ expiresAt: iso(-1) });
    const ent = resolveEntitlement({ sub, now: NOW, isPlatformAdmin: false });
    expect(ent.tier).toBe("free");
    expect(ent.aiEnabled).toBe(false);
    expect(ent.legacyAllGraphics).toBe(false);
    expect(ent.expiringAt).toBeNull();
  });

  it("revoked row → FREE even with a future expiry (revoke must mean something)", () => {
    const ent = resolveEntitlement({
      sub: revokedWithCredits(),
      now: NOW,
      isPlatformAdmin: false,
    });
    expect(ent.tier).toBe("free");
    expect(ent.aiEnabled).toBe(false);
    // Frozen credits never leak into the free-tier entitlement.
    expect(ent.ocrAllowance).toBeNull();
  });

  it("no row → FREE (there is no trial tier): no AI, no allowance, free graphics", () => {
    const ent = resolveEntitlement({
      sub: NO_SUBSCRIPTION,
      now: NOW,
      isPlatformAdmin: false,
    });
    expect(ent.tier).toBe("free");
    expect(ent.aiEnabled).toBe(false);
    expect(ent.ocrAllowance).toBeNull();
    expect(ent.expiringAt).toBeNull();
    expect(ent.legacyAllGraphics).toBe(false);
  });

  it("any active plan is paid: weekly and trial-weekly carry the row's quota", () => {
    for (const plan of ["weekly", "trial-weekly"] as const) {
      const sub = activeSubscription({ plan, ocrQuota: 150 });
      const ent = resolveEntitlement({ sub, now: NOW, isPlatformAdmin: false });
      expect(ent.tier).toBe("paid");
      expect(ent.aiEnabled).toBe(true);
      expect(ent.ocrAllowance).toBe(150);
      expect(ent.legacyAllGraphics).toBe(true);
    }
  });

  it("no row is free, and a revoked row is free too — neither falls back to a trial", () => {
    const noRow = resolveEntitlement({
      sub: null,
      now: NOW,
      isPlatformAdmin: false,
    });
    const revokedRow = resolveEntitlement({
      sub: revokedWithCredits(),
      now: NOW,
      isPlatformAdmin: false,
    });
    expect(noRow.tier).toBe("free");
    expect(noRow.aiEnabled).toBe(false);
    expect(revokedRow.tier).toBe("free");
    expect(revokedRow.aiEnabled).toBe(false);
  });
});

describe("deriveSubscriptionStatus — boundaries (D4: 'expired' is never stored)", () => {
  it("none for a missing row", () => {
    expect(deriveSubscriptionStatus(null, NOW)).toBe("none");
  });

  it("revoked dominates, whatever the dates say", () => {
    const sub = revokedWithCredits({ expiresAt: iso(30 * DAY_MS) });
    expect(deriveSubscriptionStatus(sub, NOW)).toBe("revoked");
  });

  it("expired: expires_at ≤ now (by 1ms) on a stored-active row", () => {
    const sub = activeSubscription({ expiresAt: iso(-1) });
    expect(deriveSubscriptionStatus(sub, NOW)).toBe("expired");
    expect(sub.status).toBe("active"); // never stored as 'expired'
  });

  it("expiring at EXACTLY 7 days left (inclusive boundary)", () => {
    const sub = activeSubscription({ expiresAt: iso(EXPIRING_WINDOW_DAYS * DAY_MS) });
    expect(deriveSubscriptionStatus(sub, NOW)).toBe("expiring");
  });

  it("active one ms past the 7-day boundary", () => {
    const sub = activeSubscription({
      expiresAt: iso(EXPIRING_WINDOW_DAYS * DAY_MS + 1),
    });
    expect(deriveSubscriptionStatus(sub, NOW)).toBe("active");
  });

  it("plain active with 30 days left", () => {
    expect(deriveSubscriptionStatus(activeSubscription(), NOW)).toBe("active");
  });
});

describe("addDays — weekly term (S2)", () => {
  it("Feb 26 2028 + 7 days → Mar 4 2028 (leap-year crossing)", () => {
    const feb26 = new Date("2028-02-26T10:30:00.000Z");
    expect(addDays(feb26, 7).toISOString()).toBe("2028-03-04T10:30:00.000Z");
  });

  it("non-leap year crosses the month boundary correctly (Feb 26 2027 + 7 → Mar 5)", () => {
    const feb26 = new Date("2027-02-26T00:00:00.000Z");
    expect(addDays(feb26, 7).toISOString()).toBe("2027-03-05T00:00:00.000Z");
  });

  it("preserves time-of-day across a year boundary", () => {
    const dec31 = new Date("2026-12-31T23:59:59.500Z");
    expect(addDays(dec31, 7).toISOString()).toBe("2027-01-07T23:59:59.500Z");
  });

  it("whole days only: fractional input is truncated (deterministic term)", () => {
    const base = new Date("2026-06-15T10:30:00.000Z");
    expect(addDays(base, 7.9).toISOString()).toBe(
      new Date(base.getTime() + 7 * DAY_MS).toISOString(),
    );
  });
});

describe("fixture sanity", () => {
  it("the five canonical fixtures hold their shapes", () => {
    const rows: Array<SubscriptionRow | null> = [
      activeSubscription(),
      expiringSubscription(),
      expiredSubscription(),
      revokedWithCredits(),
      null,
    ];
    expect(deriveSubscriptionStatus(rows[0], NOW)).toBe("active");
    expect(deriveSubscriptionStatus(rows[1], NOW)).toBe("expiring");
    expect(deriveSubscriptionStatus(rows[2], NOW)).toBe("expired");
    expect(deriveSubscriptionStatus(rows[3], NOW)).toBe("revoked");
    expect(deriveSubscriptionStatus(rows[4], NOW)).toBe("none");
    const revoked = rows[3] as SubscriptionRow;
    expect(revoked.creditDays).toBe(10);
    expect(revoked.creditOcr).toBe(137);
    // makeSubscription defaults always produce a full row for USER_A.
    expect(makeSubscription().userId).toBe(USER_A);
  });
});

describe("S2 plan catalogue — quota + term defaults", () => {
  it("plans are monthly / weekly / trial-weekly", () => {
    expect(SUBSCRIPTION_PLANS).toEqual(["monthly", "weekly", "trial-weekly"]);
  });

  it("OCR defaults: monthly 600, weekly + trial-weekly 150", () => {
    expect(PLAN_DEFAULT_OCR_QUOTA).toEqual({
      monthly: 600,
      weekly: 150,
      "trial-weekly": 150,
    });
  });

  it("default grant terms: monthly 30 days, weekly plans 7 days", () => {
    expect(defaultGrantDurationDays("monthly")).toBe(30);
    expect(defaultGrantDurationDays("weekly")).toBe(7);
    expect(defaultGrantDurationDays("trial-weekly")).toBe(7);
  });
});

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? productionFiles(path) : [path];
  });
}

describe("legacyAllGraphics is reporting-only", () => {
  it("no production module outside the entitlement definition consults it", () => {
    const files = [
      ...productionFiles("lib"),
      ...productionFiles("app"),
      ...productionFiles("components"),
    ].filter(
      (file) =>
        /\.(ts|tsx)$/.test(file) && file !== "lib/subscriptions/entitlement.ts",
    );
    const offenders = files.filter((file) =>
      readFileSync(file, "utf8").includes("legacyAllGraphics"),
    );
    expect(offenders).toEqual([]);
  });
});
