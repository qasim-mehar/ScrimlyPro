import { describe, expect, it } from "vitest";

import {
  deriveSubscriptionStatus,
  EXPIRING_WINDOW_DAYS,
  monthStart,
  resolveEntitlement,
  TRIAL_ENDS_AT,
  TRIAL_OCR_QUOTA,
  trialDaysLeft,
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
 * S1 entitlement tier matrix (§5 acceptance): admin override; paid (active,
 * expiring, expired-by-1ms, revoked); trial (one ms each side of the Karachi
 * midnight 2027-01-01); free after trial with and without a revoked row;
 * deriveSubscriptionStatus boundaries; trialDaysLeft; monthStart.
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
    expect(admin.allGraphics).toBe(true);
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
    expect(ent.allGraphics).toBe(true);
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
    expect(ent.allGraphics).toBe(false);
    expect(ent.expiringAt).toBeNull();
  });

  it("revoked row → FREE even mid-trial (revoke must mean something)", () => {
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

  it("no row before the trial end → trial (500/month, calendar window)", () => {
    const ent = resolveEntitlement({
      sub: NO_SUBSCRIPTION,
      now: NOW,
      isPlatformAdmin: false,
    });
    expect(ent.tier).toBe("trial");
    expect(ent.aiEnabled).toBe(true);
    expect(ent.ocrAllowance).toBe(TRIAL_OCR_QUOTA);
    expect(ent.expiringAt).toEqual(TRIAL_ENDS_AT);
    expect(ent.ocrWindowStart).toEqual(monthStart(NOW));
  });

  it("trial: one ms before the Karachi midnight → trial; one ms after → free", () => {
    const justBefore = new Date(TRIAL_ENDS_AT.getTime() - 1);
    const exactlyAt = new Date(TRIAL_ENDS_AT.getTime());
    const justAfter = new Date(TRIAL_ENDS_AT.getTime() + 1);
    expect(
      resolveEntitlement({ sub: null, now: justBefore, isPlatformAdmin: false }).tier,
    ).toBe("trial");
    expect(
      resolveEntitlement({ sub: null, now: exactlyAt, isPlatformAdmin: false }).tier,
    ).toBe("free");
    expect(
      resolveEntitlement({ sub: null, now: justAfter, isPlatformAdmin: false }).tier,
    ).toBe("free");
  });

  it("free after the trial: no row, and revoked row, are both free", () => {
    const afterTrial = new Date(TRIAL_ENDS_AT.getTime() + DAY_MS);
    const noRow = resolveEntitlement({
      sub: null,
      now: afterTrial,
      isPlatformAdmin: false,
    });
    const revokedRow = resolveEntitlement({
      sub: revokedWithCredits(),
      now: afterTrial,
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

describe("trialDaysLeft — ceil of whole UTC days, floored at 0", () => {
  it("a full month out", () => {
    // NOW → 2027-01-01T00:00+05:00 (= 2026-12-31T19:00Z).
    const raw = (TRIAL_ENDS_AT.getTime() - NOW.getTime()) / DAY_MS;
    expect(trialDaysLeft(NOW)).toBe(Math.ceil(raw));
  });

  it("1 ms before midnight → 1 day", () => {
    expect(trialDaysLeft(new Date(TRIAL_ENDS_AT.getTime() - 1))).toBe(1);
  });

  it("exactly at midnight → 0", () => {
    expect(trialDaysLeft(TRIAL_ENDS_AT)).toBe(0);
  });

  it("after midnight → 0 (never negative)", () => {
    expect(trialDaysLeft(new Date(TRIAL_ENDS_AT.getTime() + 90 * DAY_MS))).toBe(0);
  });
});

describe("monthStart — UTC calendar window", () => {
  it("starts at the first instant of the current UTC month", () => {
    expect(monthStart(NOW).toISOString()).toBe("2026-06-01T00:00:00.000Z");
  });

  it("month boundary: first instant of a month maps to itself", () => {
    const june1 = new Date("2026-06-01T00:00:00.000Z");
    expect(monthStart(june1).toISOString()).toBe("2026-06-01T00:00:00.000Z");
  });

  it("year boundary", () => {
    const jan2 = new Date("2027-01-02T05:00:00.000Z");
    expect(monthStart(jan2).toISOString()).toBe("2027-01-01T00:00:00.000Z");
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
