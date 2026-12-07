-- 0045: Phase 2 remainder — guest squads + consensus double-read warnings.
--
-- Three minimal columns, one migration:
-- - match_results.is_guest (boolean, default false): guest squads are kept
--   in match history but excluded from standings, MVP and roster learning.
-- - matches.read_warnings (jsonb, default '[]'): persisted outcome of the
--   opt-in consensus double-read (agreed / disagreement / unavailable).
-- - matches.guest_placements (jsonb, default '[]'): placements ticked guest
--   at confirm, persisted like absent_team_ids so an unlock→reopen cycle
--   reloads the guest ticks instead of silently promoting the squad back
--   to competitive on reconfirm (hostile-review finding 1). Cleared on
--   re-read, like the absent marks.
-- Existing rows backfill from the DEFAULTs; no other schema change.
--
-- Provenance: generated with `npm run db:generate` against lib/db/schema.ts
-- (as 0016_famous_cloak + a folded 0017 for guest_placements after the
-- review fix; renamed to the 0045 block like 0044 before it). The generated
-- SQL contained NO phantom statements. The generated snapshot
-- (meta/0045_snapshot.json, prevId re-tied to the 0044 snapshot) describes
-- the full current schema, so the next generate diffs clean.
ALTER TABLE "match_results" ADD COLUMN "is_guest" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "read_warnings" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "matches" ADD COLUMN "guest_placements" jsonb DEFAULT '[]'::jsonb NOT NULL;
