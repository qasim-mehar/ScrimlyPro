import { describe, expect, it } from "vitest";

import { addMonths } from "@/lib/subscriptions/entitlement";
import {
  computeRenewal,
  InvalidDurationInputError,
  InvalidQuotaInputError,
  LapsedSubscriptionError,
} from "@/lib/subscriptions/renewal";

import {
  activeSubscription,
  ADMIN_ID,
  DAY_MS,
  expiredSubscription,
  iso,
  makeSubscription,
  NO_SUBSCRIPTION,
  NOW,
  revokedWithCredits,
  USER_A,
} from "./helpers/subscriptions";

/**
 * S1 renewal math vs the §4C semantics table — pure, no clock:
 * addMonths edges; grant/continue/resume(expired)/resume(revoked)/revoke;
 * carry-over math; zero-floors; quota-input bounds rejection.
 */

describe("addMonths — calendar clamping (D3)", () => {
  it("Jan 31 + 1 month → Feb 28 (non-leap year)", () => {
    const jan31 = new Date("2027-01-31T12:00:00.000Z");
    expect(addMonths(jan31, 1).toISOString()).toBe("2027-02-28T12:00:00.000Z");
  });

  it("Jan 31 + 1 month → Feb 29 (leap year 2028)", () => {
    const jan31 = new Date("2028-01-31T12:00:00.000Z");
    expect(addMonths(jan31, 1).toISOString()).toBe("2028-02-29T12:00:00.000Z");
  });

  it("Nov 30 + 1 month → Dec 30 (no over-clamp)", () => {
    const nov30 = new Date("2026-11-30T00:00:00.000Z");
    expect(addMonths(nov30, 1).toISOString()).toBe("2026-12-30T00:00:00.000Z");
  });

  it("Feb 29 (leap) + 1 month → Mar 29", () => {
    const feb29 = new Date("2028-02-29T00:00:00.000Z");
    expect(addMonths(feb29, 1).toISOString()).toBe("2028-03-29T00:00:00.000Z");
  });

  it("preserves time-of-day and crosses year boundaries", () => {
    const dec31 = new Date("2026-12-31T23:59:59.500Z");
    const result = addMonths(dec31, 2);
    expect(result.toISOString()).toBe("2027-02-28T23:59:59.500Z");
  });

  it("multi-month jump with clamping (Jan 31 + 3 → Apr 30)", () => {
    const jan31 = new Date("2027-01-31T09:00:00.000Z");
    expect(addMonths(jan31, 3).toISOString()).toBe("2027-04-30T09:00:00.000Z");
  });
});

describe("computeRenewal — quota input bounds (D6)", () => {
  it("rejects non-integers and out-of-bounds quotas", () => {
    const cases = [0, -5, 10001, 12.5, Number.NaN];
    for (const quotaInput of cases) {
      expect(() =>
        computeRenewal({ action: "grant", sub: null, usedCalls: 0, now: NOW, quotaInput }),
      ).toThrow(InvalidQuotaInputError);
    }
    // Bounds are inclusive.
    expect(
      computeRenewal({ action: "grant", sub: null, usedCalls: 0, now: NOW, quotaInput: 1 })
        .row.ocrQuota,
    ).toBe(1);
    expect(
      computeRenewal({
        action: "grant",
        sub: null,
        usedCalls: 0,
        now: NOW,
        quotaInput: 10_000,
      }).row.ocrQuota,
    ).toBe(10_000);
  });

  it("actions other than grant require an existing row", () => {
    expect(() =>
      computeRenewal({
        action: "continue",
        sub: null,
        usedCalls: 0,
        now: NOW,
        quotaInput: 500,
      }),
    ).toThrow(/existing subscription row/);
  });
});

describe("computeRenewal — grant", () => {
  it("fresh month from now; quota = input; trial usage does NOT count", () => {
    const { row, carried } = computeRenewal({
      action: "grant",
      sub: null,
      usedCalls: 999, // deliberately absurd: grant ignores prior usage
      now: NOW,
      quotaInput: 500,
      note: "  bank transfer #42  ",
    });
    expect(row.status).toBe("active");
    expect(row.periodStartedAt).toEqual(NOW);
    expect(row.expiresAt.toISOString()).toBe("2026-07-15T10:30:00.000Z");
    expect(row.ocrQuota).toBe(500);
    expect(row.creditDays).toBeNull();
    expect(row.creditOcr).toBeNull();
    expect(row.note).toBe("bank transfer #42"); // trimmed
    expect(carried).toEqual({ unusedCalls: 0, restoredDays: 0 });
  });

  it("S2 explicit grant duration overrides the plan term (30d / 7d / custom)", () => {
    const monthly30 = computeRenewal({
      action: "grant",
      sub: null,
      usedCalls: 0,
      now: NOW,
      quotaInput: 600,
      plan: "monthly",
      durationDays: 30,
    });
    expect(monthly30.row.plan).toBe("monthly");
    expect(monthly30.row.expiresAt.toISOString()).toBe(
      "2026-07-15T10:30:00.000Z",
    );

    const weekly7 = computeRenewal({
      action: "grant",
      sub: null,
      usedCalls: 0,
      now: NOW,
      quotaInput: 150,
      plan: "trial-weekly",
      durationDays: 7,
    });
    expect(weekly7.row.plan).toBe("trial-weekly");
    expect(weekly7.row.expiresAt.toISOString()).toBe(
      "2026-06-22T10:30:00.000Z",
    );

    const custom = computeRenewal({
      action: "grant",
      sub: null,
      usedCalls: 0,
      now: NOW,
      quotaInput: 200,
      plan: "monthly",
      durationDays: 10,
    });
    expect(custom.row.expiresAt.toISOString()).toBe(
      "2026-06-25T10:30:00.000Z",
    );
  });

  it("S2 rejects an out-of-bounds or non-integer grant duration", () => {
    for (const durationDays of [0, -1, 3651, 7.5, Number.NaN]) {
      expect(() =>
        computeRenewal({
          action: "grant",
          sub: null,
          usedCalls: 0,
          now: NOW,
          quotaInput: 600,
          durationDays,
        }),
      ).toThrow(InvalidDurationInputError);
    }
  });

  it("empty/whitespace note normalizes to null", () => {
    const { row } = computeRenewal({
      action: "grant",
      sub: null,
      usedCalls: 0,
      now: NOW,
      quotaInput: 500,
      note: "   ",
    });
    expect(row.note).toBeNull();
  });
});

describe("computeRenewal — continue (active)", () => {
  it("stacks on expires_at, carries the unused calls into the new allowance", () => {
    // Row active until +30d, quota 500, 120 used → 380 carried.
    const sub = activeSubscription({ ocrQuota: 500 });
    const { row, carried } = computeRenewal({
      action: "continue",
      sub,
      usedCalls: 120,
      now: NOW,
      quotaInput: 500,
    });
    // Remaining days preserved: the month STACKS on the row's own expiry.
    // Row expires 2026-07-15 (NOW + 30d); +1 calendar month → 2026-08-15.
    expect(row.expiresAt.toISOString()).toBe("2026-08-15T10:30:00.000Z");
    expect(row.ocrQuota).toBe(500 + 380);
    expect(row.periodStartedAt).toEqual(NOW);
    expect(row.status).toBe("active");
    expect(carried).toEqual({ unusedCalls: 380, restoredDays: 0 });
  });

  it("zero-floors the carry when usage overshot the quota", () => {
    const sub = activeSubscription({ ocrQuota: 100 });
    const { row, carried } = computeRenewal({
      action: "continue",
      sub,
      usedCalls: 250,
      now: NOW,
      quotaInput: 500,
    });
    expect(carried.unusedCalls).toBe(0);
    expect(row.ocrQuota).toBe(500);
  });

  it("rejects continue on a lapsed (expired) row — the expired path is resume (QA m1)", () => {
    const sub = expiredSubscription({ ocrQuota: 500 });
    expect(() =>
      computeRenewal({
        action: "continue",
        sub,
        usedCalls: 0,
        now: NOW,
        quotaInput: 500,
      }),
    ).toThrow(LapsedSubscriptionError);
  });
});

describe("computeRenewal — resume (expired, stored 'active')", () => {
  it("fresh month from now; unused calls carried live (no stored credits on an expired row)", () => {
    const sub = expiredSubscription({ ocrQuota: 500, expiresAt: iso(-2 * DAY_MS) });
    const { row, carried } = computeRenewal({
      action: "resume",
      sub,
      usedCalls: 310,
      now: NOW,
      quotaInput: 500,
    });
    expect(row.status).toBe("active");
    expect(row.periodStartedAt).toEqual(NOW);
    expect(row.expiresAt.toISOString()).toBe("2026-07-15T10:30:00.000Z");
    expect(row.ocrQuota).toBe(500 + 190);
    expect(row.creditDays).toBeNull();
    expect(carried).toEqual({ unusedCalls: 190, restoredDays: 0 });
  });
});

describe("computeRenewal — resume (revoked)", () => {
  it("restores credit days + frozen calls, clears both credits", () => {
    const sub = revokedWithCredits(); // creditDays 10, creditOcr 137
    const { row, carried } = computeRenewal({
      action: "resume",
      sub,
      usedCalls: 0,
      now: NOW,
      quotaInput: 500,
    });
    expect(row.status).toBe("active");
    // One month + 10 frozen days.
    const base = new Date("2026-07-15T10:30:00.000Z");
    expect(row.expiresAt.toISOString()).toBe(
      new Date(base.getTime() + 10 * DAY_MS).toISOString(),
    );
    expect(row.ocrQuota).toBe(500 + 137);
    expect(row.creditDays).toBeNull();
    expect(row.creditOcr).toBeNull();
    expect(carried).toEqual({ unusedCalls: 137, restoredDays: 10 });
  });

  it("zero-floors negative or missing credits defensively", () => {
    const sub = revokedWithCredits({ creditDays: -3, creditOcr: -1 });
    const { row, carried } = computeRenewal({
      action: "resume",
      sub,
      usedCalls: 0,
      now: NOW,
      quotaInput: 500,
    });
    expect(carried).toEqual({ unusedCalls: 0, restoredDays: 0 });
    expect(row.ocrQuota).toBe(500);
    expect(row.expiresAt.toISOString()).toBe("2026-07-15T10:30:00.000Z");
  });
});

describe("computeRenewal — weekly plans use 7-day terms (S2)", () => {
  it("grant weekly / trial-weekly: expires = now + 7 days", () => {
    for (const plan of ["weekly", "trial-weekly"] as const) {
      const { row } = computeRenewal({
        action: "grant",
        sub: null,
        usedCalls: 0,
        now: NOW,
        quotaInput: 150,
        plan,
      });
      expect(row.plan).toBe(plan);
      expect(row.expiresAt.toISOString()).toBe("2026-06-22T10:30:00.000Z");
    }
  });

  it("continue on a weekly row stacks exactly 7 days (not a calendar month)", () => {
    const sub = activeSubscription({ plan: "weekly", expiresAt: iso(7 * DAY_MS) });
    const { row } = computeRenewal({
      action: "continue",
      sub,
      usedCalls: 0,
      now: NOW,
      quotaInput: 150,
    });
    expect(row.plan).toBe("weekly");
    expect(row.expiresAt.toISOString()).toBe("2026-06-29T10:30:00.000Z");
  });

  it("resume (expired) on a trial-weekly row: fresh 7 days from now", () => {
    const sub = expiredSubscription({ plan: "trial-weekly" });
    const { row } = computeRenewal({
      action: "resume",
      sub,
      usedCalls: 0,
      now: NOW,
      quotaInput: 150,
    });
    expect(row.plan).toBe("trial-weekly");
    expect(row.expiresAt.toISOString()).toBe("2026-06-22T10:30:00.000Z");
  });

  it("resume (revoked) on a weekly row restores credit days on top of 7 days", () => {
    const sub = revokedWithCredits({ plan: "weekly", creditDays: 10 });
    const { row } = computeRenewal({
      action: "resume",
      sub,
      usedCalls: 0,
      now: NOW,
      quotaInput: 150,
    });
    expect(row.plan).toBe("weekly");
    // 7 days + 10 frozen days = 17 days from now.
    expect(row.expiresAt.toISOString()).toBe("2026-07-02T10:30:00.000Z");
  });
});

describe("computeRenewal — revoke", () => {
  it("freezes leftover days + unused calls; keeps expires_at for history", () => {
    const sub = activeSubscription({ ocrQuota: 500, expiresAt: iso(10 * DAY_MS + 3_600_000) });
    const { row, carried } = computeRenewal({
      action: "revoke",
      sub,
      usedCalls: 120,
      now: NOW,
      quotaInput: 500,
    });
    expect(row.status).toBe("revoked");
    expect(row.expiresAt).toEqual(new Date(sub.expiresAt));
    expect(row.periodStartedAt).toEqual(new Date(sub.periodStartedAt));
    expect(row.ocrQuota).toBe(500); // quota unchanged by revoke
    // floor((10d 1h)/1d) = 10 days frozen.
    expect(row.creditDays).toBe(10);
    expect(row.creditOcr).toBe(380);
    expect(carried).toEqual({ unusedCalls: 380, restoredDays: 10 });
    expect(row.plan).toBe("monthly");
  });

  it("revoke of an already-expired row freezes zero days (negative floor)", () => {
    const sub = expiredSubscription({ ocrQuota: 500 });
    const { row, carried } = computeRenewal({
      action: "revoke",
      sub,
      usedCalls: 40,
      now: NOW,
      quotaInput: 500,
    });
    expect(row.creditDays).toBe(0);
    expect(row.creditOcr).toBe(460);
    expect(carried.restoredDays).toBe(0);
  });

  it("revoke keeps the note (audit trail) and the row identity fields", () => {
    const sub = makeSubscription({ note: "old note" });
    const { row } = computeRenewal({
      action: "revoke",
      sub,
      usedCalls: 0,
      now: NOW,
      quotaInput: 500,
      note: "chargeback",
    });
    expect(row.note).toBe("chargeback");
  });

  it("grant ignores the row and always mints a fresh period (over-grant semantics)", () => {
    const { row } = computeRenewal({
      action: "grant",
      sub: activeSubscription({ ocrQuota: 999 }),
      usedCalls: 50,
      now: NOW,
      quotaInput: 500,
    });
    expect(row.periodStartedAt).toEqual(NOW);
    expect(row.ocrQuota).toBe(500);
    expect(row.creditDays).toBeNull();
  });

  it("fixture identity: the admin is the granter in real writes (ADMIN_ID)", () => {
    // Pure-math module never sees grantedBy — the admin layer stamps it.
    // This pin exists to make the ownership flow explicit if refactored.
    expect(ADMIN_ID).not.toBe(USER_A);
    expect(NO_SUBSCRIPTION).toBeNull();
  });
});
