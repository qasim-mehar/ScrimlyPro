-- ============================================================
-- S1 campaign: manual per-user subscription licensing (ERD §8).
-- ONE row per user (licensing unit = the USER, not the org — D2).
-- 'expired' is NEVER stored: derived from expires_at ≤ now at
-- request time (D4). Writes go through the service-role client only;
-- the RLS policy set is self-SELECT only.
-- ============================================================

CREATE TABLE "subscriptions" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"plan" text DEFAULT 'monthly_paid' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"period_started_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ocr_quota" integer DEFAULT 500 NOT NULL,
	"credit_days" integer,
	"credit_ocr" integer,
	"granted_by" uuid NOT NULL,
	"note" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriptions_status_check" CHECK ("status" IN ('active','revoked'))
);
--> statement-breakpoint
-- FK to auth.users declared in SQL (auth is not a drizzle schema — same
-- convention as sessions.user_id in 0003).
alter table public.subscriptions
  add constraint subscriptions_user_id_fkey foreign key (user_id) references auth.users (id) on delete cascade;
alter table public.subscriptions
  add constraint subscriptions_granted_by_fkey foreign key (granted_by) references auth.users (id);
--> statement-breakpoint
alter table public.subscriptions enable row level security;
alter table public.subscriptions force row level security;
--> statement-breakpoint
-- Members may read ONLY their own row (the plan card / trial banner /
-- quota read via withUserDb). No INSERT/UPDATE/DELETE policies exist:
-- every write happens through the service-role client
-- (lib/admin/subscriptions.ts), like feature_flags.
CREATE POLICY "subscriptions_self_select" ON "subscriptions"
  FOR SELECT TO authenticated USING (user_id = auth.uid());
--> statement-breakpoint
-- Nightly expiry-audit scan + the admin console's expiring-soon card.
CREATE INDEX "subscriptions_active_expiry_idx" ON "subscriptions" USING btree ("expires_at") WHERE "status" = 'active';
