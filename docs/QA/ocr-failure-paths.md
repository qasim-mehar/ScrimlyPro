# OCR failure-path QA runbook

How to force every `UploadPanel` failure/waiting path in a real browser and
what the UI must show. Companion to `lib/ocr/upload-feedback.ts` (the copy
source — headings below are quoted from it) and `scripts/qa-fixtures.mjs`
(the fixture generator).

## Status of this document (truth law)

**No path below was executed in a browser during the nav-caveats campaign**
(no browser harness exists in this repo — `package.json` has no
Playwright/jsdom/testing-library). What automated coverage exists:

- `tests/ocr-upload-feedback.test.ts` — pure copy mapping for every code and
  the sessionStorage key/TTL parsing. This is the only failure-path logic
  with direct unit tests.
- `tests/free-tier-ux.test.ts` — renders only the `aiLocked` manual-entry
  state; **no test renders the failure panel**, the Ready/Unreadable file
  marking, or the panel Retry/resume decision (`handlePanelRetry`).
- `tests/qa-fixtures.test.ts` — the fixture generator only.

Browser-only behavior (image decode failures, focus landing, storage resume
across real navigation, DevTools forcing) is **human-required** and marked
as such per section. Do not mark a checkbox until you have actually run
that path and seen the expected panel. Fixtures can be generated now:

```bash
node scripts/qa-fixtures.mjs --out /tmp/opencode/qa-fixtures
```

## Prerequisites (all paths)

- [ ] A browser with DevTools open (Network tab visible where noted).
- [ ] A **paid-tier or admin test account**. A free account never reaches the
      dropzone — it sees the "AI scanning is a Pro feature" manual-entry
      state instead (`aiLocked`), which is correct behavior, not a failure.
- [ ] A session with an unconfirmed next match, opened at
      `/sessions/<id>/matches/<matchNo>` (the upload panel).
- [ ] Fixtures generated (above). `valid-match-1.jpg` / `valid-match-2.png`
      are decodable stand-ins — prep/sizing behavior is real, but the OCR
      content is not a real result screen, so a *successful* scan may still
      end in a server-side read failure. That is fine for paths 1–3 and 5.
- [ ] **Paths 4–6 need a slow job** (a real model call with the key set, or
      a queue position behind other scans). Under `SAMPLE_OCR=1` fixture
      mode the 202→done window is too small to restart a server, toggle
      offline, or navigate away inside.
- [ ] Your **own** dev server on a checked-free port if a step says
      "restart the server" — never restart a shared/production process.
      Kill only the process you started.

Two client-side gates are **not** failure panels (they render as amber
notices and never reach the reader — sanity-check them while you are here):

- `wrong-type.txt` → notice: *"…isn't a JPEG or PNG — pick screenshots only."*
  Note the file input carries `accept="image/jpeg,image/png"`, so the
  picker may filter it out entirely on some platforms — **drag-and-drop**
  is the reliable way to reach the type gate.
- `oversized.jpg` → notice: *"…(max 5MB each)."* (per-file cap is
  `MAX_IMAGE_BYTES` in `lib/ocr/form.ts`; total cap 20MB, max 14 images.)

---

## 1. Prep-fail — undecodable image

**Force (human-required):**
1. Add `valid-match-1.jpg` first and let it prep (marked Ready).
2. In a **separate** picker/drop action, add `corrupt.jpg`. (Batching
   matters: prep runs `Promise.all` over one add action and is
   all-or-nothing — corrupt and valid selected together lose *both*
   prepared frames and both read Unreadable. That batch behavior is itself
   worth observing once, then remove the corrupt file and add it alone.)

**Expected:**
- [ ] Failure panel appears **above** the queue; queue thumbnails stay
      visible, and the corrupt file is marked
      **"Unreadable — couldn't be read"** (the previously added file still
      reads "Ready").
- [ ] Heading (focused on appearance): **"We couldn't open one of those
      images"**. The detail line preserves the browser's decode message —
      currently **"Could not decode that image."** (the curated JPEG/PNG
      explanation is the fallback copy, *not* what shows when a message
      exists).
- [ ] Actions: **Retry with the same files** (primary — re-decodes only the
      not-yet-prepared frames, so it fails again while the corrupt file is
      present), **Remove unreadable screenshots**, **Back to the queue**.

**Must NOT happen:** blank panel; the whole queue disappearing; a raw error
code (`PREP_FAILED`) as the headline; any upload attempt (Network tab shows
no `POST /api/ocr`).

**Cleanup:** click *Remove unreadable screenshots* (the valid file stays
queued), or remove the file by hand. Nothing was uploaded, so there is
nothing server-side to clean.

**Automation:** browser decode is human-only. The copy mapping is
unit-covered; the Ready/Unreadable marking and the batch all-or-nothing
prep behavior have **no test** — this path is the only coverage.

**Executed:** ☐ not executed — human required.

---

## 2. HTTP-fail — the upload POST never lands

**Force (human-required, DevTools):**
1. Add `valid-match-1.jpg`; open DevTools → Network → right-click the
   request list → *Request blocking* → add `**/api/ocr` (or toggle Offline
   *before* clicking Read).
2. Click **Read … screenshots with AI**.
3. Remove the blocking rule / go back online, then click
   **Retry with the same files**.

**Expected:**
- [ ] Panel above the still-visible queue, heading **"Connection
      problem"** — a blocked/dead request *throws*, it does not produce a
      code-bearing response. (Stopping your dev server mid-POST lands here
      too, not on the next variant.)
- [ ] File still queued and marked Ready. On Retry (blocking removed) the
      file set POSTs normally and the button becomes
      `Scanning… position #N in queue`.

**Variant — "The upload didn't go through" (`UPLOAD_FAILED`):** this
heading fires only when the POST returns a non-ok JSON body with **no**
`error` field. The current `/api/ocr` route always sends `error.code`
(`BAD_REQUEST`, `QUOTA_EXCEEDED`, `SUBSCRIPTION_REQUIRED`, …), so this
variant is **not reachable against the real route** — forcing it needs a
response-override proxy/extension that rewrites the POST response to
`{"ok":false}`. Treat it as tooling-optional; the reachable real-route
variants show their own headings (e.g. **"You've used every AI scan in this
period"** for a 409 quota response).

**Must NOT happen:** panel replacing the queue; spinner forever; a second
set of files required (your selection must survive).

**Cleanup:** blocking removed above. If the retry completed into a draft
and this was only a test, discard it through the normal session flow. No
DB edits.

**Automation:** heading choice for thrown fetches is code-covered only by
inspection; the blocked-request browser behavior is human-only.

**Executed:** ☐ not executed — human required.

---

## 3. Server job-fail — the scan itself fails

**Force (human-required; pick one):**
- **Option A (preferred, own dev instance):** start your dev server with
  the key **explicitly emptied in the process environment** —
  `GEMINI_API_KEY= SAMPLE_OCR=0 npm run dev`. Merely unsetting them in your
  shell is not enough: Next.js repopulates both from `.env.local`, so the
  scan would succeed (fixture or model) instead of failing. With the
  explicit empty values the job settles `failed` with `GEMINI_NO_KEY`.
- **Option B (any instance):** a real scan the model cannot read settles
  `failed` with `MODEL_FAILED`/`PARSE_FAILED`/`VALIDATION_FAILED` depending
  on where it breaks. Non-deterministic — Option A is the repeatable one.

**Expected:**
- [ ] Panel above the queue. Option A heading: **"AI reading is unavailable
      right now"** with the curated detail (the server's internal
      "GEMINI_API_KEY is not set…" message must **not** be shown verbatim —
      that code's server message is deliberately not preserved). Option B
      headings: **"We couldn't read those screenshots"** /
      **"We couldn't make sense of that read"** /
      **"That read didn't pass our checks"** (these preserve the server
      message as the detail line).
- [ ] "Your files are still in the queue below." + Retry (primary) /
      Back to the queue. (Retry re-uploads — a *failed* job is terminal;
      only `STATUS_FAILED`/`NETWORK` retry resumes the same job, see §7.)

**Must NOT happen:** raw code as the headline; the queue cleared; a draft
match created; a usage charge (meter-on-success — failures are not metered).

**Cleanup:** restore the key env on your own instance (or just stop it).
No draft exists to discard. Remove the test files from the queue.

**Automation:** status-response → panel rendering is covered by code
inspection only; producing a real `failed` job needs a live server env —
human-only.

**Executed:** ☐ not executed — human required.

---

## 4. Job-lost — server restarts mid-scan

**Force (human-required, your own server instance only, slow job — see
Prerequisites):**
1. Start a scan and wait until the Network tab shows `POST /api/ocr` →
   **202** with a `jobId`, and the page shows
   `Scanning… position #N in queue` plus an **Elapsed** line.
2. **Stay on the page.** Restart **your** dev server (kill and relaunch the
   same port). Polls during downtime fail to connect — that is expected
   and is step 3.
3. Once the server is back, click **Retry with the same files** on the
   "Connection problem" panel (the ticket was kept, so Retry resumes
   polling the same job; the restarted server no longer knows it).

**Expected:**
- [ ] During downtime: **"Connection problem"** panel (see path 5) — *not*
      yet "lost". This ordering is timing-dependent; the 2s poll may also
      land after relaunch and go straight to step 4.
- [ ] After the Retry poll: heading **"This scan was lost"**; detail says
      the server restarted and no scan completed for these screenshots;
      next step says to upload again and that you are only charged for a
      scan that completes.
- [ ] Queue thumbnails still visible (files never left the browser);
      Retry now re-uploads as a fresh scan.

**Return-after-restart variant:** if instead you reload/navigate back
*after* the relaunch, resume polling hits the lost job with an **empty
queue**: expect the same "This scan was lost" heading, the line
**"Your screenshots aren't in the queue anymore (the page was reloaded) —
select them again below."**, and **no Retry button**. Both variants are
correct; don't fail the path for the variant you didn't take.

**Must NOT happen:** infinite "Scanning…" spinner; a duplicate draft;
silence (a panel must appear without manual reload in the stay-on-page
variant, after the Retry click).

**Cleanup:** relaunch finished — nothing server-side to undo (no draft, no
meter row). The storage key is cleared on lost; verify under DevTools →
Application if tidying up.

**Automation:** human-only (process restart timing is inherently manual,
and the first panel you see depends on where the 2s poll lands).

**Executed:** ☐ not executed — human required.

---

## 5. Network-drop — connection lost mid-scan, then recovered

**Force (human-required, DevTools, slow job):**
1. Start a scan; wait for the 202 + `Scanning… position #N in queue`.
2. DevTools → Network → **Offline**. Wait for the failure panel.
3. Go back **Online**, then click **Retry with the same files**.

**Expected:**
- [ ] While offline: panel heading **"Connection problem"**, queue still
      visible. (If the drop lands while no job exists yet — before the 202 —
      the heading is the same; the queue likewise survives.)
- [ ] On Retry after reconnecting: polling **resumes the same job**
      (`Resuming scan…`) — the Network tab must show **no second
      `POST /api/ocr`**, only `GET /api/ocr/status` polls, until the scan
      completes into the review form.
- [ ] Elapsed keeps counting from the original start across the drop.

**Must NOT happen:** Retry silently re-uploading (double charge risk);
buttons stuck disabled forever; the error vanishing with no action taken.

**Cleanup:** let the resumed scan finish into a draft and discard it via
the normal flow, or navigate away (see path 6 — the ticket is kept, so
returning resumes again; remove the storage key below to forget it).

**Automation:** human-only (DevTools offline toggle). The ticket-kept
retry decision (`handlePanelRetry`) and the in-page resume have **no
test** — only the pure parse helpers are unit-tested.

**Executed:** ☐ not executed — human required.

---

## 6. Resume after navigation / refresh — and tab-hide return

**Force (human-required, slow job):**
1. Start a scan; wait for the 202 + position/elapsed line.
2. Navigate to the session page (`/sessions/<id>`) — or just refresh the
   match page — then return to `/sessions/<id>/matches/<matchNo>`.
   Variant: instead of navigating, switch to another tab for ~10s and come
   back (same-mount resume).

**Expected:**
- [ ] On return the panel is immediately busy: **"Resuming scan…"** with
      Elapsed continuing (it is anchored to the stored start time, not
      restarted), and the Network tab shows only
      `GET /api/ocr/status?jobId=…` polls — **no second `POST /api/ocr`**.
- [ ] When the job settles `done`, the page moves to the review form on its
      own (draft now exists). If it instead settles failed/lost while you
      were away, the explained panel from paths 3/4 appears (with the honest
      "screenshots aren't in the queue anymore — select them again below"
      line when the queue is empty after a reload, and no dead Retry button).
- [ ] The stored handle lives at
      `sessionStorage["scrimlypro:ocr-job:<sessionId>:<matchNo>"]` and is
      cleared on done/failed/lost. A hand-corrupted value (DevTools →
      Application → Session Storage → edit to garbage, then reload) must be
      **ignored**: idle upload panel, no polling, no error.

**Must NOT happen:** a fresh upload forced on return; two scans running for
one click; a stale/forged stored job resumed; elapsed resetting to 0.

**Cleanup:** if you abandoned a resumed scan on purpose, delete the storage
key above (Application tab) or let it settle; tickets older than 10 minutes
are ignored on load regardless. Discard any resulting draft through the
normal session flow.

**Automation:** key build/parse/TTL/mismatch rejection are unit-tested
(`tests/ocr-upload-feedback.test.ts`); real navigation/refresh/tab-switch
behavior and the mount/resume wiring have **no test**.

**Executed:** ☐ not executed — human required.

---

## 7. Status-check failure — the scan exists, but polling breaks (`STATUS_FAILED`)

Added after review: this is a distinct reachable code with its own heading
and ticket-kept retry semantics, and DevTools Offline/blocking does **not**
produce it (those throw → `NETWORK`, path 5).

**Force (human-required, DevTools response override or a local proxy):**
- **Immediate variant:** override `GET /api/ocr/status?jobId=…` to return
  **403** (any non-429, non-5xx error status works) while a slow scan is
  queued/running.
- **Transient variant:** override it to **500** repeatedly. Polls back off
  (4s) with the busy label **"Still waiting… the reader is busy."** and
  elapsed ticking; after >10 consecutive failures the panel appears.
  Unknown-shape 200 bodies take the same bounded path.

**Expected:**
- [ ] Heading **"We couldn't check on your scan"**; detail says the scan may
      still be running server-side; next step says Retry re-checks the
      **same** scan.
- [ ] Queue visible (if you stayed on the page). Click **Retry with the same
      files** after removing the override: polling resumes the same job —
      Network tab shows **no second `POST /api/ocr`**.

**Must NOT happen:** silent infinite polling; the stored ticket destroyed
(removing the override and navigating away/back must still resume);
a duplicate upload on Retry.

**Cleanup:** remove the override/proxy rule. If you abandon the scan,
delete the storage key (path 6) — the server-side job times out on its own
(180s wall-clock budget) and is never metered unless it completes.

**Also reachable, no dedicated section:** direct POST guard rejections show
their own headings without a job ever existing — **"You've used every AI
scan in this period"** (`QUOTA_EXCEEDED`, 409), **"AI scanning needs a paid
plan"** (`SUBSCRIPTION_REQUIRED` — normally pre-empted by the `aiLocked`
state), **"The reader is busy right now"** (`QUEUE_BUSY`). Spot-check the
quota one if a test account can be exhausted safely; don't burn a real
account's allowance for it.

**Automation:** the >10 bound and label are code-inspection only; no test
drives `pollJob`. Response overriding is human/tooling-only.

**Executed:** ☐ not executed — human required.
