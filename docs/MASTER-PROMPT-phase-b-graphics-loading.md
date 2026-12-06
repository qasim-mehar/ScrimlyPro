# MASTER PROMPT — Phase B: template-art caching, preview-load timeout/retry, dwell-gated prefetch

> Planner status (not part of the prompt): validated against merged `main` at `1d5ee31` (PRs #29/#30 merged). All open questions were resolved with the planner's recommendations, baked in below as final decisions: cache `public, max-age=86400, stale-while-revalidate=604800`; preview timeout 20_000 ms; hover dwell 200 ms; module-level settled set; timeout-only retry (hard-error settle unchanged); retry UI outside the export stage and outside the aria-hidden overlay; dwell also on locked chips; SSR + source-pin tests (no new dependencies); public share preview inherits the same canvas behavior.
>
> Copy everything below the line and give it to the coding agent that implements Phase B.

---

ROLE: Implement Phase B (graphics loading behavior) as ONE PR with THREE commits.
Do not start until `git fetch` confirms `origin/main >= 1d5ee31` (PRs #29/#30 merged)
and the start-gate tests pass on the untouched base.

## 1. Context anchors

- Phase A is merged: 37 referenced art srcs in `lib/graphics/aesthetics.ts` are recompressed
  (WebP <=1620px wide, a few pinned copy-originals), masters in `design-sources/`,
  ~15.9 MB served total, default trio ~391 KB (`tests/graphics-art-assets.test.ts:300-302`).
  Phase A changed assets only.
- Engine: the exported PNG is the preview DOM rasterised in the visitor's browser
  (html-to-image, double `toPng`, explicit 1080x1620, pixelRatio 1 —
  `components/graphics/export.ts:25-77`). No server rendering.
- Read before touching anything: `components/graphics/GraphicCanvas.tsx`,
  `export.ts`, `DownloadPngButton.tsx`, `AestheticChips.tsx`,
  `GraphicLoadingOverlay.tsx`, `components/session/GraphicsTab.tsx`,
  `components/session/SessionView.tsx` (tab mount at `:410`),
  `next.config.ts`, `lib/graphics/aesthetics.ts` (DO NOT EDIT — geometry is
  pinned by `tests/graphics-*.test.ts`), `app/globals.css` skeleton block
  (~`:178-263`), `ScrimlyPro-Oracle-Deploy-Runbook.md:327-331` (Caddy).
- This repo's Next is 16.4.6 with breaking changes vs training data: read
  `node_modules/next/dist/docs/01-app/03-api-reference/05-config/01-next-config-js/headers.md`
  and `.../03-file-conventions/public-folder.md` before writing config code.
- Verified facts (do not re-litigate): `/templates/*` currently gets
  `Cache-Control: public, max-age=0` (Next public-folder default) with all 5
  security headers; per the deploy runbook Caddy is a bare `reverse_proxy`
  with no header directives (passes Next headers through).
- Constants are FIXED decisions: cache lifetime `86400`/`604800`, preview
  timeout `20_000` ms, hover dwell `200` ms. Use them verbatim. Never invent
  load-time measurements; real-world Slow-4G/production numbers are measured
  by the owner after deploy.

## 2. Mission + out-of-scope

Branch `fix/graphics-loading-phase-b` from `origin/main`. Three commits, in order:

1. `perf(graphics): cache /templates art with long-lived Cache-Control`
2. `fix(graphics): preview-load timeout with retry; survive canvas remounts`
3. `perf(graphics): dwell-gate aesthetic hover prefetch`

OUT OF SCOPE: geometry/config values; export engine rewrite (note only: it
embeds art as base64 in two passes); `next/image`; CDN; AVIF; new templates;
FREE/PRO gating semantics; shimmer visuals beyond the timeout/retry state;
landing pages; OCR; subscriptions; security audit; any new dependency;
touching the VM/Caddy; an error-state Retry (hard errors keep today's
settle-then-fail-loudly-at-export behavior).

## 3. Law compliance

- Brand law untouched: watermark slot/font unchanged (`GraphicCanvas.tsx:19-23,135-144`).
- Geometry/config untouched: zero diff to `lib/graphics/aesthetics.ts` and all
  per-skin tests. If a graphics test fails, your change is wrong — do not
  "fix" expected geometry values.
- `export.ts` untouched: `EXPORT_SUPERSEDED` guard (`:10,29-31,65`), 15 s art
  wait (`:7,48`), `decode()` (`:58-64`), double `toPng` (`:74-76`) preserved.
- Download contract untouched: previews keep `disabled={artLoading}` +
  `onLoadingChange`; `DownloadPngButton` superseded-silent behavior preserved.
- Skeleton/Retry UI must NEVER be inside the `stageRef` subtree (export would
  capture it) and Retry must never be inside the aria-hidden overlay
  (`GraphicLoadingOverlay.tsx:14`) — place it as a sibling after the overlay.
- Security headers + CSP in `next.config.ts` byte-identical (block at `:20-35`).
- No `loading="lazy"` anywhere. No new CSS files unless strictly needed.

## 4. File plan

Commit 1 (B1): `next.config.ts` — append AFTER the `/:path*` entry:

```ts
{
  source: "/templates/:path*",
  headers: [
    { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" },
  ],
},
```

No `immutable` (unhashed filenames). New `tests/graphics-cache-headers.test.ts`.

Commit 2 (B2): `components/graphics/GraphicCanvas.tsx` ONLY (+ tests):

- `decoding="async"` on the art img (~`:118`); keep the `no-img-element` disable.
- `const PREVIEW_LOAD_TIMEOUT_MS = 20_000;` An effect arms the timer while
  `loading` for the current `imageSrc`; firing marks THAT src timed-out — it
  MUST NOT call `settle()`, so `loading` stays true and Download stays
  disabled via the existing contract. Cleanup on settle, src change, retry,
  unmount. Key the timed-out state by src so a stale timeout can never flash
  Retry for a different skin.
- Retry pill rendered after `<GraphicLoadingOverlay />` (~`:147`): visible
  text "Still loading…" + a "Retry" button, absolutely positioned over the
  poster (zIndex above the skeleton's 2, `pointerEvents: "auto"`),
  keyboard-focusable. Retry: clear timed-out, bump a nonce, img
  `key = `${src}#${nonce}``, re-arm the timer. Repeated timeouts re-show
  Retry. The existing `sr-only` live region (`:149-151`) announces the
  timed-out state; keep exactly ONE status region mounted.
- Settled-set survival: module-level `SETTLED_SRCS = new Set<string>()`
  (precedent: `AestheticChips.tsx:16`); `useState` initialises from it;
  `settle()` adds to both. Error-settle semantics unchanged (`:131`).
  (This also covers `ShareStandingsPreview` — same canvas, intended.)
- `GraphicLoadingOverlay.tsx`, previews, `export.ts`,
  `DownloadPngButton.tsx`: NO changes.

Commit 3 (B3): `components/graphics/AestheticChips.tsx` ONLY (+ tests):

- `const HOVER_PREFETCH_DWELL_MS = 200;` plus a pending-timer ref.
  `onMouseEnter` schedules `prefetch(id)` after the dwell (clear any prior
  pending first); `onMouseLeave` cancels (add to BOTH locked `:74` and
  unlocked `:101` buttons); `onFocus` (`:102`) stays immediate and clears
  pending; click-select clears pending; unmount cleanup clears.
  `prefetchedSrcs.add()` stays inside `prefetch()` (fire time), never at
  schedule time, so a cancelled hover can be re-hovered and so the
  once-per-src dedupe is preserved. Locked-chip semantics unchanged
  (timing only).

## 5. Test plan

Follow the suite's established pattern (SSR `renderToStaticMarkup` + source
pins in `tests/graphics-loading.test.ts`; vitest env is node, no jsdom —
do NOT add dependencies).

- New `tests/graphics-cache-headers.test.ts`: import the config, call
  `headers()`, assert (i) the `/templates/:path*` entry exists AFTER the
  `/:path*` entry with exactly the one `Cache-Control` header/value above;
  (ii) the security entry deep-equals the current 5 headers verbatim
  (keys, values, order — CSP string exact).
- `tests/graphics-loading.test.ts` updates/additions:
  - SSR: art canvas still `aria-busy="true"` + skeleton rows; NO Retry in
    initial markup.
  - Source pins: `decoding="async"`; no `loading="lazy"`;
    `PREVIEW_LOAD_TIMEOUT_MS`; `clearTimeout` cleanup present; the timeout
    branch does not call `settle`; img key includes the retry nonce;
    module-level `SETTLED_SRCS` initialisation present; Retry markup sits
    after `scrimlypro.com` (outside the export stage).
  - Replace the prefetch pin (`:88-93`): dwell constant present;
    `onMouseEnter` schedules; `onMouseLeave` cancels; `onFocus` immediate;
    unmount cleanup clears the pending timer.
  - Keep existing pins green: `EXPORT_SUPERSEDED`, `naturalWidth`,
    `decode()`, `disabled={artLoading}` on all four previews, gradient
    no-skeleton cases, overlay-after-watermark ordering.
- No geometry test may change. No test may be deleted to make the suite pass;
  the B3 pin is rewritten because the behavior intentionally changed.

## 6. Green gates

All must pass before requesting review:

- Start gate (pre-change, untouched base):
  `npx vitest run tests/graphics-loading.test.ts tests/graphics-art-assets.test.ts`
- Per commit: `npm run typecheck && npm run lint &&
  npx vitest run tests/graphics-cache-headers.test.ts tests/graphics-loading.test.ts`
- Before PR-ready: `npx vitest run tests/graphics-*.test.ts` (shell-expanded)
  and full `npm test`; `npm run build` succeeds.
- Scope proof: `git diff --name-only origin/main...HEAD` shows ONLY
  `next.config.ts`, `components/graphics/GraphicCanvas.tsx`,
  `components/graphics/AestheticChips.tsx`,
  `tests/graphics-cache-headers.test.ts`, `tests/graphics-loading.test.ts`.
  STOP if `aesthetics.ts`, `export.ts`, any preview, or any geometry test appears.
- After Commit 1: `next start` locally and paste
  `curl -sI http://127.0.0.1:<port>/templates/pmpl-light/overall.webp` output
  in the PR description — it must show the new `Cache-Control` AND all 5
  security headers. Local evidence only; make NO production or performance claims.

## 7. Independent review subagent BEFORE each commit

After a phase's tests pass and BEFORE committing it, spawn a fresh `general`
subagent with the uncommitted diff (`git diff HEAD`) and the checklist below.
It must return PASS or findings. Fix P0/P1 findings, re-run the gates,
re-review if the fix is substantive, and only then commit.

Checklist:

- [ ] Security headers/CSP byte-identical; templates entry after `/:path*`,
      `Cache-Control` only; no `immutable`.
- [ ] Timeout never settles; `loading` stays true; Download-disabled contract
      preserved; timer cleaned up on settle/src-change/unmount/retry; a
      stale-src timeout cannot flash Retry for a different skin.
- [ ] Retry re-keys the img, resets the timer, works repeatedly; Retry UI is
      outside `stageRef` AND outside the aria-hidden overlay;
      keyboard-focusable; exactly one live-region announcement.
- [ ] `decoding="async"` present; no `loading="lazy"` added anywhere.
- [ ] Module-level `SETTLED_SRCS` cannot leak across SSR renders (event
      handlers/ref callbacks do not run during SSR); growth bounded by the
      ~37 art srcs; error-settle behavior unchanged.
- [ ] Dwell: cancelled on mouseleave/unmount/click; focus immediate;
      prefetch marked only at fire time; locked/free chip semantics unchanged.
- [ ] Zero diff to `aesthetics.ts`, `export.ts`, previews,
      `DownloadPngButton`, `GraphicLoadingOverlay`, geometry tests.
- [ ] No invented performance numbers anywhere in code, comments, or PR text.
