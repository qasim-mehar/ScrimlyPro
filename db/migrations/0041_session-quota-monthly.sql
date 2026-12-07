-- The session cap is now a calendar-month allowance (default 200/month).
-- Bump only untouched defaults (100); admin-customized values stay as authored.
-- The monthly window is computed in lib/orgs/quotas.ts — no schema changes here.
update org_quotas set max_sessions = 200 where max_sessions = 100;
