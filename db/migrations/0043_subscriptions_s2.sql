-- ============================================================
-- S2 campaign: admin-controlled trials + follow-up contact fields.
--
-- S1's global free trial is GONE. Licensing is one row per user with one of
-- three grantable plans: 'monthly' (the default), 'weekly', 'trial-weekly'.
-- A weekly trial is mechanically a weekly subscription — the distinct value
-- exists only for the console filter, the expiring-soon card and the
-- operator's follow-up workflow (ERD §8).
--
-- RLS is UNTOUCHED: subscriptions_self_select stays self-SELECT only, so a
-- member can read their own row (including their own contact fields) and
-- every write still goes through the service-role client. No new policies.
-- ============================================================
--> statement-breakpoint
-- Existing rows were all S1 monthly_paid grants; they become monthly plans.
UPDATE public.subscriptions SET "plan" = 'monthly' WHERE "plan" = 'monthly_paid';
--> statement-breakpoint
ALTER TABLE "subscriptions" ALTER COLUMN "plan" SET DEFAULT 'monthly';
--> statement-breakpoint
-- Lock the three plan values at the DB boundary (house style: the status
-- CHECK in 0040). 'expired' remains derived, never stored.
ALTER TABLE "subscriptions"
  ADD CONSTRAINT "subscriptions_plan_check"
  CHECK ("plan" IN ('monthly','weekly','trial-weekly'));
--> statement-breakpoint
-- Operator-entered follow-up details. Nullable: legacy rows and grants with
-- no contact info stay clean. Admin perimeter only (console/detail/cards).
ALTER TABLE public.subscriptions ADD COLUMN "contact_name" text;
--> statement-breakpoint
ALTER TABLE public.subscriptions ADD COLUMN "contact_phone" text;
