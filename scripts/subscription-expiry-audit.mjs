// S1/D4 — nightly subscription-expiry AUDIT cron (observability only).
//
//   node --env-file=.env.local scripts/subscription-expiry-audit.mjs
//   node --env-file=.env.local scripts/subscription-expiry-audit.mjs --dry-run
//
// VM crontab: `30 3 * * *` UTC (see ScrimlyPro-Oracle-Deploy-Runbook.md §8,
// next to the 03:10 backup / 03:20 prune jobs).
//
// The enforcement law (D4): expiry is LAZY — every request-time surface
// derives 'expired' from expires_at ≤ now; silence at expiry = cancel (the
// user becomes free). This script NEVER mutates subscription rows. It only
// writes append-only `subscription.expired` audit events for the admin bell,
// for rows that are active-but-expired and do not yet carry their event.
//
// Idempotent by dedup: one event per (action + target user + metadata
// expiresAt). Safe to re-run any number of times; concurrent runs dedup on
// the same key (a rare duplicate bell line is harmless; no data effect).
//
// Exit codes: 0 on success (including "nothing to do"); 1 only when the DB
// is unreachable or the audit insert fails — the cron must be loud about
// infrastructure failure, silent about an empty workload.
import { readFileSync } from "node:fs";

function dbUrl() {
  if (process.env.SUPABASE_DB_URL) return process.env.SUPABASE_DB_URL;
  try {
    const txt = readFileSync(".env.local", "utf8");
    const m = txt.match(/^SUPABASE_DB_URL=(.*)$/m);
    if (m) return m[1].trim();
  } catch {
    // fall through to the abort below
  }
  console.error("ABORT: SUPABASE_DB_URL is not set (env or .env.local)");
  process.exit(1);
}

const DRY_RUN = process.argv.includes("--dry-run");

const { default: postgres } = await import("postgres");
const sql = postgres(dbUrl(), { prepare: false, max: 1 });

try {
  // Active-but-expired rows: the stored status is still 'active' (D4 —
  // 'expired' is NEVER stored); expiry is derived from expires_at ≤ now.
  const expiredRows = await sql`
    select user_id, expires_at
    from subscriptions
    where status = 'active' and expires_at <= now()
    order by expires_at asc
    limit 500
  `;

  if (expiredRows.length === 0) {
    console.log(`[${new Date().toISOString()}] subscription-expiry-audit: nothing expired.`);
    await sql.end();
    process.exit(0);
  }

  // Existing dedup keys: (target user, metadata->>'expiresAt'). The
  // subscription.expired table is pilot-scale (one row per lapsed user), so a
  // full scan beats parameter-list gymnastics.
  const existing = await sql`
    select target_id, metadata->>'expiresAt' as expires_at
    from audit_log
    where action = 'subscription.expired'
  `;
  const seen = new Set(
    existing.map((e) => `${String(e.target_id)}:${String(e.expires_at)}`),
  );

  let written = 0;
  for (const row of expiredRows) {
    const expiresIso = new Date(row.expires_at).toISOString();
    const key = `${String(row.user_id)}:${expiresIso}`;
    if (seen.has(key)) continue;
    if (DRY_RUN) {
      console.log(
        `[dry-run] would audit subscription.expired for user ${row.user_id} (expires_at ${expiresIso})`,
      );
      written += 1;
      continue;
    }
    // Append-only audit row: actor NULL (cron-written, not an admin action),
    // metadata carries the expiresAt used for idempotent dedup. sql.json()
    // serializes ONCE — a plain string param double-encodes into jsonb (the
    // seed.mjs postgres.js lesson, in that file's header comment).
    await sql`
      insert into audit_log (id, actor_user_id, effective_user_id, action, target_type, target_id, metadata, ip_hash)
      values (
        gen_random_uuid(),
        null,
        null,
        'subscription.expired',
        'user',
        ${row.user_id}::uuid,
        ${sql.json({ expiresAt: expiresIso })}::jsonb,
        null
      )
    `;
    written += 1;
  }

  console.log(
    `[${new Date().toISOString()}] subscription-expiry-audit: ${DRY_RUN ? "dry-run, would write" : "wrote"} ${written} event(s) across ${expiredRows.length} expired row(s).`,
  );
  await sql.end();
  process.exit(0);
} catch (err) {
  console.error("subscription-expiry-audit failed:", err);
  try {
    await sql.end();
  } catch {
    // ignore — we are already failing
  }
  process.exit(1);
}
