import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import type { Db } from "@/lib/db/client";
import { getDashboardData } from "@/lib/dashboard/queries";
import {
  SESSIONS_LIST_CAP,
  listSessionsForOrg,
} from "@/lib/sessions/queries";

import { testDb } from "./helpers/pg";
import { ensureOrg } from "./helpers/orgs";

/**
 * /sessions list query: newest first, completed included, confirmed counts
 * derived per session, foreign orgs invisible, empty org → []. Also pins
 * badge/list consistency: the dashboard sidebar Sessions badge (nav.sessions)
 * equals the list total.
 */

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const RULES = {
  kill_points: 1,
  placement_points: { "1": 10, "2": 6, "3": 4 },
  default_placement_points: 0,
};

const state: { db?: Db; cleanup?: () => Promise<void> } = {};

async function seedSession(s: {
  id: string;
  orgId: string;
  userId: string;
  name: string;
  status: "active" | "completed";
  planned: number;
  teamCount: number;
  createdAt: string;
}) {
  await state.db!.insert(schema.sessions).values({
    id: s.id,
    userId: s.userId,
    orgId: s.orgId,
    name: s.name,
    plannedMatches: s.planned,
    teamCount: s.teamCount,
    scoringRules: RULES,
    status: s.status,
    createdAt: s.createdAt,
  });
}

async function seedMatch(
  sessionId: string,
  matchNo: number,
  status: "draft" | "confirmed",
) {
  await state.db!.insert(schema.matches).values({
    id: `${sessionId}-m${matchNo}`,
    sessionId,
    matchNo,
    status,
    createdAt: "2026-10-01T00:00:00.000Z",
    confirmedAt:
      status === "confirmed" ? "2026-10-01T01:00:00.000Z" : null,
  });
}

/** A second org for USER_A with no sessions (membership exists, list empty). */
async function seedEmptyOrgFor(userId: string): Promise<string> {
  const orgId = crypto.randomUUID();
  await state.db!.insert(schema.organizations).values({
    id: orgId,
    name: "Empty Org",
    slug: `u-${crypto.randomUUID().replace("-", "").slice(0, 8)}`,
    createdBy: userId,
  });
  await state.db!.insert(schema.orgMembers).values({
    orgId,
    userId,
    role: "owner",
  });
  return orgId;
}

describe("listSessionsForOrg", () => {
  let orgA: string;
  let orgB: string;

  beforeEach(async () => {
    const t = await testDb();
    state.db = t.db;
    state.cleanup = t.cleanup;

    orgA = await ensureOrg(t.db, USER_A, "Org A");
    orgB = await ensureOrg(t.db, USER_B, "Org B");

    // Newest active session: 2 of 4 confirmed.
    await seedSession({
      id: "sess-newest",
      orgId: orgA,
      userId: USER_A,
      name: "Newest Active",
      status: "active",
      planned: 4,
      teamCount: 16,
      createdAt: "2026-10-03T00:00:00.000Z",
    });
    await seedMatch("sess-newest", 1, "confirmed");
    await seedMatch("sess-newest", 2, "confirmed");
    await seedMatch("sess-newest", 3, "draft");

    // Older completed session: fully confirmed — must still be listed.
    await seedSession({
      id: "sess-completed",
      orgId: orgA,
      userId: USER_A,
      name: "Old Completed",
      status: "completed",
      planned: 2,
      teamCount: 12,
      createdAt: "2026-10-02T00:00:00.000Z",
    });
    await seedMatch("sess-completed", 1, "confirmed");
    await seedMatch("sess-completed", 2, "confirmed");

    // Oldest active session: nothing confirmed yet.
    await seedSession({
      id: "sess-oldest",
      orgId: orgA,
      userId: USER_A,
      name: "Oldest Drafty",
      status: "active",
      planned: 6,
      teamCount: 20,
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    await seedMatch("sess-oldest", 1, "draft");

    // Foreign org's session — must never appear for USER_A/orgA.
    await seedSession({
      id: "sess-foreign",
      orgId: orgB,
      userId: USER_B,
      name: "Foreign Session",
      status: "active",
      planned: 3,
      teamCount: 8,
      createdAt: "2026-10-04T00:00:00.000Z",
    });
  });

  afterEach(async () => {
    await state.cleanup?.();
  });

  it("lists every session of the org, newest first, completed included", async () => {
    const list = await listSessionsForOrg(state.db!, orgA, USER_A);
    expect(list.map((s) => s.id)).toEqual([
      "sess-newest",
      "sess-completed",
      "sess-oldest",
    ]);
    expect(list.map((s) => s.status)).toEqual([
      "active",
      "completed",
      "active",
    ]);
  });

  it("derives per-session confirmed counts (full / partial / zero)", async () => {
    const list = await listSessionsForOrg(state.db!, orgA, USER_A);
    expect(list.map((s) => [s.id, s.confirmedCount])).toEqual([
      ["sess-newest", 2],
      ["sess-completed", 2],
      ["sess-oldest", 0],
    ]);
    const newest = list[0]!;
    expect(newest).toMatchObject({
      name: "Newest Active",
      plannedMatches: 4,
      teamCount: 16,
    });
    expect(newest.createdAt).toContain("2026-10-03");
  });

  it("another org's sessions never appear, even when its id is passed", async () => {
    const listA = await listSessionsForOrg(state.db!, orgA, USER_A);
    expect(listA.some((s) => s.id === "sess-foreign")).toBe(false);
    // Belt: USER_A is not a member of orgB, so even asking for orgB by id
    // returns nothing (no existence leak).
    expect(await listSessionsForOrg(state.db!, orgB, USER_A)).toEqual([]);
    // The foreign owner sees only their own.
    const listB = await listSessionsForOrg(state.db!, orgB, USER_B);
    expect(listB.map((s) => s.id)).toEqual(["sess-foreign"]);
  });

  it("empty org → []", async () => {
    const emptyOrg = await seedEmptyOrgFor(USER_A);
    expect(await listSessionsForOrg(state.db!, emptyOrg, USER_A)).toEqual([]);
  });

  it("sidebar Sessions badge (dashboard nav.sessions) equals the list total", async () => {
    const list = await listSessionsForOrg(state.db!, orgA, USER_A);
    const dashboard = await getDashboardData(
      state.db!,
      orgA,
      USER_A,
      "7d",
      new Date("2026-10-05T00:00:00.000Z"),
    );
    expect(dashboard.nav.sessions).toBe(list.length);
    expect(list.length).toBe(3);
  });

  it("documents a generous cap", () => {
    expect(SESSIONS_LIST_CAP).toBeGreaterThanOrEqual(200);
  });
});
