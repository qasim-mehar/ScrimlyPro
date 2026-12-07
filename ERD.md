# SCRIMLYPRO — ENTITY RELATIONSHIP DOCUMENT (v1-CORE)

**Status:** ACTIVE · Single source of truth for DATA.
Companions: `PRD.md` (what), `PLAN.md` (build order).

## 1. Diagram

```mermaid
erDiagram
    sessions ||--o{ teams : "has"
    sessions ||--o{ matches : "has"
    teams ||--o{ rosters : "learns (invisible)"
    matches ||--o{ match_results : "yields"
    teams ||--o{ match_results : "scored in"
    sessions ||--|| mvp_lists : "finalizes (0..1)"

    sessions {
        text id PK "uuid v4 (TEXT in SQLite)"
        text name
        int planned_matches "1..6"
        int team_count "4..25"
        text template_id
        text scoring_rules "JSON, see PRD §6"
        text status "active | completed"
        text created_at "ISO-8601 UTC"
    }
    teams {
        text id PK
        text session_id FK
        text name
        text logo_url "data URL, nullable"
        int slot_number "1..99, nullable, unique per session"
    }
    rosters {
        text team_id FK "PK(team_id, player_norm)"
        text player_norm
        text display_name
    }
    matches {
        text id PK
        text session_id FK
        int match_no "UNIQUE(session_id, match_no)"
        text status "draft | confirmed"
        text raw_squad_data "JSON, nullable — OCR draft"
        text absent_team_ids "JSON string[], default [] — teams marked did-not-play"
        text read_warnings "JSON ReadWarning[], default [] — opt-in consensus double-read outcome"
        text guest_placements "JSON number[], default [] — placements ticked guest at confirm (survives unlock)"
        text created_at
        text confirmed_at "nullable"
    }
    match_results {
        text id PK
        text match_id FK
        text team_id FK
        int placement "1..25"
        int kills "team total this match"
        int placement_points
        boolean is_guest "default false — guest squad: kept in history, excluded from standings/MVP/rosters"
        text players "JSON [{name,kills}] raw OCR names"
    }
    mvp_lists {
        text session_id PK
        text entries "JSON [{rank,name,teamId,kills}]"
        int locked "0|1"
        text locked_at "nullable"
    }
```

## 2. SQLite implementation mapping

Implemented via Drizzle + better-sqlite3 at `./data/scrimly.db` (gitignored; folder auto-created). Type mapping: `uuid` → `TEXT`, `jsonb` → `TEXT` via Drizzle mode:"json" + $type<> (no separate helpers), `timestamptz` → `TEXT` ISO-8601 UTC, `boolean` → `INTEGER`. IDs are uuid v4 generated in app code.

**Constraints** (enforced in app layer + checked in tests): `planned_matches` 1–6 · `team_count` 4–25 · `match_no` 1..planned · `placement` 1..team_count · squad 1–4 players · `UNIQUE(session_id, name)` on teams · `UNIQUE(session_id, slot_number) WHERE slot_number IS NOT NULL` on teams · `slot_number` 1–99 · `UNIQUE(session_id, match_no)` on matches.

**Indexes:** `teams(session_id)`, `teams(session_id, slot_number)` unique partial, `rosters(team_id)`, `matches(session_id)`, `match_results(match_id)`, `match_results(team_id)`.

## 3. Standings derivation (THE cumulative computation)

Never stored. Single implementation in `lib/scoring` used by both the HTML standings table and the graphic (one source, two consumers). Guest results (`match_results.is_guest = true`) are excluded entirely — no pp/kp/wwcd; the team still appears as a registered row (all-zero if it has only guest results).

```sql
-- documentation sketch; the TS function is authoritative
SELECT t.id, t.name,
       COUNT(*) FILTER (WHERE r.placement = 1)            AS wwcd,
       SUM(r.placement_points)                            AS pp,
       SUM(r.kills)                                       AS kp,
       SUM(r.kills) + SUM(r.placement_points)             AS total
FROM match_results r
JOIN matches m ON m.id = r.match_id AND m.status = 'confirmed'
JOIN teams   t ON t.id  = r.team_id
GROUP BY t.id
ORDER BY total DESC, wwcd DESC, kp DESC, pp DESC, t.name ASC;
```

## 4. Roster learning (suggestion data — never rendered)

On confirm of match N: upsert every mapped squad's player names (normalized per `lib/matching/normalize`) under the mapped team; `display_name` = first-seen raw spelling. Guest squads are skipped (not roster evidence). On unlock of a match: rebuild rosters from remaining confirmed matches only (guest rows skipped there too).

## 5. Iron rules

- No aggregate columns anywhere. Standings, MVP totals, WWCD counts are always derived. Fixing/deleting any match is therefore always safe.
- `mvp_lists.entries` is written once on Lock and is the ONLY source for the MVP graphic afterward. (Explicit, confirmed **Rebuild from current results** is the one exception path: it clears `entries` + unlocks in one transaction so the editor re-opens from the fresh aggregate draft; plain Unlock retains entries. A locked list is flagged stale — never auto-rebuilt — when a confirmed match's `confirmed_at` is after `locked_at`.)
- Unlock = delete that match's `match_results` + `status→draft` + rosters rebuild (order matters; do it in one transaction).
- Re-confirm of a draft replaces its results idempotently.
- `rosters` is invisible plumbing — never shown in any UI.

## 6. Port to Supabase (AS BUILT in M1 — this section is authoritative for the Postgres schema)

M1 (`m1-multitenancy-foundation`, see docs/reports/M1-implementation-report.md) implemented the port:

- **Types:** TEXT uuid PKs stay TEXT (app-generated `crypto.randomUUID`); TEXT ISO timestamps → `timestamptz not null default now()` (drizzle `mode:"string"`); JSON text columns → `jsonb`; `mvp_lists.locked` → `boolean`. Table/column/index names byte-identical to the SQLite original.
- **Tenancy:** `sessions.user_id uuid NOT NULL` (migration 0003; FK to `auth.users` on delete cascade) + new `profiles` table (`id` = `auth.users.id`, `role` default `'user'` for M3, insert trigger on `auth.users`, escalation guard). All other tables stay scoped via the `session_id` FK chain — user_id lives ONLY on sessions.
- **RLS:** enable + FORCE RLS on all 7 tables; 27 policies, all `to authenticated`, insert/update/delete pairing USING + WITH CHECK, child tables via EXISTS walks to `sessions.user_id`; no global reference tables exist; profiles has no delete policy (default deny).
- **Auth:** Supabase Auth (GoTrue) email+password, server-mediated through `/api/auth/*`; identity only via `getUser()`. Next 16 convention: `proxy.ts` (middleware renamed) refreshes tokens + redirects; every route/page re-checks independently.
- **DB access law:** tenant request paths run through `withUserDb` (lib/db/user.ts: transaction-scoped `set_config('role','authenticated')` + verified JWT claims → RLS is the backstop); `getDb()` (owner role) and `lib/db/admin.ts` are eslint-banned from the request path.
- **Deferred deltas (not built):** team logos → Storage bucket paths (data URLs still in `teams.logo_url`); `ocr_usage`/`shared_links` tables (M2/M4); MVP aggregation/standings remain TS pure functions (not moved to SQL).
- **Local dev:** Postgres 14+ works without Docker — migration `0002` conditionally creates the `auth` schema stand-in (`auth.users`, `uid()`, `jwt()`) + `authenticated` role; all blocks no-op on a hosted project.`

## 7. Wave 1 integrated state (M2 orgs + M3 admin)

- **Org tables** (migrations 0010–0014): `organizations`, `org_members` (PK
  org+user, role owner|admin|member — role transitions are RLS-enforced:
  owner-grant and owner-row mutation require actor-owner), `org_invites`
  (role DB-bounded to member|admin; SHA-256 hash-at-rest tokens),
  `org_quotas` (platform-owned: SELECT-only for members, minted only by the
  bootstrap trigger with 200 sessions/month + 300 OCR calls (0042) — raising
  a limit is a platform-side SQL operation),
  `share_links` (hash-at-rest tokens), `usage_events` (append-only OCR
  meter, per-USER enforcement: the limit is the org's
  `monthly_ocr_calls`, the count is the user's month-total across ALL orgs).
- **Admin tables** (migration 0020): `audit_log` (append-only, no
  update/delete policy for anyone), `feature_flags`, `impersonation_sessions`.
- **Two-layer law (as extended in wave 1):** `withUserDb` role-switch + RLS
  is the suspenders; the belt predicates are org-membership
  (`orgMemberPredicate`) on every tenant root select. The M3 guards run on
  EFFECTIVE identity (`getEffectiveUser` — impersonation target when a
  valid ledger-backed cookie exists) and probe the kill switch
  (`is_user_disabled()`) — every authed route, action, and page, org
  surfaces included (wave1(6) fold).
- **Org-level kill switch: RESERVED-until-M4.** `feature_flags` accepts
  `subject_type='org'` (schema + M3-INT markers), but no request path
  probes it. The one audited disable path is the user kill switch via the
  Tenants console; `/admin/flags` REFUSES `('user','disabled')` (tested) —
  an org-subject `disabled` flag would be inert until M4 wires the probe.

## 8. S1 subscriptions (manual licensing — campaign S1)

S1 adds one table. Every rule below is product law (owner-locked decisions
D1–D12); the migration is `db/migrations/0040_subscriptions.sql`.

```sql
CREATE TABLE public.subscriptions (
  user_id           uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  plan              text NOT NULL DEFAULT 'monthly'
                    CHECK (plan IN ('monthly','weekly','trial-weekly')),
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  period_started_at timestamptz NOT NULL,
  expires_at        timestamptz NOT NULL,
  ocr_quota         integer NOT NULL DEFAULT 500,  -- this period's TOTAL allowance (incl. carry-in)
  credit_days       integer,                       -- frozen leftover days at revoke; restored on resume
  credit_ocr        integer,                       -- frozen unused calls at revoke; restored on resume
  granted_by        uuid NOT NULL,
  note              text,
  contact_name      text,                          -- operator-entered, admin-display only (S2)
  contact_phone     text,                          -- operator-entered, admin-display only (S2)
  updated_at        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY subscriptions_self_select ON public.subscriptions
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE INDEX subscriptions_active_expiry_idx
  ON public.subscriptions (expires_at) WHERE status = 'active';
```

- **S2 plan types (migration 0043).** `plan` is `monthly` (default),
  `weekly` or `trial-weekly`. `trial-weekly` is mechanically identical to
  `weekly` (same 7-day term, same quota, same carry-over); the distinct value
  exists only for the admin console filter, the expiring-soon card and the
  operator's follow-up workflow. The S1 global trial (tier, constants and
  banner) is deleted — no row means FREE, never a trial. Existing rows were
  backfilled to `monthly` by 0043. `contact_name` / `contact_phone` are
  nullable operator-entered follow-up details: displayed in the admin
  perimeter only (console rows, subscription detail, expiring-soon card,
  attention modal), never in member-facing APIs/UI, logs or telemetry. RLS
  is unchanged — the self-SELECT policy still exposes only the member's own
  row (including their own contact fields); no new policies.
- **Renewal carry-over** (D5): continue/resume use calendar `addMonths` with
  month-end clamping (Jan 31 → Feb 28). The clamp shifts the anchor day for
  subsequent months (Feb 28 + 1 month = Mar 28, not Mar 31) — inherent to
  clamping, deliberate, and pinned by tests. Continue STACKS on the row's own
  expiry (remaining days preserved) and carries `max(0, ocr_quota − used)`
  into the new allowance; resume-after-revoke also restores frozen
  `credit_days`/`credit_ocr` and clears them. `continue` is defined for
  ACTIVE rows only — a lapsed (expired) row must go through resume.
- **Derived-status law.** `'expired'` is NEVER a stored status — it is derived
  from `expires_at ≤ now` (`deriveSubscriptionStatus` in
  `lib/subscriptions/entitlement.ts`). Stored statuses are exactly
  `active | revoked` (SQL CHECK). Expiry = the user silently becomes free;
  nothing mutates the row at expiry. The nightly cron
  (`scripts/subscription-expiry-audit.mjs`) ONLY writes idempotent
  `subscription.expired` audit events for the admin bell (dedup:
  same action + target + `metadata->>'expiresAt'`); it never touches the
  subscription rows.
- **No aggregate columns.** `ocr_quota` is the admin-authored TOTAL allowance
  for the current period (carry-in included); usage is always a live COUNT
  over `usage_events` since `period_started_at` (append-only, one row per
  successful ingest — the R10 meter-on-success law is untouched). `credit_days`
  / `credit_ocr` are admin-authored frozen state written by revoke and cleared
  by resume — never derived counters.
- **RLS policy set.** Self-SELECT only (own row via `auth.uid()`); NO
  member INSERT/UPDATE/DELETE policies (default deny). ALL writes go through
  the service-role client in `lib/admin/subscriptions.ts`, importable ONLY
  from `app/admin/**` / `app/api/admin/**` (the existing ESLint perimeter —
  no new exceptions). Member surfaces read their own row via `withUserDb`
  (`lib/subscriptions/queries.ts`).
- **Quota supersession.** `subscriptions.ocr_quota` supersedes
  `org_quotas.monthly_ocr_calls` for the AI OCR gate. `org_quotas` is NOT
  dropped: `max_sessions` stays enforced on session create (calendar month, 200 default) and
  `monthly_ocr_calls` becomes vestigial (kept for query stability; the
  dashboard's org quota-pressure widgets are historical context only). The
  per-user meter is still per-USER across ALL orgs (0014 law) — the COUNT
  window is now the subscription's `period_started_at` instead of the calendar
  month.
- **Entitlement precedence chain** (`resolveEntitlement`): platform-admin
  override (D12 — unlimited AI, all graphics, no subscription row needed) →
  paid (row `active` AND `expires_at > now`, any plan: `monthly` / `weekly` /
  `trial-weekly`) → free (no AI at all — 403 `SUBSCRIPTION_REQUIRED` on
  `/api/ocr`; graphics limited to `FREE_AESTHETIC_IDS`). *(Superseded: all
  graphics are now free for everyone; the paid difference is AI scanning.)*
  There is NO global
  trial tier: a missing, expired, or revoked row lands in the free tier
  immediately (D4: "silence at expiry = cancel"; resume/renew restores
  access). Existing sessions with paid aesthetics keep rendering forever
  (legacy-row law).
- **One-user-one-org doctrine** (D10): every user holds exactly ONE
  auto-created "Personal" org (`ensurePersonalOrg` remains the tenancy
  anchor on the dashboard and `/sessions/new`). Org mutations (create org,
  create/revoke invite, remove member) are platform-admin-only server-side;
  member-facing org management UI is removed from navigation. Existing
  multi-org users stay untouched; org-table RLS is unchanged.
