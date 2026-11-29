/**
 * lib/gemini/queue.ts — Phase B's in-process OCR waiting room.
 *
 * SINGLE PROCESS ONLY. The job registry, RPM windows and daily odometers are
 * plain module memory: pm2 cluster mode or multiple Next replicas would fork
 * them into independent, unpaced pools (and a status GET could land on a
 * replica that never saw the job). The deployment stays ONE `next start`
 * process under systemd — see the runbook's "Phase B" note. A Postgres jobs
 * table + polling is the documented FUTURE option if we ever need replicas.
 *
 * Hand-rolled, zero dependencies (B1). The house pattern is
 * lib/auth/rate-limit.ts: an injectable clock (`now`) and injectable sleep,
 * so the load/storm suites run on a fake clock with NO wall-clock waits.
 *
 * What this module owns:
 *  - sliding 60s RPM windows, one per model (B2);
 *  - a per-model daily odometer keyed by an America/Los_Angeles calendar day
 *    via Intl.DateTimeFormat (DST-safe, no fixed offset) with near-cap
 *    preference and a hard stop at cap (B3);
 *  - FIFO with per-user round-robin fairness (B4);
 *  - Retry-After / full-jitter backoff before the next model attempt (B5);
 *  - a worker pool that paces EVERY provider call via the `callModel` seam
 *    handed to runSquadsExtraction (B6/B12);
 *  - the job registry + position/status API (B6/B7) with hard memory bounds
 *    and image-drop-on-settle;
 *  - the two journald log lines (B10), emitted with console.log.
 *
 * It deliberately does NOT own tx1/tx2 — those pinned literals live in
 * app/api/ocr/route.ts. The route registers its executor with
 * setOcrQueueExecutor(); this module calls it back with a paced `callModel`.
 */

export type CallModel = (
  model: string,
  parts: Array<Record<string, unknown>>,
) => Promise<string>;

export type ModelUsage = { tokensIn: number | null; tokensOut: number | null };
export type UsageSink = (usage: ModelUsage) => void;

/** The raw provider seam. `sink` is a per-call usage collector. */
export type Transport = (
  model: string,
  parts: Array<Record<string, unknown>>,
  sink: UsageSink,
) => Promise<string>;

export type JobLogOutcome =
  | "persisted"
  | "validation_failed"
  | "quota_discarded"
  | "error";

export type JobExecution = {
  state: "done" | "failed";
  /** Spread into the `done` status body, or carried under `error` on failure. */
  body: Record<string, unknown>;
  error?: unknown;
  logOutcome: JobLogOutcome;
  squads: number | null;
  retried: boolean;
};

export type ExecContext = {
  jobId: string;
  userId: string;
  orgId: string;
  payload: unknown;
  /** Paced, deadline-aware, logging transport wrapper. */
  callModel: CallModel;
  now: () => number;
  deadlineAt: number;
};

export type Executor = (ctx: ExecContext) => Promise<JobExecution>;

export type JobStatus =
  | { state: "queued"; position: number; ahead: number }
  | { state: "running" }
  | { state: "done"; [key: string]: unknown }
  | { state: "failed"; error: unknown }
  | { state: "lost" };

export class QueueBusyError extends Error {
  constructor() {
    super("OCR queue is busy — retry shortly.");
    this.name = "QueueBusyError";
  }
}

const WINDOW_MS = 60_000;
const DEFAULT_RPM = 12;
const DEFAULT_RPD = 500;
const DEFAULT_WORKERS = 6;
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_JOBS = 40;
const DEFAULT_MAX_BYTES = 400 * 1024 * 1024;
const TERMINAL_HISTORY = 500;
const NEAR_CAP_FRACTION = 0.95;

type QueueOptions = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  random: () => number;
  transport: Transport;
  execute: Executor;
  workers: number;
  rpm: number[];
  rpd: number[];
  timeoutMs: number;
  tz: string;
  models: string[];
  maxJobs: number;
  maxQueuedBytes: number;
};

type Job = {
  seq: number;
  jobId: string;
  userId: string;
  orgId: string;
  payload: unknown;
  imageBytes: number;
  enqueuedAt: number;
  deadlineAt: number;
  state: "queued" | "running" | "done" | "failed";
  attempts: number;
  /** Latency from enqueue to the FIRST dispatch, reused on every attempt. */
  firstDispatchWaitMs: number | null;
  deadlineHit: boolean;
  result: JobExecution | null;
};

/* ------------------------------------------------------------------ */
/* Pure helpers (exported for the clock / odometer suites)             */
/* ------------------------------------------------------------------ */

/** Google's quota day, Pacific time. Intl + IANA TZ ⇒ DST-safe. */
export function pacificDayKey(nowMs: number, tz = "America/Los_Angeles"): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(nowMs));
}

/** One number ⇒ applies to every model; a list maps positionally to models. */
export function parsePerModel(
  raw: string | undefined,
  fallback: number,
  models: string[],
): number[] {
  if (!raw) return models.map(() => fallback);
  const values = raw
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (values.length === 0) return models.map(() => fallback);
  if (values.length === 1) return models.map(() => values[0]!);
  return models.map((_, i) => values[i] ?? values[values.length - 1]!);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function numericStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const { status, code } = err as { status?: unknown; code?: unknown };
  for (const value of [status, code]) {
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return undefined;
}

function isDecline(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { __queueDecline?: boolean }).__queueDecline === true
  );
}

function isDeadline(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { __queueDeadline?: boolean }).__queueDeadline === true
  );
}

function declineError(): Error {
  // A retryable-looking error so generateSquads walks to the OTHER model.
  // Never reaches a provider (the wrapped callModel throws before dispatch).
  return Object.assign(
    new Error("429 RESOURCE_EXHAUSTED (queue capacity)"),
    { __queueDecline: true, status: 429 },
  );
}

function deadlineError(): Error {
  return Object.assign(new Error("job deadline exceeded"), {
    __queueDeadline: true,
    status: 503,
  });
}

function isNoKey(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "GEMINI_NO_KEY"
  );
}

function isProviderRateLimit(err: unknown): boolean {
  if (isDecline(err) || isDeadline(err)) return false;
  const status = numericStatus(err);
  if (status !== undefined) return status === 429 || status === 503;
  const message = errorMessage(err);
  return (
    /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(message) ||
    /\b503\b/.test(message)
  );
}

/** Retry-After seconds from the SDK message, else exponential full jitter. */
export function backoffMs(
  err: unknown,
  attempt: number,
  random: () => number = Math.random,
): number {
  const message = errorMessage(err);
  const match = message.match(/retry[-\s]?after[:=\s]*"?(\d+)/i);
  if (match) return Number(match[1]) * 1000;
  const cap = Math.min(30_000, 2_000 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * cap);
}

/* ------------------------------------------------------------------ */
/* The queue                                                           */
/* ------------------------------------------------------------------ */

export class OcrQueue {
  private jobs = new Map<string, Job>();
  private byUser = new Map<string, Job[]>();
  private userOrder: string[] = [];
  private windows = new Map<string, number[]>();
  private odometers = new Map<string, { day: string; count: number }>();
  private waiters: Array<() => void> = [];
  private settled = new Map<string, Array<() => void>>();
  private terminalOrder: string[] = [];
  private activeCount = 0;
  private queuedBytes = 0;
  private nextSeq = 0;
  private stopped = false;

  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly random: () => number;
  private readonly execute: Executor;
  private readonly transport: Transport;
  private readonly workers: number;
  private readonly rpm: number[];
  private readonly rpd: number[];
  private readonly timeoutMs: number;
  private readonly tz: string;
  private readonly models: string[];
  private readonly maxJobs: number;
  private readonly maxQueuedBytes: number;

  constructor(opts: QueueOptions) {
    this.now = opts.now;
    this.sleep = opts.sleep;
    this.log = opts.log;
    this.random = opts.random;
    this.execute = opts.execute;
    this.transport = opts.transport;
    this.workers = opts.workers;
    this.rpm = opts.rpm;
    this.rpd = opts.rpd;
    this.timeoutMs = opts.timeoutMs;
    this.tz = opts.tz;
    this.models = opts.models;
    this.maxJobs = opts.maxJobs;
    this.maxQueuedBytes = opts.maxQueuedBytes;

    for (let i = 0; i < this.workers; i++) void this.worker();
  }

  /** Stop worker loops (test teardown / hot reload). */
  dispose(): void {
    this.stopped = true;
    this.wake();
  }

  /** Enqueue one job. Rejects past the memory cap before holding images. */
  enqueue<T>(input: {
    userId: string;
    orgId: string;
    payload: T;
    imageBytes: number;
  }): { jobId: string; position: number } {
    if (
      this.activeCount >= this.maxJobs ||
      this.queuedBytes + input.imageBytes > this.maxQueuedBytes
    ) {
      throw new QueueBusyError();
    }
    const now = this.now();
    const job: Job = {
      seq: this.nextSeq++,
      jobId: crypto.randomUUID(),
      userId: input.userId,
      orgId: input.orgId,
      payload: input.payload,
      imageBytes: input.imageBytes,
      enqueuedAt: now,
      deadlineAt: now + this.timeoutMs,
      state: "queued",
      attempts: 0,
      firstDispatchWaitMs: null,
      deadlineHit: false,
      result: null,
    };
    this.jobs.set(job.jobId, job);
    let userQueue = this.byUser.get(job.userId);
    if (!userQueue) {
      userQueue = [];
      this.byUser.set(job.userId, userQueue);
    }
    userQueue.push(job);
    if (!this.userOrder.includes(job.userId)) this.userOrder.push(job.userId);
    this.activeCount += 1;
    this.queuedBytes += input.imageBytes;
    this.wake();
    return { jobId: job.jobId, position: this.positionOf(job) + 1 };
  }

  /** Owner-scoped status. Foreign/unknown ids are indistinguishable. */
  status(jobId: string, userId: string): JobStatus {
    const job = this.jobs.get(jobId);
    if (!job || job.userId !== userId) return { state: "lost" };
    if (job.state === "queued") {
      const ahead = this.positionOf(job);
      return { state: "queued", position: ahead + 1, ahead };
    }
    if (job.state === "running") return { state: "running" };
    if (job.state === "done") {
      return { state: "done", ...(job.result?.body ?? {}) };
    }
    return {
      state: "failed",
      error:
        job.result?.error ??
        job.result?.body?.error ??
        job.result?.body ?? { code: "UNKNOWN", message: "Unexpected OCR failure." },
    };
  }

  /** Resolves when a job reaches a terminal state (already terminal ⇒ now). */
  whenSettled(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.state === "done" || job.state === "failed") {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const list = this.settled.get(jobId) ?? [];
      list.push(resolve);
      this.settled.set(jobId, list);
    });
  }

  /** Test hooks: confirm image refs and bytes are released on settle. */
  get trackedBytes(): number {
    return this.queuedBytes;
  }
  get activeJobs(): number {
    return this.activeCount;
  }
  hasPayload(jobId: string): boolean {
    return this.jobs.get(jobId)?.payload != null;
  }

  /* ------------------------------ fairness ------------------------- */

  /**
   * Position counts EVERY job ahead of this one that has not settled yet —
   * including jobs already handed to a worker. Showing "#1" while six scans
   * are in flight would be a lie; the UI wants the real place in line.
   */
  private positionOf(job: Job): number {
    let ahead = 0;
    for (const other of this.jobs.values()) {
      if (
        other.seq < job.seq &&
        (other.state === "queued" || other.state === "running")
      ) {
        ahead += 1;
      }
    }
    return ahead;
  }

  private pick(): Job | null {
    for (let i = 0; i < this.userOrder.length; i++) {
      const userId = this.userOrder[i]!;
      const queue = this.byUser.get(userId);
      const job = queue?.shift();
      if (job) {
        // Round-robin: this user goes to the back of the line.
        this.userOrder.splice(i, 1);
        this.userOrder.push(userId);
        return job;
      }
      this.userOrder.splice(i, 1);
      this.byUser.delete(userId); // reclaim per-user bookkeeping (QA m7)
      i -= 1;
    }
    return null;
  }

  /* ------------------------------ pacing --------------------------- */

  private rpmFor(model: string): number {
    const index = this.models.indexOf(model);
    return this.rpm[index] ?? this.rpm[this.rpm.length - 1] ?? DEFAULT_RPM;
  }

  private odometerFor(model: string): { day: string; count: number } {
    const day = pacificDayKey(this.now(), this.tz);
    let meter = this.odometers.get(model);
    if (!meter || meter.day !== day) {
      meter = { day, count: 0 };
      this.odometers.set(model, meter);
    }
    return meter;
  }

  /** Dispatch count near/at cap ⇒ decline early (no provider call). */
  private modelGate(model: string): void {
    const meter = this.odometerFor(model);
    const cap = this.rpd[this.models.indexOf(model)] ?? DEFAULT_RPD;
    if (meter.count >= cap) throw declineError();
    const nearCap = meter.count >= Math.ceil(cap * NEAR_CAP_FRACTION);
    if (nearCap) {
      // Prefer any other model with real headroom. With a single model or
      // everyone near cap, keep going (otherwise the job could never answer).
      const better = this.models.some((other) => {
        if (other === model) return false;
        const otherMeter = this.odometerFor(other);
        const otherCap = this.rpd[this.models.indexOf(other)] ?? DEFAULT_RPD;
        return (
          otherMeter.count < otherCap &&
          otherMeter.count < Math.ceil(otherCap * NEAR_CAP_FRACTION)
        );
      });
      if (better) throw declineError();
    }
  }

  /** Sliding-window admission; atomic because check+record has no await. */
  private async acquireSlot(model: string): Promise<void> {
    for (;;) {
      const t = this.now();
      const alive = (this.windows.get(model) ?? []).filter(
        (ts) => ts > t - WINDOW_MS,
      );
      if (alive.length < this.rpmFor(model)) {
        alive.push(t);
        this.windows.set(model, alive);
        return;
      }
      await this.sleep(Math.max(1, alive[0]! + WINDOW_MS - t));
    }
  }

  private makeCallModel(job: Job): CallModel {
    return async (model, parts) => {
      if (this.now() >= job.deadlineAt) {
        job.deadlineHit = true;
        throw deadlineError();
      }
      this.modelGate(model); // may throw a synthetic decline
      await this.acquireSlot(model);
      // A paced wait can itself exhaust the budget or let OTHER workers fill
      // the daily odometer — re-check BOTH before dispatch (QA M1).
      if (this.now() >= job.deadlineAt) {
        job.deadlineHit = true;
        throw deadlineError();
      }
      this.modelGate(model); // re-check after the await — hard cap is atomic

      const attempt = ++job.attempts;
      // Latch once: later retries/chain fallbacks must not report backoff as
      // "queue wait" (Phase D's parser averages this field).
      if (job.firstDispatchWaitMs === null) {
        job.firstDispatchWaitMs = Math.max(0, this.now() - job.enqueuedAt);
      }
      const queueWaitMs = job.firstDispatchWaitMs;
      const started = this.now();
      this.odometerFor(model).count += 1; // count DISPATCHED calls (B3)

      let usage: ModelUsage = { tokensIn: null, tokensOut: null };
      let outcome: "ok" | "provider_error" | "parse_failed" = "ok";
      try {
        const text = await this.transport(model, parts, (u) => {
          usage = u;
        });
        try {
          if (!Array.isArray(JSON.parse(text))) outcome = "parse_failed";
        } catch {
          outcome = "parse_failed";
        }
        this.emitCall(job, model, outcome, attempt, started, queueWaitMs, usage);
        return text;
      } catch (err) {
        outcome = "provider_error";
        // No provider was contacted when the key is missing — the contract is
        // one line PER PROVIDER CALL, so don't fabricate one (QA m6).
        if (!isNoKey(err)) {
          this.emitCall(job, model, outcome, attempt, started, queueWaitMs, usage);
        }
        // Back off BEFORE the chain's next attempt; a backed-off slot sleeps,
        // it never busy-loops. Synthetic declines/deadlines are not provider
        // signals and must not add jitter. Clamp to the remaining job budget
        // so a long Retry-After cannot hold a worker past the deadline (m2).
        if (isProviderRateLimit(err)) {
          const remaining = Math.max(0, job.deadlineAt - this.now());
          await this.sleep(Math.min(backoffMs(err, attempt, this.random), remaining));
          if (this.now() >= job.deadlineAt) {
            job.deadlineHit = true;
            throw deadlineError();
          }
        }
        throw err;
      }
    };
  }

  /* ------------------------------ logging -------------------------- */

  private emit(line: Record<string, unknown>): void {
    this.log(JSON.stringify(line));
  }

  private emitCall(
    job: Job,
    model: string,
    outcome: "ok" | "provider_error" | "parse_failed",
    attempt: number,
    started: number,
    queueWaitMs: number,
    usage: ModelUsage,
  ): void {
    this.emit({
      v: 1,
      kind: "ocr_call",
      ts: new Date(this.now()).toISOString(),
      model,
      outcome,
      retried: attempt > 1,
      latencyMs: Math.max(0, this.now() - started),
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      orgId: job.orgId,
      userId: job.userId,
      jobId: job.jobId,
      queueWaitMs: Math.max(0, queueWaitMs),
      attempt,
    });
  }

  private emitJob(job: Job, result: JobExecution): void {
    const line: Record<string, unknown> = {
      v: 1,
      kind: "ocr_job",
      ts: new Date(this.now()).toISOString(),
      outcome: result.logOutcome,
      retried: result.retried,
      squads: result.squads,
      orgId: job.orgId,
      userId: job.userId,
      jobId: job.jobId,
    };
    // B12's explicit exception to B10's exact-field contract.
    if (job.deadlineHit) line.reason = "job_deadline";
    this.emit(line);
  }

  /* ------------------------------ workers -------------------------- */

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  private waitForWork(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private async worker(): Promise<void> {
    while (!this.stopped) {
      const job = this.pick();
      if (!job) {
        await this.waitForWork();
        continue;
      }
      await this.executeJob(job);
    }
  }

  private async executeJob(job: Job): Promise<void> {
    job.state = "running";
    let result: JobExecution;
    try {
      result = await this.execute({
        jobId: job.jobId,
        userId: job.userId,
        orgId: job.orgId,
        payload: job.payload,
        callModel: this.makeCallModel(job),
        now: this.now,
        deadlineAt: job.deadlineAt,
      });
    } catch {
      const error = { code: "UNKNOWN", message: "Unexpected OCR failure." };
      result = {
        state: "failed",
        body: { ok: false, error },
        error,
        logOutcome: "error",
        squads: null,
        retried: false,
      };
    }
    this.settle(job, result);
  }

  private settle(job: Job, result: JobExecution): void {
    job.state = result.state;
    job.result = result;
    this.emitJob(job, result);

    // Drop image references the instant the call finishes — no unbounded
    // retention of base64 payloads (PRD R6 / Phase B memory law).
    job.payload = null;
    this.activeCount -= 1;
    this.queuedBytes -= job.imageBytes;

    this.terminalOrder.push(job.jobId);
    while (this.terminalOrder.length > TERMINAL_HISTORY) {
      const old = this.terminalOrder.shift();
      if (old) this.jobs.delete(old);
    }
    const waiters = this.settled.get(job.jobId) ?? [];
    this.settled.delete(job.jobId);
    for (const resolve of waiters) resolve();
  }
}

/* ------------------------------------------------------------------ */
/* Runtime singleton + registration seams                              */
/* ------------------------------------------------------------------ */

const UNKNOWN_EXECUTION: JobExecution = {
  state: "failed",
  body: { ok: false, error: { code: "UNKNOWN", message: "Unexpected OCR failure." } },
  error: { code: "UNKNOWN", message: "Unexpected OCR failure." },
  logOutcome: "error",
  squads: null,
  retried: false,
};

let registeredExecutor: Executor = async () => UNKNOWN_EXECUTION;
let registeredTransport: Transport = async () => {
  throw new Error("GEMINI_NO_KEY");
};

/** app/api/ocr/route.ts registers the real tx1/tx2 executor here. */
export function setOcrQueueExecutor(fn: Executor): void {
  registeredExecutor = fn;
}

/** The real default transport is registered by the route (client.ts). */
export function setOcrQueueTransport(fn: Transport): void {
  registeredTransport = fn;
}

function envOptions(): Partial<QueueOptions> {
  const models = [
    process.env.GEMINI_MODEL ?? "gemini-3.1-flash-lite",
    ...(process.env.GEMINI_MODEL_FALLBACKS ?? "gemini-3.5-flash-lite")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean),
  ];
  const positiveInt = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    workers: positiveInt(process.env.OCR_QUEUE_WORKERS, DEFAULT_WORKERS),
    rpm: parsePerModel(process.env.OCR_MODEL_RPM, DEFAULT_RPM, models),
    rpd: parsePerModel(process.env.OCR_MODEL_RPD, DEFAULT_RPD, models),
    timeoutMs: positiveInt(process.env.OCR_JOB_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    models,
  };
}

let singleton: OcrQueue | null = null;

export function getOcrQueue(): OcrQueue {
  if (!singleton) {
    singleton = createOcrQueue({
      transport: (model, parts, sink) =>
        registeredTransport(model, parts, sink),
      execute: (ctx) => registeredExecutor(ctx),
      ...envOptions(),
    });
  }
  return singleton;
}

export function resetOcrQueueForTests(): void {
  singleton?.dispose();
  singleton = null;
}

/** Test factory — inject everything; nothing is wired into the app here. */
export function createOcrQueue(
  opts: Partial<QueueOptions> &
    Pick<QueueOptions, "transport" | "execute">,
): OcrQueue {
  const models = opts.models ?? ["model-a", "model-b"];
  const base: QueueOptions = {
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => console.log(line),
    random: Math.random,
    transport: opts.transport,
    execute: opts.execute,
    workers: opts.workers ?? DEFAULT_WORKERS,
    rpm: opts.rpm ?? models.map(() => DEFAULT_RPM),
    rpd: opts.rpd ?? models.map(() => DEFAULT_RPD),
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    tz: opts.tz ?? "America/Los_Angeles",
    models,
    maxJobs: opts.maxJobs ?? DEFAULT_MAX_JOBS,
    maxQueuedBytes: opts.maxQueuedBytes ?? DEFAULT_MAX_BYTES,
  };
  return new OcrQueue({ ...base, ...opts, models });
}
