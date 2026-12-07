import { describe, expect, it } from "vitest";

import { isMvpStale } from "@/lib/mvp/staleness";

const LOCKED = "2026-01-02T00:00:00.000Z";

describe("isMvpStale — pinned boundaries", () => {
  it("null on either side → false (nothing to compare against)", () => {
    expect(isMvpStale(null, "2026-01-03T00:00:00.000Z")).toBe(false);
    expect(isMvpStale(LOCKED, null)).toBe(false);
    expect(isMvpStale(null, null)).toBe(false);
  });

  it("latest confirmed AFTER the lock → true (stale)", () => {
    expect(isMvpStale(LOCKED, "2026-01-02T00:00:01.000Z")).toBe(true);
    expect(isMvpStale(LOCKED, "2026-02-01T00:00:00.000Z")).toBe(true);
  });

  it("equal timestamps → false (locked on current results)", () => {
    expect(isMvpStale(LOCKED, LOCKED)).toBe(false);
  });

  it("latest confirmed BEFORE the lock → false", () => {
    expect(isMvpStale(LOCKED, "2026-01-01T23:59:59.999Z")).toBe(false);
  });

  it("equivalent instants in different ISO forms compare EQUAL (instant, not string)", () => {
    // Same instant as LOCKED, written with an offset.
    expect(isMvpStale(LOCKED, "2026-01-02T01:00:00+01:00")).toBe(false);
    expect(isMvpStale(LOCKED, "2026-01-02T01:00:01+01:00")).toBe(true);
  });
});
