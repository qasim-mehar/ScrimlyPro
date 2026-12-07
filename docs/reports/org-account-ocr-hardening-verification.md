# Org-free scrim creation, real account identity, OCR model resilience — verification report

PR body for `fix/org-account-ocr-hardening` → `main`. **Do not merge/deploy from this branch without owner review** (per master prompt §2D this change opens the PR only).

- BASE_SHA: `756a37932d436465b6983ea563bd95b86f14cf13` (`origin/main`, deployed line)
- Branch: `fix/org-account-ocr-hardening`
- Worktree: `../scrimlypro-final-fixes` (primary tree untouched)

## Outcome

1. Scrim creation no longer asks for an Organization: the Personal org is resolved server-side and submitted invisibly; tenancy verification on the server is unchanged.
2. The global account header now shows the real signed-in email on every app page (server-resolved), and anonymous visitors get an honest “Sign in” link instead of the hardcoded “Account”.
3. OCR provider outages are caught at deploy time when a model is retired, retried once with backoff at runtime, reported honestly to users, and alerted in the OCR report.

## Behavior changes by file

**Workstream A — org-free wizard**
- `components/forms/CreateSessionWizard.tsx`: Organization fieldset/select removed; `selectedOrg` org-name displays removed from the Confirm step and the summary rail; component now takes a single `orgId: string` prop kept in the `SessionDraft` (no picker state). If the id ever fails validation, the `orgId` issue renders inline at the top of step 1 (`role="alert"`) and blocks Continue — never a silent empty submission.
- `app/sessions/new/page.tsx`: resolves the caller's org via `ensurePersonalOrg` (bootstraps Personal when none) under `withUserDb` and passes only the id. `createSessionAction`'s `fetchOrgRole` membership check is untouched, so a foreign `orgId` is still rejected server-side.

**Workstream B — account identity**
- `app/layout.tsx`: root layout is now async and resolves the display email server-side (`getAuthedUser()`, fail-safe to `null`), passing `initialEmail` to `AccountHeader`.
  - Deviation from the master prompt's prescribed `getEffectiveUser()` seam, with reason: the repo ESLint perimeter (`lib/admin/**` importable only from `app/admin/**` and the two `lib/auth` guard files) rejects that import in `app/layout.tsx` — lint went red (1 error). `getAuthedUser` is the sanctioned non-redirecting precedent (`app/page.tsx`, invite page). Consequences documented in code: real vs effective identity during impersonation, per-request rendering cost, transient-null display behaviour.
- `components/auth/AccountHeader.tsx`: display email derives from the server prop first; browser-session fetch is fallback-only (never clears a server-known email). Prop changes are followed via render-phase adjustment (no stale frame when identity changes A→B or A→null).
- `components/app/AccountMenu.tsx`: with no known email it now renders a pinned neutral **Sign in** link (`/login`) — no fabricated “Account” identity, no sign-out affordance. With an email it shows that email under “Signed in as”. Dashboard/admin shells unchanged (same `email` prop shape).

**Workstream C — OCR hardening**
- `lib/gemini/model-health.ts` (new, pure): `parseModelChain` (trim/drop-empties/dedupe, repo defaults), `classifyModelCheckError` (numeric status outranks message; rate-limit markers outrank a stray “404”), `evaluateModelHealth` (exit 1 only on `not_found`), `formatModelHealthResult` (model + status class only — never messages/secrets), `providerErrorAlert`/`formatProviderErrorAlert`.
- `scripts/check-ocr-models.mjs` (new): metadata lookup `ai.models.get` per configured model (no generation tokens); reads `GEMINI_*` from env or repo-root `.env.local`/`.env` (incl. `export` prefix and inline comments); **any failure to run the check warns and exits 0** — only a positively-retired model (404) exits 1.
- `lib/gemini/client.ts`: runtime chain now built by the shared `parseModelChain` (the checked chain is the attempted chain — blank `GEMINI_MODEL` can no longer desync them); `generateSquads` walks the chain at most twice: a second pass runs only when every model failed retryably, after one injectable delay (default 2s, `retryDelayMs`/`sleep` opts). Fail-fast summary now retains earlier passes' failures.
- `lib/ocr/upload-feedback.ts`: `MODEL_FAILED` copy is now “The AI reader is temporarily busy” / “…temporarily unavailable — not because of your screenshots” / “Wait a moment, then retry with the same files… enter this match by hand.” The `UNKNOWN` fallback's screenshot-blame line was also neutralized.
- `scripts/ocr-report.mjs`: text mode prints `ALERT provider-error rate X% (n/m calls) exceeds 10% threshold` when provider errors exceed **10%** of calls over **≥20** calls; JSON mode output shape unchanged.
- `scripts/deploy.sh`: `git pull` + model check now run **before** `systemctl stop` (see review #1 below), then stop → `npm ci` → migrate → build → secrets → start. A retired model aborts with production still serving.
- `ScrimlyPro-Oracle-Deploy-Runbook.md` §5.2: fallbacks fixed from retired `gemini-2.5-flash-lite,gemini-2.0-flash-lite` to `gemini-3.5-flash-lite` (matching repo defaults); §5.3 documents the check.

## Rules as implemented

- **Org resolution:** page → `ensurePersonalOrg(effective user)` → single `orgId` prop → draft → action re-verifies membership (`fetchOrgRole`) and quota in-transaction. Client never chooses among orgs; `orgId` stays required in draft/DB/RLS; `/orgs/**` untouched.
- **Email source:** server `getUser`-validated identity in root layout → `initialEmail` → header display (+ browser fallback only when server gave none). Display-only; all authorization re-checked server-side.
- **Model-health classes:** OK / 404 `not_found` = FAIL / 429 `rate_limited`, 5xx `server_error`, network, unknown = WARN. Exit 1 iff ≥1 `not_found`.
- **Backoff bounds:** exactly one extra pass, only after an all-retryable pass; one sleep (default 2000ms, injectable/zero in tests); no second pass after success, parse failure, or non-retryable error; failed reads still write no usage event (one accepted read = one scan).
- **Alert threshold:** provider-error rate strictly >10% with ≥20 calls in the report window (text mode only).

## Tests + gates (actual results in this sandbox)

New/changed tests: `tests/gemini-model-health.test.ts` (chain parse incl. defaults/blank handling, classification incl. stray-404-in-quota-message, 404-only exit, secret-free output, alert threshold/min-sample/clamp, spawned-shell tests for ocr-report ALERT above/below + check-script no-key exit-0); `tests/gemini.test.ts` (two-pass counts 3→6 for all-fail cases, injected-sleep backoff suite incl. zero-delay/non-retryable/parse/success cases, pass-2 fail-fast summary retention, blank-primary default); `tests/ocr-upload-feedback.test.ts` (MODEL_FAILED + UNKNOWN no-blame copy); `tests/free-tier-ux.test.ts` (rendered wizard has no org affordance and renders the orgId issue when unresolved, SSR known-email vs anonymous Sign-in, layout wiring).

Gates:
- `npx tsc --noEmit` — **pass** (on a clean tree; local build-generated `.next/types` for untouched routes was removed — see build note).
- `npm run lint` — **pass, 0 errors** (100 pre-existing warnings in untouched files).
- Targeted §6 vitest set — all non-DB tests pass (139/139 in `gemini` + `gemini-model-health` + `ocr-upload-feedback`; identity/wizard tests in `free-tier-ux` pass). DB-backed tests in `free-tier-ux` (7) and `session-create` (7) cannot run here: **no local Postgres** (`ECONNREFUSED 127.0.0.1:54322`, no docker/postgres binaries on this box) — they fail in `testDb()` setup before changed code.
- `npm test` (full) — **1880 passed, 351 failed, 0 assertion failures**: every failure is the absent local Postgres (34 DB-backed files), pre-existing environment limitation, unchanged by this diff.
- `npm run build` — webpack compile **succeeded** (“✓ Compiled successfully”); then Next's generated-route-type check fails on 4 untouched API routes (`app/api/ocr`, `…/ocr/status`, `…/dashboard/search`, `…/orgs/[id]/invites`, `…/sessions/[id]/share`) in this sandbox, and Turbopack fails earlier on Google-Fonts module resolution (copied `node_modules` + flaky font network). No `app/api` file is touched by this diff; owner/CI should confirm a clean build on a proper `npm ci` install.
- `npm run verify:secrets` — **pass** on the fresh compiled output.
- Live smokes: `node scripts/check-ocr-models.mjs` → `OK gemini-3.1-flash-lite`, `OK gemini-3.5-flash-lite`, exit 0. `ocr-report.mjs --file` fixtures → ALERT at 15% (3/20), quiet at 5% (1/20), JSON unchanged.

## Review pass (§7)

Hostile read-only subagent review of the §4 fence diff. Verdict verbatim: **“FIX FIRST — blocker is #1 (deploy abort-after-stop, including non-404 throw paths). The rest are minor/nit and can ride along or follow up.”** Fence itself was judged clean; tenancy, cross-user email leak, retry bounds/metering, model-check core, alert, and MODEL_FAILED copy hunts came up clean.

| # | Finding | Disposition |
|---|---|---|
| 1 MAJOR | Deploy check ran post-stop under `set -e`; a 404 (or any non-404 throw, e.g. old Node) aborted with production stopped | **Fixed:** check runs pre-stop after pull; script warns+exits 0 on any failure to run; only a positive 404 exits 1 |
| 2 MINOR | Layout cookie read opts routes dynamic; catch-all conflates anonymous vs auth-broken; 3× getUser cost | **Documented** in `app/layout.tsx` (coupling, cost, transient display consequence); behaviour unchanged by design |
| 3 MINOR | Real vs effective identity divergence under impersonation | **Documented** as a deliberate decision in layout comment + here (perimeter-justified `getAuthedUser` deviation) |
| 4 MINOR | AccountHeader prop-sync one frame stale; transitions untested | **Fixed:** render-phase adjustment + derived email (no stale frame). Transition coverage remains SSR-level (repo has no DOM harness) — noted as residual |
| 5 MINOR | Signed-in-with-null-email conflated with anonymous (no sign-out) | **Accepted/documented:** indistinguishable under current `AccountMenu` contract without out-of-fence caller changes; email/password auth always yields an email. Residual risk below |
| 6 MINOR | Second pass not deadline-aware; budget comment overclaimed | **Fixed (comment):** accurate bound stated (dispatch-gated by queue; one dispatched call can overrun ≤60s; corrective/consensus multipliers noted). Threading deadlines needs out-of-fence `parse.ts`/queue changes |
| 7 MINOR | Check chain could diverge from runtime chain (blank primary, env-parser edges, `models.get` ≠ generation) | **Fixed:** single shared `parseModelChain` used by runtime + checker; `.env` parser handles `export`/inline comments; `models.get` limitation documented. Generation-availability remains a runtime signal |
| 8 MINOR | `UNKNOWN` fallback still blamed screenshots | **Fixed:** neutral copy + test |
| 9 MINOR | Source-substring tests; `.mjs` shells untested; stray-404 false-block edge | **Mostly fixed:** classify precedence fixed + tested; ocr-report ALERT and check-script no-key paths now spawned-shell-tested. Some source-level layout assertions remain (house pattern; rendered behavioural tests sit beside them) |
| Nits | Untrimmed email display; unreachable avatar branch; alert >100% cosmetic; pass-2 fail-fast dropped pass-1; default-string pins | **Fixed** (trim, branch removal, clamp, summary retention). Default pins accepted |

## Residual risks / deploy note

- **Owner must run the DB-backed suites** (local Supabase/Postgres) and a **live browser pass** (wizard step 1 with/without org, header identity on `/sessions/**` after login/logout/impersonation refresh, OCR failure panel copy) — neither was possible in this sandbox (no Postgres, no browser harness in repo).
- **Build:** confirm `npm run build` (Turbopack) green on a clean `npm ci` install (Oracle/CI); locally only the webpack compile succeeded, with the pre-existing generated-route-type errors above.
- `models.get` proves catalog existence, not per-key generation availability (the old 2.x names still return catalog OK while generation was the reported failure) — the prompt-mandated mechanism; runtime classification + second pass remain the safety net.
- Second-pass deadline overshoot is bounded but real (see #6); `docs/QA/ocr-failure-paths.md` still quotes the old MODEL_FAILED heading (out of fence — update when next touched).
- **Deploy:** after merge, deploy normally; `deploy.sh` now aborts pre-stop if a configured model is retired — fix `GEMINI_MODEL`/`GEMINI_MODEL_FALLBACKS` in `.env.local` (expect `gemini-3.1-flash-lite` + `gemini-3.5-flash-lite`) and re-run. Nothing was merged or deployed by this change.
