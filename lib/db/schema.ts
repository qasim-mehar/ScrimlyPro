import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/* ============================================================
   ScrimlyPro schema — EXACTLY per ERD.md §1–2 (Postgres port per ERD §6).
   Iron rule: do not change without updating ERD.md first.

   - ids: TEXT uuid v4, generated in app code (crypto.randomUUID)
   - timestamps: timestamptz (app passes ISO-8601 strings, read back as
     PG-rendered strings via mode "string")
   - JSON columns: jsonb, typed via $type<>
   - range constraints (planned_matches 1–6 etc.) are app-layer
     per ERD §2 — deliberately NOT SQL CHECKs.
   ============================================================ */

export type ScoringRules = {
  kill_points: number;
  placement_points: Record<string, number>;
  default_placement_points: number;
};

export type PlayerKill = { name: string; kills: number };

export type RawSquad = {
  placement: number;
  squadTag: string;
  confidence: "high" | "low";
  players: Array<PlayerKill & { confidence?: "high" | "low" }>;
  /**
   * Best-effort per-screenshot attribution: 1-based indices of the uploaded
   * screenshots this squad was read from (sorted, unique). Display-only
   * debugging evidence inside `raw_squad_data` — never an image, never a
   * gate (lib/gemini/validate.ts cleans it against the image count).
   */
  sourceScreenshots?: number[];
};

/**
 * One structured consensus difference: what differed at a placement, shown
 * side-by-side as first read vs second read. Display-only strings (player
 * names/tags/kill counts as read — never image data). Constructors and the
 * comparator live in lib/gemini/consensus.ts.
 */
export type ConsensusDifference = {
  placement: number;
  what: string;
  first: string;
  second: string;
};

/**
 * Persisted outcome of the opt-in consensus double-read (Phase 2 remainder).
 * Stored on `matches.read_warnings` so the warning survives a refresh; the
 * first read is always the one persisted as the draft — these only report
 * what the second read found (or that it could not run). Constructors and
 * the comparator live in lib/gemini/consensus.ts.
 *
 * `differences`/`omitted` are optional so rows persisted before the
 * structured details existed still render (summary-only fallback);
 * `omitted` counts differences beyond the persisted cap.
 */
export type ReadWarning =
  | { code: "CONSENSUS_AGREED" }
  | {
      code: "CONSENSUS_DISAGREEMENT";
      summary: string;
      differences?: ConsensusDifference[];
      omitted?: number;
    }
  | { code: "CONSENSUS_UNAVAILABLE" };

export type MvpEntry = {
  rank: number;
  name: string;
  teamId: string;
  kills: number;
};

export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(),
  // Tenant owner (ERD §6). NOT NULL per migration 0003; legacy rows are
  // backfilled by scripts/migrate-local-to-supabase.mjs before it applies.
  userId: uuid("user_id").notNull(),
  // M2 org tenancy: the owning organization. NOT NULL per migration 0012
  // (backfilled in 0011 with one "Personal" org per existing user); RLS keys
  // on org membership via public.org_role(). user_id is kept as an audit
  // trail of the creator.
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id, {
      onDelete: "cascade",
    }),
  name: text("name").notNull(),
  plannedMatches: integer("planned_matches").notNull(),
  teamCount: integer("team_count").notNull(),
  templateId: text("template_id").notNull().default("dev-dark-gold"),
  scoringRules: jsonb("scoring_rules").$type<ScoringRules>().notNull(),
  status: text("status")
    .$type<"active" | "completed">()
    .notNull()
    .default("active"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow(),
});

export const teams = pgTable(
  "teams",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    logoUrl: text("logo_url"),
    // In-game room seat assigned by the organizer (ERD §1–2). Nullable for
    // pre-feature teams; the announcement graphic falls back to list order.
    slotNumber: integer("slot_number"),
  },
  (t) => [
    uniqueIndex("teams_session_name_uq").on(t.sessionId, t.name),
    // Partial unique: NULL slots are allowed (legacy/unassigned teams) but two
    // teams in one session may not share an assigned slot.
    uniqueIndex("teams_session_slot_uq")
      .on(t.sessionId, t.slotNumber)
      .where(sql`${t.slotNumber} IS NOT NULL`),
    index("teams_session_idx").on(t.sessionId),
  ],
);

// ERD's rosters(team_id) index is covered by the composite PK prefix.
export const rosters = pgTable(
  "rosters",
  {
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    playerNorm: text("player_norm").notNull(),
    displayName: text("display_name").notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.playerNorm] })],
);

export const matches = pgTable(
  "matches",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    matchNo: integer("match_no").notNull(),
    status: text("status")
      .$type<"draft" | "confirmed">()
      .notNull()
      .default("draft"),
    rawSquadData: jsonb("raw_squad_data").$type<RawSquad[]>(),
    // Teams the organizer marked "did not play" for this match (review
    // escape hatch). Absent teams get NO match_results row; the list is
    // written at confirm time (validated against the session roster) and
    // survives unlock so a reopened draft does not need re-marking.
    absentTeamIds: jsonb("absent_team_ids").$type<string[]>().notNull().default([]),
    // Opt-in consensus double-read outcomes (Phase 2 remainder). Written by
    // the OCR ingest alongside rawSquadData and replaced on a re-read; []
    // for a plain single read. Display-only — never gates confirm.
    readWarnings: jsonb("read_warnings").$type<ReadWarning[]>().notNull().default([]),
    // Placements the organizer ticked as guest squads at confirm (Phase 2
    // remainder, review fix). Like absentTeamIds this survives unlock so a
    // reopened draft reloads its guest ticks instead of silently promoting
    // the squad back to competitive on reconfirm; cleared on re-read.
    guestPlacements: jsonb("guest_placements").$type<number[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    uniqueIndex("matches_session_no_uq").on(t.sessionId, t.matchNo),
    index("matches_session_idx").on(t.sessionId),
  ],
);

export const matchResults = pgTable(
  "match_results",
  {
    id: text("id").primaryKey(),
    matchId: text("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id),
    placement: integer("placement").notNull(),
    kills: integer("kills").notNull(),
    placementPoints: integer("placement_points").notNull(),
    // Guest squads (Phase 2 remainder): the row is kept for match history
    // and audit, but it contributes NOTHING competitively — standings,
    // MVP aggregation and roster learning all skip `is_guest` rows.
    isGuest: boolean("is_guest").notNull().default(false),
    players: jsonb("players").$type<PlayerKill[]>().notNull(),
  },
  (t) => [
    index("match_results_match_idx").on(t.matchId),
    index("match_results_team_idx").on(t.teamId),
  ],
);

export const mvpLists = pgTable("mvp_lists", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => sessions.id, { onDelete: "cascade" }),
  entries: jsonb("entries").$type<MvpEntry[]>().notNull(),
  locked: boolean("locked").notNull().default(false),
  lockedAt: timestamp("locked_at", { withTimezone: true, mode: "string" }),
});

/* ============================================================
   M2 organizations (Lane B, migrations 0010–0012). RLS: member-scoped
   via public.org_role() — see 0010_orgs-schema.sql for the policy set.

   FK note: auth.users references are added in the SQL migrations (auth is
   a separate Supabase schema, not part of this drizzle schema — same
   convention as sessions.user_id above).
   ============================================================ */

export type OrgRole = "owner" | "admin" | "member";

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
  // `u-<8 hex>` collision-avoidance handle, minted app-side.
  slug: text("slug").notNull().unique(),
  createdBy: uuid("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow(),
});

/* ============================================================
   M3 admin panel (Lane C, migrations 0020 block).

   - audit_log: append-only security event log. RLS grants NO
     update/delete policy to anyone — rows are immutable at the
     policy level; only the service-role client (migrations,
     admin routes) may ever rewrite them, and nothing does.
   - feature_flags: kill switch + feature toggles per subject.
     The `disabled` flag on a user is RESERVED (kill switch):
     presence of the row = account locked out, value carries
     metadata only. RLS: admin-only read/write.
   - impersonation_sessions: support impersonation ledger. The
     signed cookie references a row here; expiry/revocation is
     enforced server-side from this row, never from the cookie.
   ============================================================ */

export const auditLog = pgTable("audit_log", {
  id: uuid("id").primaryKey(),
  actorUserId: uuid("actor_user_id"),
  effectiveUserId: uuid("effective_user_id"),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: uuid("target_id"),
  metadata: jsonb("metadata")
    .$type<Record<string, unknown>>()
    .notNull()
    .default({}),
  ipHash: text("ip_hash"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow(),
});

export const featureFlags = pgTable(
  "feature_flags",
  {
    id: uuid("id").primaryKey(),
    // 'user' | 'org' | 'global' (org arrives with M2 — M3-INT hook).
    subjectType: text("subject_type").notNull(),
    subjectId: uuid("subject_id"),
    flag: text("flag").notNull(),
    value: jsonb("value")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    updatedBy: uuid("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex("feature_flags_subject_flag_uq").on(t.subjectType, t.subjectId, t.flag)],
);

export const impersonationSessions = pgTable("impersonation_sessions", {
  id: uuid("id").primaryKey(),
  adminUserId: uuid("admin_user_id").notNull(),
  targetUserId: uuid("target_user_id").notNull(),
  // Email snapshot taken at start — the banner must render the target
  // identity without a cross-tenant profiles read (profiles RLS is
  // self-rows-only) and must not change if the target later renames.
  targetEmail: text("target_email").notNull(),
  reason: text("reason").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" })
    .notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow(),
});

export const orgMembers = pgTable(
  "org_members",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    role: text("role").$type<OrgRole>().notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] })],
);

export const orgInvites = pgTable("org_invites", {
  id: uuid("id").primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  email: text("email"),
  role: text("role").$type<"admin" | "member">().notNull(),
  // SHA-256 of the raw invite token — the raw token NEVER lands in the DB.
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "string" }),
  createdBy: uuid("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow(),
});

export const orgQuotas = pgTable("org_quotas", {
  orgId: uuid("org_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  // 0041 made the cap 200/month; 0042 pins the DB default and the org
  // bootstrap trigger to match (was 100).
  maxSessions: integer("max_sessions").notNull().default(200),
  monthlyOcrCalls: integer("monthly_ocr_calls").notNull().default(300),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow(),
});

export const shareLinks = pgTable("share_links", {
  id: uuid("id").primaryKey(),
  sessionId: text("session_id")
    .notNull()
    .references(() => sessions.id, { onDelete: "cascade" }),
  // SHA-256 of the raw share token — raw shown once, never stored.
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: uuid("created_by").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
  revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow(),
});

// OCR quota meter: one row per /api/ocr invocation (append-only, RLS
// default-deny on update/delete). Chosen over counting matches because
// re-OCR of the same match re-invokes the paid API while Rondo lobby
// exports inflate matches without OCR calls — see M2 report §6.
export const usageEvents = pgTable(
  "usage_events",
  {
    id: uuid("id").primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    kind: text("kind").notNull().default("ocr"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("usage_events_org_month_idx").on(t.orgId, t.createdAt)],
);

/* ============================================================
   Subscriptions (S1 campaign + S2 campaign, migrations 0040/0043).
   Manual per-user licensing (ERD §8 — read it before editing).

   - ONE row per user (PK user_id); licensing is per-user, not per-org.
   - plan is one of monthly / weekly / trial-weekly (SQL CHECK in 0043;
     default monthly). `trial-weekly` is mechanically a weekly subscription —
     the distinct value is for the admin console, the expiring-soon card and
     the operator's follow-up workflow. There is NO global free-access tier.
   - status is EXACTLY 'active' | 'revoked' (SQL CHECK). 'expired' is
     NEVER stored — it is derived from expires_at ≤ now at request time
     (D4 single-source-of-truth law; the nightly cron only writes audit
     events, it never mutates rows).
   - ocr_quota is the admin-authored TOTAL allowance for the CURRENT
     period (carry-in already included) — usage is always a live COUNT
     over usage_events (no aggregate columns, ERD §5 iron rule).
   - credit_days / credit_ocr are admin-authored frozen state: written by
     revoke (freeze leftover days/unused calls), cleared by resume (D5).
   - contact_name / contact_phone (0043) are operator-entered follow-up
     details. Nullable, admin-perimeter display ONLY: never in member-facing
     APIs/UI, logs or telemetry. The self-SELECT RLS policy is unchanged.
   - Writes happen ONLY through the service-role client
     (lib/admin/subscriptions.ts); the RLS policy set is self-SELECT only
     (subscriptions_self_select) — members read their own row via
     withUserDb, writes are default-denied under RLS.
   ============================================================ */

export type SubscriptionPlan = "monthly" | "weekly" | "trial-weekly";
export type SubscriptionStatus = "active" | "revoked";

export const subscriptions = pgTable(
  "subscriptions",
  {
    // FK to auth.users(id) ON DELETE CASCADE is declared in the SQL
    // migration (auth is a separate schema, not drizzle — same convention
    // as sessions.user_id above).
    userId: uuid("user_id").primaryKey(),
    plan: text("plan")
      .$type<SubscriptionPlan>()
      .notNull()
      .default("monthly"),
    status: text("status")
      .$type<SubscriptionStatus>()
      .notNull()
      .default("active"),
    periodStartedAt: timestamp("period_started_at", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
    ocrQuota: integer("ocr_quota").notNull().default(500),
    creditDays: integer("credit_days"),
    creditOcr: integer("credit_ocr"),
    grantedBy: uuid("granted_by").notNull(),
    note: text("note"),
    contactName: text("contact_name"),
    contactPhone: text("contact_phone"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("subscriptions_active_expiry_idx")
      .on(t.expiresAt)
      .where(sql`${t.status} = 'active'`),
  ],
);
