/**
 * Pure OCR failure copy + in-flight job persistence helpers for UploadPanel.
 *
 * Failure-visibility law: no OCR failure may headline a raw error code, render
 * blank, or leave the user without a next step. `describeOcrFailure` maps
 * every known code — and any unknown one — to plain language; a server
 * message, when present, is preserved as the detail with its raw error-code
 * prefix and any bracketed provider segment (model name + status) stripped.
 * The storage
 * helpers let an in-flight scan resume polling after navigation/refresh
 * (sessionStorage is scoped per session+match and validated on read — a
 * stale, corrupt, or foreign stored job is ignored, never auto-resumed).
 */

export type OcrFailureCopy = {
  title: string;
  detail: string;
  nextStep: string;
};

const FAILURE_COPY: Record<
  string,
  { title: string; detail: string; nextStep: string }
> = {
  PREP_FAILED: {
    title: "We couldn't open one of those images",
    detail:
      "The browser couldn't read one of these screenshots as a JPEG or PNG. Nothing was uploaded yet.",
    nextStep:
      "Remove the unreadable screenshot and retry, or pick a fresh copy of the result screen — full screen, not cropped into the table.",
  },
  UPLOAD_FAILED: {
    title: "The upload didn't go through",
    detail: "Your screenshots are still in the queue below.",
    nextStep:
      "Check your connection, then retry with the same files. If it keeps failing, remove the largest screenshot and retry.",
  },
  STATUS_FAILED: {
    title: "We couldn't check on your scan",
    detail: "The scan may still be running on the server.",
    nextStep:
      "Retry — we'll check the same scan again. If this keeps happening, wait a moment and retry once more before re-uploading.",
  },
  JOB_LOST: {
    title: "This scan was lost",
    detail:
      "The server restarted before the scan finished, so its result is gone. No scan was completed for these screenshots.",
    nextStep:
      "Upload the screenshots again — you'll only be charged for the scan that completes.",
  },
  NETWORK: {
    title: "Connection problem",
    detail: "We lost contact with the server while reading your screenshots.",
    nextStep:
      "Check your connection, then retry with the same files. Your screenshots are still queued below.",
  },
  VALIDATION_FAILED: {
    title: "That read didn't pass our checks",
    detail:
      "The scan finished but the results didn't match what a real result screen looks like, so nothing was saved.",
    nextStep:
      "Retry with clear, full-screen screenshots of the whole result table. If it fails again, enter this match by hand.",
  },
  MODEL_FAILED: {
    title: "We couldn't read those screenshots",
    detail: "The reader failed before it could finish this match.",
    nextStep:
      "Retry — make sure each screenshot shows the full result table. If it keeps failing, enter this match by hand.",
  },
  PARSE_FAILED: {
    title: "We couldn't make sense of that read",
    detail: "The scan came back in a shape we can't use, so nothing was saved.",
    nextStep:
      "Retry with clear, full-screen screenshots. If it fails again, enter this match by hand.",
  },
  GEMINI_NO_KEY: {
    title: "AI reading is unavailable right now",
    detail: "This is on us — the reader isn't configured at the moment.",
    nextStep:
      "Try again in a little while, or enter this match by hand — your sessions and graphics still work.",
  },
  SUBSCRIPTION_REQUIRED: {
    title: "AI scanning needs a paid plan",
    detail: "Your current plan doesn't include AI screenshot reading.",
    nextStep:
      "Enter this match by hand for now, or upgrade if you'd like the AI to read the screenshots for you.",
  },
  QUOTA_EXCEEDED: {
    title: "You've used every AI scan in this period",
    detail: "The scans in your current plan period are used up.",
    nextStep:
      "Enter this match by hand, or renew/upgrade to keep scanning with AI.",
  },
  QUEUE_BUSY: {
    title: "The reader is busy right now",
    detail: "Too many scans are running at once — yours wasn't started.",
    nextStep: "Wait a moment, then retry with the same files.",
  },
  BAD_REQUEST: {
    title: "Those screenshots couldn't be sent",
    detail: "The upload itself was rejected before any reading started.",
    nextStep:
      "Check the files are JPEG or PNG result screenshots, then retry. If it keeps failing, remove the largest screenshot and retry.",
  },
  SESSION_NOT_FOUND: {
    title: "This session couldn't be found",
    detail: "The session this scan belongs to no longer exists or isn't yours.",
    nextStep:
      "Go back to your sessions list and open the scrim again, then upload there.",
  },
  SESSION_COMPLETED: {
    title: "This session is already completed",
    detail: "A completed session can't take new match scans.",
    nextStep:
      "Reopen the session first if you still need to add results, then upload again.",
  },
  MATCH_NO_INVALID: {
    title: "That match number isn't valid for this session",
    detail: "The scan was aimed at a match slot this session doesn't have.",
    nextStep:
      "Go back to the session and open the next match from there, then upload again.",
  },
  MATCH_CONFIRMED: {
    title: "This match is already confirmed",
    detail: "Its results are already in the standings, so a new scan would change nothing.",
    nextStep:
      "Go back to the session — if those results are wrong, unlock the match first, then scan again.",
  },
  SAMPLE_UNAVAILABLE: {
    title: "That read isn't available",
    detail: "The reader couldn't produce a result for this request.",
    nextStep:
      "Retry with the same files. If it keeps failing, enter this match by hand.",
  },
  UNKNOWN: {
    title: "Couldn't read these screenshots",
    detail: "Something went wrong while reading this match.",
    nextStep:
      "Retry with the same files — make sure each screenshot shows the full result table. If it keeps failing, enter this match by hand.",
  },
};

/**
 * Strip the machinery a server message can carry into user-visible copy:
 * GeminiError's message is `${code}: ${detail}` and its detail can end in a
 * bracketed provider segment (`[gemini-3.5-flash-lite status 429]`). The
 * specific human reason stays; the raw code and internal model names go.
 */
function sanitizeServerDetail(message: string): string {
  let detail = message.trim();
  for (const known of Object.keys(FAILURE_COPY)) {
    if (detail.startsWith(`${known}:`)) {
      detail = detail.slice(known.length + 1).trim();
      break;
    }
  }
  detail = detail.replace(/\s*\[[^\]]*status[^\]]*\]\s*$/i, "").trim();
  return detail;
}

/**
 * Plain-language copy for an OCR failure. Unknown codes (including empty or
 * undefined) get the honest fallback — never an empty or undefined result.
 * A non-empty server `message` is preserved as the detail (sanitized of its
 * raw code prefix / provider segment) so the specific reason the server
 * reported stays visible in plain language.
 */
export function describeOcrFailure(
  code: string | null | undefined,
  message?: string | null,
): OcrFailureCopy {
  const key = typeof code === "string" && code.trim().length > 0 ? code.trim() : "UNKNOWN";
  const base = FAILURE_COPY[key] ?? FAILURE_COPY["UNKNOWN"]!;
  const serverMessage =
    typeof message === "string" ? sanitizeServerDetail(message) : "";
  // GEMINI_NO_KEY's server message names internal configuration — never show
  // it verbatim; the curated copy above carries the honest user version.
  const preserveServerMessage = key !== "GEMINI_NO_KEY";
  return {
    title: base.title,
    detail:
      preserveServerMessage && serverMessage.length > 0
        ? serverMessage
        : base.detail,
    nextStep: base.nextStep,
  };
}

/** One in-flight job handle, scoped to exactly one session + match. */
export type StoredOcrJob = {
  sessionId: string;
  matchNo: number;
  jobId: string;
  savedAt: number;
};

/** sessionStorage key for a session+match scope. */
export function ocrJobStorageKey(sessionId: string, matchNo: number): string {
  return `scrimlypro:ocr-job:${sessionId}:${matchNo}`;
}

/** Serialize a job handle for sessionStorage. */
export function serializeOcrJob(job: StoredOcrJob): string {
  return JSON.stringify(job);
}

/** A stored ticket older than this is stale: the server's own wall-clock
 *  job budget (180s incl. queue wait) is long past, so resuming could only
 *  poll a dead job. Generous vs. that budget, strict vs. "forever". */
export const OCR_JOB_MAX_AGE_MS = 600_000;

/** Clock-skew allowance for a savedAt stamped slightly in the future. */
const OCR_JOB_FUTURE_SKEW_MS = 60_000;

const JOB_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isWellFormedJobId(value: unknown): value is string {
  return typeof value === "string" && JOB_ID_SHAPE.test(value);
}

/**
 * Parse and validate a stored job handle against the expected scope. Returns
 * null for anything corrupt, mismatched (different session or match), or
 * malformed — a stale or foreign job is ignored, never auto-resumed.
 */
export type PanelRetryMode = "resume" | "retry-files";

/**
 * What the failure panel's Retry button should do. After STATUS_FAILED /
 * NETWORK a stored 202 ticket means the scan may still be running: resume
 * polling THAT job (no second upload, no second charge). Every other failure
 * re-runs the normal retry-with-same-files path.
 */
export function panelRetryMode(
  errorCode: string | null | undefined,
  hasStoredJob: boolean,
): PanelRetryMode {
  return hasStoredJob &&
    (errorCode === "STATUS_FAILED" || errorCode === "NETWORK")
    ? "resume"
    : "retry-files";
}

/**
 * The main "Read screenshots" button's mirror of `panelRetryMode`: while a
 * stored 202 ticket is resumable (STATUS_FAILED / NETWORK with a live
 * ticket), starting a NEW upload would orphan the running scan and can
 * double-charge for one screenshot set — the panel's Retry (resume) is the
 * only sanctioned path. Every other state may start a fresh upload.
 */
export function canStartNewUpload(
  errorCode: string | null | undefined,
  hasStoredJob: boolean,
): boolean {
  return panelRetryMode(errorCode, hasStoredJob) !== "resume";
}

export type QueueFileStatus = "ready" | "unreadable" | "preparing";

/** Per-file queue label. A file is only "unreadable" when the browser
 *  actually failed to decode it (PREP_FAILED) and it has no prepared frame. */
export function queueFileStatus(
  prepared: boolean,
  errorCode?: string | null,
): QueueFileStatus {
  if (prepared) return "ready";
  return errorCode === "PREP_FAILED" ? "unreadable" : "preparing";
}

/** Honest queue note in the failure panel: never claim files are queued
 *  when the queue is empty (e.g. after a reload). */
export function panelQueueNote(queueLength: number): string {
  return queueLength > 0
    ? "Your files are still in the queue below."
    : "Your screenshots aren't in the queue anymore (the page was reloaded) — select them again below.";
}

/** Which recovery actions the failure panel may offer. Retry needs queued
 *  files; removing unreadable files needs at least one undecoded frame. */
export function panelActions(
  queueLength: number,
  hasUnreadable: boolean,
): { showRetry: boolean; showRemoveUnreadable: boolean } {
  return {
    showRetry: queueLength > 0,
    showRemoveUnreadable: hasUnreadable,
  };
}

export function parseOcrJob(
  raw: string | null,
  expected: { sessionId: string; matchNo: number },
): StoredOcrJob | null {
  if (raw === null || raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const job = parsed as Record<string, unknown>;
  if (job.sessionId !== expected.sessionId) return null;
  if (job.matchNo !== expected.matchNo) return null;
  if (!isWellFormedJobId(job.jobId)) return null;
  // savedAt must be a real, recent timestamp — a missing/invalid one is
  // corrupt (never laundered to "now"), a stale one is already finished
  // server-side, and a far-future one is tampered.
  if (typeof job.savedAt !== "number" || !Number.isFinite(job.savedAt)) {
    return null;
  }
  const now = Date.now();
  if (job.savedAt < now - OCR_JOB_MAX_AGE_MS) return null;
  if (job.savedAt > now + OCR_JOB_FUTURE_SKEW_MS) return null;
  const savedAt = job.savedAt;
  return {
    sessionId: expected.sessionId,
    matchNo: expected.matchNo,
    jobId: job.jobId,
    savedAt,
  };
}
