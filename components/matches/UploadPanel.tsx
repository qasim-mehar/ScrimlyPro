"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import clsx from "clsx";

import {
  ArrowDownIcon,
  ArrowUpIcon,
  ImageIcon,
  XIcon,
} from "@/components/app/icons";
import { buttonStyles, EmptyState, StatusChip } from "@/components/app/ui";
import { WhatsAppCta } from "@/components/app/WhatsAppCta";
import { CameraIcon } from "@/components/dashboard/icons";
import { startManualEntryAction } from "@/app/sessions/[id]/matches/[matchNo]/actions";
import { MAX_IMAGES, MAX_IMAGE_BYTES, TOTAL_PAYLOAD_BYTES } from "@/lib/ocr/form";
import {
  describeOcrFailure,
  ocrJobStorageKey,
  panelActions,
  panelQueueNote,
  panelRetryMode,
  parseOcrJob,
  queueFileStatus,
  serializeOcrJob,
  type StoredOcrJob,
} from "@/lib/ocr/upload-feedback";

import { rawIndexAt, selectFrames, type FrameSelection } from "./dedup";
import { prepareImageFile, type PreparedFrame } from "./resize-images";

type QueuedFile = {
  id: string;
  file: File;
  previewUrl: string;
  /** Set once the browser has decoded/resized the file and hashed its grid. */
  prepared: PreparedFrame | null;
};

type OcrError = { code: string; message: string };

/** Phase B: POST is a 202 ticket; the result arrives from /api/ocr/status. */
type OcrStatus =
  | { state: "queued"; position: number; ahead: number }
  | { state: "running" }
  | { state: "done"; ok: true; matchId: string }
  | { state: "failed"; error: OcrError }
  | { state: "lost" };

type EnqueueResult = { ok: true; jobId: string; position: number };
/** Phase C: a result-cache hit is a direct 200 with the ingest payload. */
type CacheHitResult = {
  ok: true;
  matchId: string;
  matchNo: number;
  status: "draft";
  model: "cache";
  retried: false;
  squads: unknown[];
  warnings: unknown[];
};
type OcrResponse =
  | EnqueueResult
  | CacheHitResult
  | { ok: false; error: OcrError };

const POLL_MS = 2000;

const ACCEPT = "image/jpeg,image/png";

function formatElapsed(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0
    ? `${minutes}:${String(seconds).padStart(2, "0")}`
    : `${seconds}s`;
}

function formatMB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function validateQueue(files: File[]): string | null {
  if (files.length < 1) return "Select at least 1 screenshot.";
  if (files.length > MAX_IMAGES) {
    return `Too many screenshots: ${files.length} (max ${MAX_IMAGES}). Remove some.`;
  }
  for (const file of files) {
    if (file.type !== "image/jpeg" && file.type !== "image/png") {
      return `"${file.name}" isn't a JPEG or PNG — pick screenshots only.`;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      return `"${file.name}" is ${formatMB(file.size)} (max ${formatMB(MAX_IMAGE_BYTES)} each).`;
    }
  }
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > TOTAL_PAYLOAD_BYTES) {
    return `Total upload ${formatMB(total)} exceeds ${formatMB(TOTAL_PAYLOAD_BYTES)} — remove some screenshots.`;
  }
  return null;
}

/**
 * Presentational failure panel (exported for SSR tests). All recovery
 * decisions come from the pure helpers in lib/ocr/upload-feedback.ts.
 */
export function OcrFailurePanel({
  error,
  queueLength,
  hasUnreadable,
  busy,
  busyLabel,
  preparing,
  headingRef,
  onRetry,
  onRemoveUnreadable,
  onBack,
}: {
  error: OcrError;
  queueLength: number;
  hasUnreadable: boolean;
  busy: boolean;
  busyLabel: string;
  preparing: boolean;
  headingRef?: { current: HTMLHeadingElement | null };
  onRetry: () => void;
  onRemoveUnreadable: () => void;
  onBack: () => void;
}) {
  const failureCopy = describeOcrFailure(error.code, error.message);
  const actions = panelActions(queueLength, hasUnreadable);
  return (
    <div
      role="alert"
      className="rounded-dash border border-dash-danger-bg bg-dash-surface p-5"
    >
      <StatusChip tone="danger">Read failed</StatusChip>
      <h2
        ref={headingRef}
        tabIndex={-1}
        className="mt-3 text-lg font-bold text-dash-ink outline-none"
      >
        {failureCopy.title}
      </h2>
      <p className="mt-1 text-sm leading-6 text-dash-ink2">
        {failureCopy.detail}
      </p>
      <p className="mt-2 text-[13px] leading-5 text-dash-ink3">
        <span className="font-semibold text-dash-ink2">What to do next: </span>
        {failureCopy.nextStep}
      </p>
      <p className="mt-2 text-[13px] leading-5 text-dash-ink3">
        {panelQueueNote(queueLength)}
      </p>
      <div className="mt-4 flex flex-col gap-2 sm:flex-row">
        {actions.showRetry ? (
          <button
            type="button"
            disabled={busy || preparing}
            onClick={onRetry}
            className={buttonStyles.primary}
          >
            {busy && busyLabel
              ? busyLabel
              : preparing
                ? "Reading screenshots…"
                : "Retry with the same files"}
          </button>
        ) : null}
        {actions.showRemoveUnreadable ? (
          <button
            type="button"
            disabled={busy || preparing}
            onClick={onRemoveUnreadable}
            className={buttonStyles.secondary}
          >
            Remove unreadable screenshots
          </button>
        ) : null}
        <button
          type="button"
          disabled={busy || preparing}
          onClick={onBack}
          className={buttonStyles.secondary}
        >
          Back to the queue
        </button>
      </div>
    </div>
  );
}

export function UploadPanel({
  sessionId,
  matchNo,
  aiLocked = false,
}: {
  sessionId: string;
  matchNo: number;
  /** S2/D8: server-computed — a free-tier (no active subscription) viewer's AI is
   *  off. Renders the locked EmptyState INSTEAD of the drop zone; no fetch is
   *  ever attempted (the server gate on /api/ocr stays the real boundary). */
  aiLocked?: boolean;
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [queue, setQueue] = useState<QueuedFile[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<OcrError | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState("");
  const [manualBusy, setManualBusy] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [preparing, setPreparing] = useState(false);
  /** Explicit "Include anyway" frame indices (upload-order indices). */
  const [overridden, setOverridden] = useState<ReadonlySet<number>>(new Set());
  const [queuePosition, setQueuePosition] = useState<number | null>(null);
  /**
   * Opt-in consensus double-read (default OFF): when on, the server reads
   * the screenshots twice and records whether the reads agreed. The first
   * read is still the draft either way — see lib/gemini/consensus.ts.
   */
  const [consensus, setConsensus] = useState(false);
  // Resume handle read once at mount (state initializer, not an effect):
  // a stored 202 ticket for this exact session+match means a scan may still
  // be running server-side. Corrupt/foreign values parse to null.
  const [resumedJob] = useState<StoredOcrJob | null>(() => {
    if (aiLocked || typeof window === "undefined") return null;
    try {
      return parseOcrJob(
        window.sessionStorage.getItem(ocrJobStorageKey(sessionId, matchNo)),
        { sessionId, matchNo },
      );
    } catch {
      return null;
    }
  });
  const [scanStartedAt, setScanStartedAt] = useState<number | null>(
    resumedJob?.savedAt ?? null,
  );
  const [nowMs, setNowMs] = useState(() =>
    resumedJob ? Date.now() : 0,
  );
  const failureHeadingRef = useRef<HTMLHeadingElement>(null);
  const resumedRef = useRef(false);
  const prepCount = useRef(0);
  const nextId = useRef(0); // monotonic: rapid drops can't collide on name+size
  const pollAbort = useRef<AbortController | null>(null);
  const activeJobId = useRef<string | null>(null);

  // Re-plan from the ALREADY-COMPUTED hashes. No decode/canvas work happens
  // on an override click — only the selection plan changes.
  const allPrepared = queue.length > 0 && queue.every((q) => q.prepared !== null);
  const selection = useMemo<FrameSelection>(() => {
    if (!allPrepared) {
      return { keptIndices: queue.map((_, i) => i), droppedIndices: [] };
    }
    return selectFrames(
      queue.map((q) => q.prepared!.hash),
      overridden,
    );
  }, [queue, allPrepared, overridden]);
  const activeFiles = selection.keptIndices
    .map((i) => queue[i])
    .filter((q): q is QueuedFile => q !== undefined);

  // Stop polling on unmount or when the tab is hidden — no background churn.
  // Coming back to a VISIBLE tab resumes the in-flight scan instead of
  // stranding the user into uploading (and being metered for) it twice.
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) {
        pollAbort.current?.abort();
      } else if (activeJobId.current && !pollAbort.current) {
        startPolling(activeJobId.current);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      pollAbort.current?.abort();
    };
    // startPolling is a component-local function with no changing captures
    // (refs + stable setState/router); mounting it once is intentional.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const storageKey = ocrJobStorageKey(sessionId, matchNo);

  function saveStoredJob(jobId: string): void {
    try {
      window.sessionStorage.setItem(
        storageKey,
        serializeOcrJob({
          sessionId,
          matchNo,
          jobId,
          savedAt: Date.now(),
        }),
      );
    } catch {
      // Storage unavailable (private mode/quota): polling still works in-tab.
    }
  }

  function clearStoredJob(): void {
    try {
      window.sessionStorage.removeItem(storageKey);
    } catch {
      // See saveStoredJob — resume is best-effort, never a hard dependency.
    }
  }

  // Resume an in-flight scan after navigation/refresh: the stored 202 ticket
  // resumes polling (no second upload, no second charge). Polling itself
  // sets busy state — this effect only kicks it off.
  useEffect(() => {
    if (!resumedJob || resumedRef.current) return;
    resumedRef.current = true;
    activeJobId.current = resumedJob.jobId;
    startPolling(resumedJob.jobId);
    // Mount-only by design (resumedRef guards StrictMode double-invoke).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Move focus to the failure heading when a failure appears (WCAG: the
  // panel must not rely on the user noticing a silent swap above the queue).
  useEffect(() => {
    if (error) failureHeadingRef.current?.focus();
  }, [error]);


  // 1s ticker so the waiting state can show elapsed time.
  useEffect(() => {
    if (!busy || scanStartedAt === null) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [busy, scanStartedAt]);

  const elapsedSeconds =
    scanStartedAt !== null && nowMs >= scanStartedAt
      ? Math.floor((nowMs - scanStartedAt) / 1000)
      : 0;

  async function handleManualEntry(): Promise<void> {
    setManualBusy(true);
    setManualError(null);
    try {
      const result = await startManualEntryAction(sessionId, matchNo);
      if (!result.ok) {
        setManualError(result.message);
        return;
      }
      // The server created/reopened the draft; the page now renders ReviewForm
      // with zero rows and its "Add squad row" control.
      router.refresh();
    } finally {
      setManualBusy(false);
    }
  }

  if (aiLocked) {
    return (
      <div className="flex flex-col gap-3">
        <EmptyState
          icon={<CameraIcon width="22" height="22" />}
          title="AI scanning is a Pro feature"
          description="Your plan doesn't include AI screenshot reading. Your sessions and graphics still work —"
          action={
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
              <button
                type="button"
                disabled={manualBusy}
                onClick={() => {
                  void handleManualEntry();
                }}
                className={`${buttonStyles.primary} w-full sm:w-auto`}
              >
                {manualBusy ? "Opening manual entry…" : "Enter results manually"}
              </button>
              <WhatsAppCta className="w-full sm:w-auto" />
            </div>
          }
        />
        {manualError ? (
          <p
            role="alert"
            className="rounded-[12px] border border-dash-danger-bg bg-dash-surface p-3 text-[13px] leading-5 font-medium text-dash-danger-ink"
          >
            {manualError}
          </p>
        ) : null}
      </div>
    );
  }

  /** Decode/resize/hash a set of frames; null means a prep failure was surfaced. */
  async function runPrep(
    entries: QueuedFile[],
  ): Promise<Map<string, PreparedFrame> | null> {
    if (entries.length === 0) return new Map();
    setPreparing(true);
    prepCount.current += 1;
    try {
      const prepared = await Promise.all(
        entries.map((q) => prepareImageFile(q.file)),
      );
      return new Map(entries.map((q, i) => [q.id, prepared[i]!]));
    } catch (err) {
      setError({
        code: "PREP_FAILED",
        message:
          err instanceof Error
            ? err.message
            : "Could not read that screenshot.",
      });
      return null;
    } finally {
      prepCount.current -= 1;
      if (prepCount.current === 0) setPreparing(false);
    }
  }

  function withPrepared(
    source: readonly QueuedFile[],
    byId: ReadonlyMap<string, PreparedFrame>,
  ): QueuedFile[] {
    return source.map((q) => {
      const next = byId.get(q.id);
      return next ? { ...q, prepared: next } : q;
    });
  }

  async function addFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    setError(null);
    const merged = [...queue.map((q) => q.file), ...files];
    const problem = validateQueue(merged);
    if (problem) {
      setNotice(problem);
      return;
    }
    setNotice(null);
    const added: QueuedFile[] = files.map((file) => ({
      id: `frame-${nextId.current++}`,
      file,
      previewUrl: URL.createObjectURL(file),
      prepared: null,
    }));
    // Any queue membership/order change resets explicit overrides: they are
    // indices into the current upload order, not identities of files.
    setOverridden(new Set());
    setQueue((prev) => [...prev, ...added]);
    const byId = await runPrep(added);
    if (!byId) return;
    setQueue((prev) => withPrepared(prev, byId));
  }

  /** Retry after a PREP_FAILED: re-decode ONLY the not-yet-prepared frames. */
  async function retryWithSameFiles(): Promise<void> {
    setError(null);
    const missing = queue.filter((q) => q.prepared === null);
    const byId = await runPrep(missing);
    if (!byId) return;
    const snapshot = withPrepared(queue, byId);
    setQueue(snapshot);
    await handleParse(snapshot);
  }

  /** Let the user escape a genuinely unreadable file after repeated prep fails. */
  function dropUnreadable(): void {
    setQueue((prev) => {
      for (const q of prev) {
        if (q.prepared === null) URL.revokeObjectURL(q.previewUrl);
      }
      return prev.filter((q) => q.prepared !== null);
    });
    setOverridden(new Set());
    setError(null);
  }

  function readStoredJob(): StoredOcrJob | null {
    try {
      return parseOcrJob(window.sessionStorage.getItem(storageKey), {
        sessionId,
        matchNo,
      });
    } catch {
      return null;
    }
  }

  /**
   * True while a valid 202 ticket sits in storage for this scope. The gate
   * keys on the TICKET, not on `error`: dismissing the failure panel
   * ("Back to the queue") or adding files clears `error` but must not
   * re-enable a fresh upload over a scan that may still be running — the
   * ticket is only cleared when the poll settles (done/failed/lost), and
   * panel Retry (or a reload, which auto-resumes) is the sanctioned path.
   * Derived during render; storage is written before any error can arise.
   */
  const hasLiveTicket = readStoredJob() !== null;

  /**
   * Panel Retry. After STATUS_FAILED/NETWORK the stored 202 ticket was kept
   * on purpose: resume polling THAT scan (no second upload, no second
   * charge) instead of re-POSTing. Every other failure re-runs the normal
   * retry-with-same-files path.
   */
  function handlePanelRetry(): void {
    const stored =
      error && panelRetryMode(error.code, true) === "resume"
        ? readStoredJob()
        : null;
    if (stored) {
      setError(null);
      activeJobId.current = stored.jobId;
      if (scanStartedAt === null) setScanStartedAt(stored.savedAt);
      startPolling(stored.jobId);
      return;
    }
    void retryWithSameFiles();
  }

  /** `index` is an ACTIVE-list position, not a raw upload-order index. */
  function removeAt(index: number): void {
    const rawIndex = rawIndexAt(selection, index);
    if (rawIndex === undefined) return;
    setQueue((prev) => {
      const next = [...prev];
      const [removed] = next.splice(rawIndex, 1);
      if (removed) URL.revokeObjectURL(removed.previewUrl);
      return next;
    });
    setOverridden(new Set());
    setNotice(null);
  }

  function move(index: number, delta: -1 | 1): void {
    const rawA = rawIndexAt(selection, index);
    const rawB = rawIndexAt(selection, index + delta);
    if (rawA === undefined || rawB === undefined) return;
    setQueue((prev) => {
      const next = [...prev];
      const a = next[rawA];
      const b = next[rawB];
      if (!a || !b) return prev;
      next[rawA] = b;
      next[rawB] = a;
      return next;
    });
    setOverridden(new Set());
  }

  /** One-click override: keep this frame and re-plan every later frame from it. */
  function includeAnyway(rawIndex: number): void {
    setOverridden((prev) => {
      const next = new Set(prev);
      next.add(rawIndex);
      return next;
    });
  }

  function onDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragging(false);
    if (busy || preparing) return;
    void addFiles(Array.from(event.dataTransfer.files));
  }

  /** Abortable gap — no timers left running after unmount/hide. */
  function pollGap(signal: AbortSignal, ms = POLL_MS): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  /** Poll every ~2s until the job settles. Aborts on unmount/tab-hidden. */
  async function pollJob(jobId: string, signal: AbortSignal): Promise<void> {
    let transient = 0;
    while (!signal.aborted && !document.hidden) {
      let body: OcrStatus | null = null;
      try {
        const res = await fetch(
          `/api/ocr/status?jobId=${encodeURIComponent(jobId)}`,
          { signal, cache: "no-store" },
        );
        if (res.status === 404) {
          clearStoredJob();
          setError({
            code: "JOB_LOST",
            message:
              "This scan was lost when the server restarted. Please upload the screenshots again.",
          });
          return;
        }
        if (!res.ok) {
          // 429 (shared api limiter) or 5xx is transient: back off (QA m4) —
          // but BOUNDED: a persistent 5xx/429 must surface like every other
          // failure, never spin silently forever with disabled buttons.
          if (res.status === 429 || res.status >= 500) {
            if (++transient > 10) {
              // Ticket kept: Retry resumes polling the same scan.
              setError({
                code: "STATUS_FAILED",
                message: "Status checks keep failing. Please retry — we'll check the same scan again.",
              });
              return;
            }
            setBusyLabel("Still waiting… the reader is busy.");
            await pollGap(signal, POLL_MS * 2);
            continue;
          }
          setError({
            code: "STATUS_FAILED",
            message: `Couldn't check the scan status (${res.status}). Please retry.`,
          });
          return;
        }
        body = (await res.json()) as OcrStatus;
      } catch (err) {
        if (signal.aborted || document.hidden) return;
        throw err;
      }

      if (body.state === "queued") {
        transient = 0;
        setQueuePosition(body.position);
        setBusyLabel(`Scanning… position #${body.position} in queue`);
      } else if (body.state === "running") {
        transient = 0;
        setQueuePosition(null);
        setBusyLabel("Reading screenshots…");
      } else if (body.state === "done") {
        clearStoredJob();
        // The draft row now exists — refresh renders the review form.
        // LOBBY_KILLS_HIGH re-derives from the squads, so it survives refresh.
        router.refresh();
        return;
      } else if (body.state === "failed") {
        clearStoredJob();
        setError(body.error ?? { code: "UNKNOWN", message: "Scan failed." });
        return;
      } else if (body.state === "lost") {
        clearStoredJob();
        setError({
          code: "JOB_LOST",
          message:
            "This scan was lost when the server restarted. Please upload the screenshots again.",
        });
        return;
      } else {
        // Unknown shape (proxy/provider error page): bounded, then surface it.
        if (++transient > 10) {
          setError({
            code: "STATUS_FAILED",
            message: "Status checks are failing. Please retry the scan.",
          });
          return;
        }
      }

      await pollGap(signal);
    }
  }

  /** Start (or resume after tab-hidden) a poll for a live job ticket. */
  function startPolling(jobId: string, position?: number): void {
    const controller = new AbortController();
    pollAbort.current = controller;
    setBusy(true);
    setBusyLabel(
      position === undefined
        ? "Resuming scan…"
        : `Scanning… position #${position} in queue`,
    );
    void (async () => {
      try {
        await pollJob(jobId, controller.signal);
      } catch (err) {
        if (!controller.signal.aborted) {
          // Ticket kept (when one was stored): Retry resumes polling the
          // same scan instead of paying for a second upload.
          setError({
            code: "NETWORK",
            message: err instanceof Error ? err.message : "Status check failed.",
          });
        }
      } finally {
        if (pollAbort.current === controller) pollAbort.current = null;
        // Aborted (tab hidden/unmount): KEEP activeJobId so returning to the
        // tab resumes this same scan instead of stranding the user into a
        // duplicate upload. Only a settled poll (done/failed/lost/error,
        // signal not aborted) clears it.
        if (!controller.signal.aborted && activeJobId.current === jobId) {
          activeJobId.current = null;
        }
        setBusy(false);
        setBusyLabel("");
      }
    })();
  }

  async function handleParse(frames?: readonly QueuedFile[]): Promise<void> {
    // The normal button relies on committed state; a PREP_FAILED retry passes
    // the freshly-prepared snapshot so it does not hit a stale `allPrepared`.
    if (frames === undefined && (preparing || !allPrepared)) return;
    // A live 202 ticket owns this screenshot set: NEVER POST a second job
    // over it — on ANY path, including retryWithSameFiles' snapshot call
    // (a PREP_FAILED panel Retry over a live ticket must resume polling,
    // not re-upload). Legit retry-files paths have no live ticket: it is
    // cleared on settle and never existed before the first POST.
    if (hasLiveTicket) return;
    const source = frames ?? queue;
    if (source.length === 0 || source.some((q) => q.prepared === null)) return;
    const plan = selectFrames(
      source.map((q) => q.prepared!.hash),
      overridden,
    );
    const uploadFiles = plan.keptIndices
      .map((i) => source[i])
      .filter((q): q is QueuedFile => q !== undefined);
    const problem = validateQueue(uploadFiles.map((q) => q.file));
    if (problem) {
      setNotice(problem);
      return;
    }
    setBusy(true);
    setError(null);
    setQueuePosition(null);
    setScanStartedAt(Date.now());
    setNowMs(Date.now());
    let deferred = false; // 202 hands the busy state to startPolling()
    try {
      const form = new FormData();
      form.set("sessionId", sessionId);
      form.set("matchNo", String(matchNo));
      if (consensus) form.set("consensus", "1");
      for (let j = 0; j < uploadFiles.length; j++) {
        const queued = uploadFiles[j]!;
        const prepared = queued.prepared;
        if (!prepared) throw new Error("Still preparing screenshots — try again.");
        setBusyLabel(`Reading screenshots… ${j + 1}/${uploadFiles.length}`);
        // Client downscale (R10) was already done when the file was added;
        // the cached data URL is the exact frame whose hash we planned from.
        const blob = await (await fetch(prepared.dataUrl)).blob();
        const name =
          queued.file.name.replace(/\.[^.]*$/, "") +
          (prepared.mimeType === "image/png" ? ".png" : ".jpg");
        form.append("images", new File([blob], name, { type: prepared.mimeType }));
      }
      setBusyLabel(`Reading ${uploadFiles.length} screenshots…`);
      const res = await fetch("/api/ocr", { method: "POST", body: form });
      const json = (await res.json()) as OcrResponse;
      if (!res.ok || json.ok !== true) {
        const failure = json as { ok: false; error: OcrError };
        setError(
          failure.error ?? {
            code: "UPLOAD_FAILED",
            message: `Upload failed (${res.status}). Please retry.`,
          },
        );
        return;
      }
      if ("jobId" in json && typeof json.jobId === "string") {
        // 202: the ticket is in the waiting room. Watch its position tick down.
        deferred = true;
        activeJobId.current = json.jobId;
        saveStoredJob(json.jobId);
        startPolling(json.jobId, json.position);
        return;
      }
      // 200: synchronous success — Phase C's result-cache hit (model:"cache")
      // arrives here with the ingest payload directly. There is NO job to
      // poll, so go straight to the refreshed draft review form.
      router.refresh();
      return;
    } catch (err) {
      setError({
        code: "NETWORK",
        message:
          err instanceof Error
            ? err.message
            : "Upload failed. Check your connection and retry.",
      });
    } finally {
      if (!deferred) {
        setBusy(false);
        setBusyLabel("");
      }
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {error ? (
        <OcrFailurePanel
          error={error}
          queueLength={queue.length}
          hasUnreadable={queue.some((q) => q.prepared === null)}
          busy={busy}
          busyLabel={busyLabel}
          preparing={preparing}
          headingRef={failureHeadingRef}
          onRetry={handlePanelRetry}
          onRemoveUnreadable={dropUnreadable}
          onBack={() => setError(null)}
        />
      ) : null}
      <div
        onDragOver={(event) => {
          event.preventDefault();
          if (!busy) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={clsx(
          "rounded-dash border-2 border-dashed p-1.5 transition-colors",
          dragging
            ? "border-dash-ink bg-dash-lime/25"
            : "border-dash-line bg-dash-surface",
        )}
      >
        <button
          type="button"
          disabled={busy || preparing}
          onClick={() => inputRef.current?.click()}
          className="flex w-full flex-col items-center gap-2 rounded-[16px] px-4 py-8 text-center transition-colors hover:bg-dash-bg/70 disabled:opacity-50"
        >
          <span className="flex size-12 items-center justify-center rounded-full bg-dash-lime text-dash-ink">
            <CameraIcon width="22" height="22" />
          </span>
          <span className="text-base font-bold text-dash-ink">
            {queue.length === 0
              ? "Select result screenshots"
              : `Add more screenshots (${queue.length}/${MAX_IMAGES})`}
          </span>
          <span className="max-w-[42ch] text-[13px] leading-5 text-dash-ink3">
            JPEG or PNG · up to {MAX_IMAGES} shots ·{" "}
            {formatMB(MAX_IMAGE_BYTES)} each. Drag and drop works too.
          </span>
        </button>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        multiple
        className="hidden"
        onChange={(e) => {
          void addFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />

      {notice ? (
        <p
          role="alert"
          className="rounded-[12px] border border-dash-amber-bg bg-dash-amber-bg/40 p-3 text-[13px] leading-5 font-medium text-dash-amber-ink"
        >
          {notice}
        </p>
      ) : null}

      {queue.length > 0 ? (
        <>
        <section aria-labelledby="upload-queue-heading">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2
              id="upload-queue-heading"
              className="text-sm font-bold text-dash-ink"
            >
              Upload queue
            </h2>
            <p className="text-[12px] text-dash-ink3">
              Only these will be read. Reorder with the arrows.
            </p>
          </div>
          <ul className="mt-2 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            {activeFiles.map((queued, index) => {
              // Label BOTH lists by original upload position so a skipped
              // "Original #2" never collides with an active "2".
              const raw = rawIndexAt(selection, index) ?? index;
              return (
                <li
                  key={queued.id}
                  className="overflow-hidden rounded-dash border border-dash-line bg-dash-surface"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={queued.previewUrl}
                    alt={`Original screenshot ${raw + 1}`}
                    className="aspect-[4/3] w-full bg-dash-bg object-cover"
                  />
                  <div className="p-2">
                    <div className="flex items-center gap-1.5">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-dash-ink text-[11px] font-bold tabular-nums text-white">
                        {raw + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-dash-ink2">
                        {queued.file.name}
                      </span>
                    </div>
                    <p className="mt-0.5 pl-7 text-[11px] text-dash-ink3">
                      {formatMB(queued.file.size)}
                    </p>
                    {(() => {
                      const status = queueFileStatus(
                        queued.prepared !== null,
                        error?.code,
                      );
                      return (
                        <p
                          className={clsx(
                            "mt-0.5 pl-7 text-[11px] font-medium",
                            status === "unreadable"
                              ? "text-dash-amber-ink"
                              : "text-dash-ink3",
                          )}
                        >
                          {status === "ready"
                            ? "Ready"
                            : status === "unreadable"
                              ? "Unreadable — couldn't be read"
                              : "Preparing…"}
                        </p>
                      );
                    })()}
                    <div className="mt-1.5 flex items-center justify-end gap-0.5">
                      <button
                        type="button"
                        aria-label={`Move original screenshot ${raw + 1} up`}
                        disabled={busy || index === 0}
                        onClick={() => move(index, -1)}
                        className="flex size-11 items-center justify-center rounded-full text-dash-ink2 transition-colors hover:bg-dash-bg hover:text-dash-ink disabled:opacity-25"
                      >
                        <ArrowUpIcon width="17" height="17" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Move original screenshot ${raw + 1} down`}
                        disabled={busy || index === activeFiles.length - 1}
                        onClick={() => move(index, 1)}
                        className="flex size-11 items-center justify-center rounded-full text-dash-ink2 transition-colors hover:bg-dash-bg hover:text-dash-ink disabled:opacity-25"
                      >
                        <ArrowDownIcon width="17" height="17" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Remove original screenshot ${raw + 1}`}
                        disabled={busy}
                        onClick={() => removeAt(index)}
                        className="flex size-11 items-center justify-center rounded-full text-dash-ink3 transition-colors hover:bg-dash-danger-bg hover:text-dash-danger-ink disabled:opacity-25"
                      >
                        <XIcon width="18" height="18" />
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
        {selection.droppedIndices.length > 0 ? (
          <section
            aria-labelledby="skipped-heading"
            className="rounded-dash border border-dash-amber-bg bg-dash-amber-bg/30 p-3"
          >
            <h2
              id="skipped-heading"
              className="text-sm font-bold text-dash-amber-ink"
            >
              We skipped {selection.droppedIndices.length} duplicate-looking
              screenshot(s)
            </h2>
            <p className="mt-1 text-[12px] leading-5 text-dash-ink2">
              These look almost identical to the shot before them. If one is
              actually different, include it below — we&apos;ll re-check the
              ones after it.
            </p>
            <ul className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-5">
              {selection.droppedIndices.map((rawIndex) => {
                const queued = queue[rawIndex];
                if (!queued) return null;
                return (
                  <li
                    key={queued.id}
                    className="overflow-hidden rounded-[10px] border border-dash-line bg-dash-surface"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={queued.previewUrl}
                      alt={`Skipped screenshot ${rawIndex + 1}`}
                      className="aspect-[4/3] w-full bg-dash-bg object-cover opacity-75"
                    />
                    <div className="p-1.5">
                      <p className="text-[11px] font-semibold text-dash-ink2">
                        Original #{rawIndex + 1}
                      </p>
                      <button
                        type="button"
                        disabled={busy || preparing}
                        onClick={() => includeAnyway(rawIndex)}
                        className="mt-1 w-full rounded-full bg-dash-ink px-2 py-1 text-[11px] font-semibold text-white transition-opacity hover:opacity-85 disabled:opacity-40"
                      >
                        Include anyway
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
        </>
      ) : (
        <div className="flex items-start gap-3 rounded-dash bg-dash-surface p-4 text-[13px] leading-5 text-dash-ink3">
          <ImageIcon
            width="18"
            height="18"
            className="mt-0.5 shrink-0 text-dash-ink4"
          />
          <p>
            One screenshot per squad results page works best. If the result
            scrolls, upload the whole set in order.
          </p>
        </div>
      )}

      <label className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-dash bg-dash-surface p-3.5 text-[13px] leading-5 text-dash-ink2">
        <input
          type="checkbox"
          checked={consensus}
          disabled={busy || preparing}
          onChange={(e) => setConsensus(e.target.checked)}
          className="mt-0.5 size-5 shrink-0 accent-dash-ink"
        />
        <span className="min-w-0">
          <span className="block font-semibold text-dash-ink">
            Double-check this read with AI
          </span>
          <span className="block text-dash-ink3">
            Reads the screenshots twice and warns you if the two reads
            disagree. Still one scan on your plan.
          </span>
        </span>
      </label>

      <button
        type="button"
        disabled={
          busy || preparing || !allPrepared || activeFiles.length === 0 || hasLiveTicket
        }
        onClick={() => {
          void handleParse();
        }}
        className={`${buttonStyles.primary} w-full`}
      >
        {busy && busyLabel
          ? busyLabel
          : preparing
            ? "Reading screenshots…"
            : `Read ${activeFiles.length || ""} screenshot${activeFiles.length === 1 ? "" : "s"} with AI`}
      </button>
      {hasLiveTicket && !error && !busy ? (
        <p role="status" className="text-[13px] leading-5 text-dash-ink2">
          A scan is still running for these screenshots. Reload the page to
          resume checking it — uploading again would charge you twice.
        </p>
      ) : null}
      {busy ? (
        <div
          role="status"
          aria-live="polite"
          className="rounded-[12px] bg-dash-lime/30 p-3"
        >
          <p className="text-[13px] font-semibold text-dash-lime-ink">
            {busyLabel || "Reading screenshots…"}
          </p>
          {scanStartedAt !== null ? (
            <p className="mt-0.5 text-[12px] font-medium text-dash-lime-ink/80">
              Elapsed {formatElapsed(elapsedSeconds)}
              {queuePosition !== null
                ? ` · Position #${queuePosition} in queue`
                : ""}
            </p>
          ) : null}
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/70">
            <div className="h-full w-1/3 animate-pulse rounded-full bg-dash-ink" />
          </div>
        </div>
      ) : null}
      <Link
        href={`/sessions/${sessionId}`}
        className="inline-flex min-h-11 items-center justify-center rounded-full px-4 text-sm font-semibold text-dash-ink3 transition-colors hover:bg-dash-surface hover:text-dash-ink"
      >
        Back to the session
      </Link>
    </div>
  );
}
