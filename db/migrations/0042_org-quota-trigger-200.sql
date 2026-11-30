-- 0042: align the org-quota bootstrap with 0041's 200/month session cap.
-- 0014's trigger inserts only org_id, so it inherited 0010's DEFAULT 100:
-- organizations created after 0041 still minted a 100-session quota row.
-- Pin both platform-owned defaults explicitly in the SECURITY DEFINER trigger
-- (org_quotas is SELECT-only for tenants, so they cannot influence this).
create or replace function public.org_quotas_bootstrap()
returns trigger
language plpgsql
security definer
set search_path = public
as $func$
begin
  insert into public.org_quotas (org_id, max_sessions, monthly_ocr_calls)
  values (new.id, 200, 300)
  on conflict (org_id) do nothing;
  return new;
end
$func$;
--> statement-breakpoint
-- Keep the column default in step with the drizzle schema and 0041's cap for
-- any insert path that omits max_sessions.
alter table public.org_quotas alter column max_sessions set default 200;
--> statement-breakpoint
-- Heal orgs created between 0041 and 0042 (idempotent). Customized values
-- other than the legacy 100 default are left as authored.
update public.org_quotas set max_sessions = 200 where max_sessions = 100;
