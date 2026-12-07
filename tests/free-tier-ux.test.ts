import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { SUPER_RULES } from "@/lib/scoring";
import type { SquadRowDraft } from "@/lib/matches/mapping";
import {
  confirmMatchAction,
  startManualEntryAction,
} from "@/app/sessions/[id]/matches/[matchNo]/actions";
import { UploadPanel } from "@/components/matches/UploadPanel";
import { ReviewForm } from "@/components/matches/ReviewForm";
import { AccountHeader } from "@/components/auth/AccountHeader";
import { AccountMenu } from "@/components/app/AccountMenu";
import CreateSessionWizard from "@/components/forms/CreateSessionWizard";
import { Sidebar } from "@/components/dashboard/sidebar";
import { WhatsAppCta } from "@/components/app/WhatsAppCta";
import { PlanCard } from "@/components/dashboard/PlanCard";
import { WHATSAPP_DISPLAY, WHATSAPP_URL } from "@/lib/contact";
import type { Entitlement } from "@/lib/subscriptions/entitlement";

import { testDb } from "./helpers/pg";
import { ensureOrg } from "./helpers/orgs";

const USER = "11111111-1111-1111-1111-111111111111";
const SESSION = "aaaaa001-0000-4000-8000-000000000001";

const state = vi.hoisted(() => ({
  db: undefined as unknown as
    | Awaited<ReturnType<typeof testDb>>["db"]
    | undefined,
  cleanup: undefined as unknown as (() => Promise<void>) | undefined,
  currentUser: undefined as string | null | undefined,
  modelCalls: 0,
}));

vi.mock("@/lib/supabase/server", () => ({
  getAuthedUser: vi.fn(async () =>
    state.currentUser
      ? { id: state.currentUser, email: `${state.currentUser}@test.dev` }
      : null,
  ),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => state.db,
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => "/sessions/x/matches/1",
}));

vi.mock("@/lib/gemini/client", () => ({
  generateSquads: vi.fn(async () => {
    state.modelCalls += 1;
    return { squads: [], model: "must-not-run" };
  }),
  GeminiError: class GeminiError extends Error {},
  OCR_PROMPT_TEMPLATE: "",
  RESPONSE_SCHEMA: {},
  defaultCallModel: vi.fn(),
  runWithUsageSink: vi.fn(
    async (_sink: unknown, fn: () => Promise<unknown>) => fn(),
  ),
}));

type PgDb = Awaited<ReturnType<typeof testDb>>["db"];

async function seed(db: PgDb): Promise<void> {
  const orgId = await ensureOrg(db, USER, "Manual Entry Org");
  await db.insert(schema.sessions).values({
    id: SESSION,
    userId: USER,
    orgId,
    name: "Manual Entry Session",
    plannedMatches: 6,
    teamCount: 4,
    templateId: "pmpl-light",
    scoringRules: SUPER_RULES,
    createdAt: "2025-01-01T00:00:00.000Z",
  });
  await db.insert(schema.teams).values([
    { id: "t1", sessionId: SESSION, name: "Alpha" },
    { id: "t2", sessionId: SESSION, name: "Bravo" },
    { id: "t3", sessionId: SESSION, name: "Charlie" },
    { id: "t4", sessionId: SESSION, name: "Delta" },
  ]);
}

async function matchRows(db: PgDb) {
  return db
    .select()
    .from(schema.matches)
    .where(eq(schema.matches.sessionId, SESSION));
}

function manualRows(): SquadRowDraft[] {
  return [
    {
      placement: 1,
      squadTag: "ALP",
      teamId: "t1",
      players: [{ name: "A1", kills: 5 }],
    },
    {
      placement: 2,
      squadTag: "BRV",
      teamId: "t2",
      players: [{ name: "B1", kills: 3 }],
    },
    {
      placement: 3,
      squadTag: "CHR",
      teamId: "t3",
      players: [{ name: "C1", kills: 2 }],
    },
    {
      placement: 4,
      squadTag: "DLT",
      teamId: "t4",
      players: [{ name: "D1", kills: 1 }],
    },
  ];
}

describe("manual result entry for free-tier users", () => {
  beforeEach(async () => {
    const t = await testDb();
    state.db = t.db;
    state.cleanup = t.cleanup;
    state.currentUser = USER;
    state.modelCalls = 0;
    await seed(t.db);
    // No subscription row: this is a genuinely free account.
  });

  afterEach(async () => {
    await state.cleanup?.();
  });

  it("creates the draft row with [] and records no usage or Gemini call", async () => {
    const result = await startManualEntryAction(SESSION, 1);
    expect(result).toEqual({ ok: true });

    const rows = await matchRows(state.db!);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: SESSION,
      matchNo: 1,
      status: "draft",
      rawSquadData: [],
      confirmedAt: null,
    });
    expect(await state.db!.select().from(schema.usageEvents)).toHaveLength(0);
    expect(state.modelCalls).toBe(0);
    const { generateSquads } = await import("@/lib/gemini/client");
    expect(generateSquads).not.toHaveBeenCalled();
  });

  it("reopens a null rawSquadData draft with []", async () => {
    await state.db!.insert(schema.matches).values({
      id: "m1",
      sessionId: SESSION,
      matchNo: 1,
      status: "draft",
      rawSquadData: null,
      createdAt: "2025-01-01T00:00:00.000Z",
    });

    expect(await startManualEntryAction(SESSION, 1)).toEqual({ ok: true });

    const rows = await matchRows(state.db!);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.rawSquadData).toEqual([]);
  });

  it("leaves an existing non-null draft untouched (page already shows review)", async () => {
    const existing = [
      {
        placement: 1,
        squadTag: "KEEP",
        confidence: "high" as const,
        players: [{ name: "Keep", kills: 4 }],
      },
    ];
    await state.db!.insert(schema.matches).values({
      id: "m1",
      sessionId: SESSION,
      matchNo: 1,
      status: "draft",
      rawSquadData: existing,
      createdAt: "2025-01-01T00:00:00.000Z",
    });

    expect(await startManualEntryAction(SESSION, 1)).toEqual({ ok: true });
    expect((await matchRows(state.db!))[0]?.rawSquadData).toEqual(existing);
  });

  it("confirmed match → error, no data change", async () => {
    await state.db!.insert(schema.matches).values({
      id: "m1",
      sessionId: SESSION,
      matchNo: 1,
      status: "confirmed",
      rawSquadData: [],
      confirmedAt: "2025-01-01T00:05:00.000Z",
      createdAt: "2025-01-01T00:00:00.000Z",
    });

    const result = await startManualEntryAction(SESSION, 1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe(
      "Match is already confirmed. Unlock the match first.",
    );
    expect((await matchRows(state.db!))[0]?.status).toBe("confirmed");
  });

  it("matchNo outside 1..plannedMatches → error and no row", async () => {
    for (const matchNo of [0, 7, 1.5]) {
      const result = await startManualEntryAction(SESSION, matchNo);
      expect(result.ok, String(matchNo)).toBe(false);
      if (result.ok) continue;
      expect(result.message).toContain("integer 1..6");
    }
    expect(await matchRows(state.db!)).toHaveLength(0);
  });

  it("completed session → error and no row", async () => {
    await state.db!
      .update(schema.sessions)
      .set({ status: "completed" })
      .where(eq(schema.sessions.id, SESSION));

    const result = await startManualEntryAction(SESSION, 1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/Session is completed/);
    expect(await matchRows(state.db!)).toHaveLength(0);
  });

  it("manual rows confirm through the normal action and update points", async () => {
    expect(await startManualEntryAction(SESSION, 1)).toEqual({ ok: true });
    expect(
      await confirmMatchAction(SESSION, 1, manualRows()),
    ).toEqual({ ok: true });

    const results = await state.db!
      .select()
      .from(schema.matchResults)
      .where(eq(schema.matchResults.matchId, (await matchRows(state.db!))[0]!.id));
    expect(results).toHaveLength(4);
    const winner = results.find((row) => row.placement === 1);
    expect(winner).toMatchObject({
      teamId: "t1",
      kills: 5,
      placementPoints: 10,
      players: [{ name: "A1", kills: 5 }],
    });
    expect((await matchRows(state.db!))[0]?.status).toBe("confirmed");
  });
});

describe("free-tier match entry UI", () => {
  it("locked upload state offers manual entry instead of a dead end", () => {
    const html = renderToStaticMarkup(
      h(UploadPanel, { sessionId: SESSION, matchNo: 1, aiLocked: true }),
    );
    expect(html).toContain("AI scanning is a Pro feature");
    expect(html).toContain("Enter results manually");
    expect(html).toContain("Upgrade on WhatsApp");
    expect(html).toContain(`href="${WHATSAPP_URL}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("review form with zero rows renders the add-row path and disables Confirm", () => {
    const html = renderToStaticMarkup(
      h(ReviewForm, {
        sessionId: SESSION,
        matchNo: 1,
        teamCount: 4,
        teams: [
          { id: "t1", name: "Alpha" },
          { id: "t2", name: "Bravo" },
          { id: "t3", name: "Charlie" },
          { id: "t4", name: "Delta" },
        ],
        initialSquads: [],
        suggestions: [],
      }),
    );
    expect(html).toContain("Only 0 of 4 squads were read");
    expect(html).toContain("Add squad row");
    expect(html).toMatch(/disabled=""[^>]*>Confirm Match 1/);
  });
});

describe("member header navigation", () => {
  it("keeps Dashboard but no dead-end Organizations button on session pages", () => {
    const html = renderToStaticMarkup(
      h(AccountHeader, { initialEmail: "member@test.dev" }),
    );
    expect(html).toContain("Dashboard");
    expect(html).not.toContain("Organizations");
    expect(html).not.toContain('href="/orgs"');
    // Sign-out lives only in the profile menu (AccountMenu) — the app
    // header mount it (avatar button) but renders no standalone sign-out.
    expect(html).toContain("Open account menu");
    expect(html).not.toContain("Sign out");
    expect(html).not.toContain("signOut");
  });
});

describe("account identity — server email everywhere, honest anonymous state", () => {
  const KNOWN_EMAIL = "known.user@test.dev";

  it("SSR with a server-known email renders that email (never the old Account fallback)", () => {
    const html = renderToStaticMarkup(
      h(AccountHeader, { initialEmail: KNOWN_EMAIL }),
    );
    expect(html).toContain(KNOWN_EMAIL);
    expect(html).toContain("Open account menu");
    expect(html).not.toContain(">Account<");
  });

  it("AccountMenu with a known email renders the account menu", () => {
    const html = renderToStaticMarkup(h(AccountMenu, { email: KNOWN_EMAIL }));
    expect(html).toContain("Open account menu");
    expect(html).not.toContain('href="/login"');
    expect(html).not.toContain(">Account<");
  });

  it("anonymous renders the pinned neutral Sign in link — no fake identity, no menu", () => {
    const headerHtml = renderToStaticMarkup(h(AccountHeader));
    expect(headerHtml).toContain('href="/login"');
    expect(headerHtml).toContain("Sign in");
    expect(headerHtml).not.toContain("Open account menu");
    expect(headerHtml).not.toContain(">Account<");
    expect(headerHtml).not.toContain("@test.dev");

    const menuHtml = renderToStaticMarkup(h(AccountMenu, { email: null }));
    expect(menuHtml).toContain('href="/login"');
    expect(menuHtml).toContain("Sign in");
    expect(menuHtml).not.toContain("Open account menu");
    expect(menuHtml).not.toContain(">Account<");
    // An empty string is not an identity either.
    const emptyHtml = renderToStaticMarkup(h(AccountMenu, { email: "" }));
    expect(emptyHtml).toContain("Sign in");
    expect(emptyHtml).not.toContain(">Account<");
  });

  it("root layout resolves the email server-side and passes it to the header", () => {
    const src = readFileSync("app/layout.tsx", "utf8");
    // getAuthedUser, not lib/admin's getEffectiveUser: the ESLint perimeter
    // reserves lib/admin imports to app/admin/** + the lib/auth guards.
    expect(src).toContain("getAuthedUser");
    expect(src).not.toContain("lib/admin/impersonation");
    expect(src).toContain("initialEmail={email}");
  });

  it("dashboard and admin shells still receive email props for AccountMenu", () => {
    // Prop shapes are unchanged: both surfaces pass their server-known
    // email straight into AccountMenu.
    const topBar = readFileSync("components/dashboard/top-bar.tsx", "utf8");
    expect(topBar).toContain("<AccountMenu email={email ?? null}");
    const adminShell = readFileSync(
      "components/admin/shell/AdminShell.tsx",
      "utf8",
    );
    expect(adminShell).toContain("<AccountMenu email={email ?? null}");
  });
});

describe("dashboard sidebar nav (live items only)", () => {
  it("renders Dashboard / Sessions / Attention and no dead Soon items", () => {
    const html = renderToStaticMarkup(
      h(Sidebar, { counts: { sessions: 3, attention: 2 } }),
    );
    expect(html).toContain("Dashboard");
    expect(html).toContain('href="/sessions"');
    expect(html).toContain("Sessions");
    expect(html).toContain("/dashboard#attention");
    expect(html).toContain("Attention");
    for (const dead of [
      "Matches",
      "Screenshots",
      "Share links",
      "AI reader",
      "Team",
      "Reports",
      "Settings",
      "Soon",
      "coming soon",
      "Scrimly AI",
    ]) {
      expect(html, dead).not.toContain(dead);
    }
    // Standings must not appear as a nav item either (checked as a link:
    // the sidebar contains no standings text at all).
    expect(html).not.toContain("Standings");
  });

  it("keeps the ?org= context on Sessions/Attention links when present", () => {
    const html = renderToStaticMarkup(
      h(Sidebar, {
        counts: { sessions: 5, attention: 1 },
        orgParam: "org-b-uuid",
      }),
    );
    expect(html).toContain('href="/sessions?org=org-b-uuid"');
    expect(html).toContain('href="/dashboard?org=org-b-uuid#attention"');
  });
});

describe("create-session wizard (no aesthetic picker)", () => {
  it("has no Graphic aesthetic affordance and no tier narrowing", () => {
    const src = readFileSync("components/forms/CreateSessionWizard.tsx", "utf8");
    expect(src).not.toContain("Graphic aesthetic");
    expect(src).not.toContain("allowedTemplates");
    expect(src).not.toContain("PRO-badged");
    expect(src).not.toContain("lockedTemplates");
    // The internal default is stored silently so server validation is intact.
    expect(src).toContain("defaultAestheticId()");
    expect(src).toContain("templateId");
  });
});

describe("create-session wizard (no org picker — one-user-one-org)", () => {
  const PERSONAL_ORG_ID = "aaaaaaaa-0000-4000-8000-000000000001";

  it("source has no Organization select, org-name display, or client org state", () => {
    const src = readFileSync("components/forms/CreateSessionWizard.tsx", "utf8");
    expect(src).not.toContain("Organization");
    expect(src).not.toContain("scrim-org");
    expect(src).not.toContain("<select");
    expect(src).not.toContain("selectedOrg");
    expect(src).not.toContain("setOrgId");
    expect(src).not.toContain("ActiveOrg");
    expect(src).not.toContain("orgs.map");
    // Tenancy anchor intact: the draft still carries the resolved orgId.
    expect(src).toContain("orgId,");
  });

  it("page resolves the Personal org server-side and passes only its id", () => {
    const src = readFileSync("app/sessions/new/page.tsx", "utf8");
    expect(src).toContain("ensurePersonalOrg");
    expect(src).toContain("<CreateSessionWizard orgId={orgId} />");
    expect(src).not.toContain("getActiveOrgs");
    expect(src).not.toContain("orgs={orgs}");
  });

  it("rendered wizard shows no org affordance with a resolved Personal org", () => {
    const html = renderToStaticMarkup(
      h(CreateSessionWizard, { orgId: PERSONAL_ORG_ID }),
    );
    expect(html).toContain("Scrim name");
    expect(html).not.toContain("Organization");
    expect(html).not.toContain("scrim-org");
    expect(html).not.toContain("<select");
    expect(html).not.toContain(PERSONAL_ORG_ID);
  });

  it("unresolved org renders the orgId validation issue instead of submitting silently", () => {
    const html = renderToStaticMarkup(
      h(CreateSessionWizard, { orgId: "" }),
    );
    expect(html).toContain("Pick an organization for this scrim.");
    expect(html).not.toContain("Organization");
    expect(html).not.toContain("<select");
  });
});

describe("WhatsApp upgrade CTA", () => {
  const freeEntitlement: Entitlement = {
    tier: "free",
    aiEnabled: false,
    ocrAllowance: null,
    ocrWindowStart: null,
    expiringAt: null,
    legacyAllGraphics: false,
  };

  it("renders a safe anchor to the canonical WhatsApp URL", () => {
    const html = renderToStaticMarkup(h(WhatsAppCta));
    expect(html).toContain(`href="${WHATSAPP_URL}"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Upgrade on WhatsApp");
  });

  it("appears on the free PlanCard with the display number", () => {
    const html = renderToStaticMarkup(
      h(PlanCard, { entitlement: freeEntitlement, usedCalls: 0 }),
    );
    expect(html).toContain("AI scanning is a Pro feature.");
    expect(html).toContain("Upgrade on WhatsApp");
    expect(html).toContain(`href="${WHATSAPP_URL}"`);
    expect(html).toContain(WHATSAPP_DISPLAY);
  });

  it("AestheticChips no longer gates any graphic behind Pro", () => {
    const src = readFileSync("components/graphics/AestheticChips.tsx", "utf8");
    // All graphics are free: no WhatsApp upgrade hint, no Pro badge copy.
    expect(src).not.toContain("WHATSAPP_URL");
    expect(src).not.toContain("Upgrade on WhatsApp");
    expect(src).not.toContain("That aesthetic is a Pro feature");
    expect(src).not.toContain("Pro aesthetic");
    // Premium designs are diamond-marked as free for everyone instead.
    expect(src).toContain("premium design, free for everyone");
    expect(src).toContain("DiamondIcon");
  });

  it("OCR quota copy carries the display number, not the old upgrade copy", () => {
    const src = readFileSync("app/api/ocr/route.ts", "utf8");
    expect(src).toContain("WHATSAPP_DISPLAY");
    expect(src).toContain("to renew or upgrade.");
    expect(src).not.toContain("scrimlypro.com to upgrade");
  });
});
