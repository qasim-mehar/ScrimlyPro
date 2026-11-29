/**
 * OCR telemetry — PURE aggregation core (Phase D).
 *
 * The v1 log contract is FROZEN. These are the two lines, verbatim:
 *
 * {"v":1,"kind":"ocr_call","ts":"2026-11-29T10:00:00.000Z","model":"gemini-3.1-flash-lite","outcome":"ok|provider_error|parse_failed","retried":false,"latencyMs":15230,"tokensIn":8123,"tokensOut":1500,"orgId":"<uuid>","userId":"<uuid>","jobId":"<id>","queueWaitMs":45,"attempt":1}
 * {"v":1,"kind":"ocr_job","ts":"2026-11-29T10:00:05.000Z","outcome":"persisted|validation_failed|quota_discarded|error","retried":false,"squads":16,"orgId":"<uuid>","userId":"<uuid>","jobId":"<id>"}
 *
 * Privacy law: only the whitelisted fields below ever enter a parsed record.
 * Every other key — including any future PII-bearing field — is discarded at
 * parse time. No names, no image data, no prompt text, ever.
 *
 * This module has zero imports and zero I/O: string[] in, report object out.
 * scripts/ocr-report.mjs is the thin shell that supplies the lines.
 */

export const TELEMETRY_VERSION = 1;

/** Exact v1 field sets. Do not add fields without a contract version bump. */
export const OCR_CALL_FIELDS = [
  "v",
  "kind",
  "ts",
  "model",
  "outcome",
  "retried",
  "latencyMs",
  "tokensIn",
  "tokensOut",
  "orgId",
  "userId",
  "jobId",
  "queueWaitMs",
  "attempt",
] as const;

export const OCR_JOB_FIELDS = [
  "v",
  "kind",
  "ts",
  "outcome",
  "retried",
  "squads",
  "orgId",
  "userId",
  "jobId",
] as const;

export const OCR_CALL_OUTCOMES = ["ok", "provider_error", "parse_failed"] as const;
export const OCR_JOB_OUTCOMES = [
  "persisted",
  "validation_failed",
  "quota_discarded",
  "error",
] as const;

export type OcrCallOutcome = (typeof OCR_CALL_OUTCOMES)[number];
export type OcrJobOutcome = (typeof OCR_JOB_OUTCOMES)[number];

export interface OcrCallRecord {
  v: 1;
  kind: "ocr_call";
  ts: string | null;
  model: string | null;
  outcome: OcrCallOutcome | null;
  retried: boolean | null;
  latencyMs: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  orgId: string | null;
  userId: string | null;
  jobId: string | null;
  queueWaitMs: number | null;
  attempt: number | null;
}

export interface OcrJobRecord {
  v: 1;
  kind: "ocr_job";
  ts: string | null;
  outcome: OcrJobOutcome | null;
  retried: boolean | null;
  squads: number | null;
  orgId: string | null;
  userId: string | null;
  jobId: string | null;
}

export type TelemetryRecord = OcrCallRecord | OcrJobRecord;

/** Lines that are not contract records are skipped silently and counted. */
export interface ParsedLines {
  records: TelemetryRecord[];
  skipped: number;
}

export interface ModelReport {
  model: string;
  calls: number;
  ok: number;
  providerError: number;
  parseFailed: number;
  retryRatePct: number;
  tokensIn: number;
  tokensOut: number;
  avgTokensIn: number;
  avgTokensOut: number;
  latencyAvgMs: number | null;
  latencyP95Ms: number | null;
}

export interface OrgReport {
  orgId: string;
  scans: number;
  jobsFailed: number;
}

export interface TelemetryReport {
  window: {
    from: string | null;
    to: string | null;
    records: number;
    skipped: number;
    calls: number;
    jobs: number;
  };
  models: ModelReport[];
  orgs: OrgReport[];
  global: {
    validationFailedRatePct: number;
    validationFailed: number;
    jobsWithOutcome: number;
    quotaDiscarded: number;
    queueWaitAvgMs: number | null;
    queueWaitP95Ms: number | null;
  };
}

// ---------------------------------------------------------------------------
// Parser — whitelist pick, tolerant of missing/ill-typed fields.
// ---------------------------------------------------------------------------

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Counts/latencies are non-negative by contract; corrupt negatives drop to null. */
function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse raw text lines into contract records. Never spreads the source object:
 * only the frozen whitelist reaches the typed record, so PII is dropped here.
 */
export function parseTelemetryLines(lines: readonly string[]): ParsedLines {
  const records: TelemetryRecord[] = [];
  let skipped = 0;

  for (const line of lines) {
    // Blank separators (including a file's trailing newline) are not lines.
    if (line.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (!isObject(raw) || raw.v !== TELEMETRY_VERSION) {
      skipped += 1;
      continue;
    }

    if (raw.kind === "ocr_call") {
      records.push({
        v: 1,
        kind: "ocr_call",
        ts: text(raw.ts),
        model: text(raw.model),
        outcome: oneOf(raw.outcome, OCR_CALL_OUTCOMES),
        retried: flag(raw.retried),
        latencyMs: number(raw.latencyMs),
        tokensIn: number(raw.tokensIn),
        tokensOut: number(raw.tokensOut),
        orgId: text(raw.orgId),
        userId: text(raw.userId),
        jobId: text(raw.jobId),
        queueWaitMs: number(raw.queueWaitMs),
        attempt: number(raw.attempt),
      });
      continue;
    }

    if (raw.kind === "ocr_job") {
      records.push({
        v: 1,
        kind: "ocr_job",
        ts: text(raw.ts),
        outcome: oneOf(raw.outcome, OCR_JOB_OUTCOMES),
        retried: flag(raw.retried),
        squads: number(raw.squads),
        orgId: text(raw.orgId),
        userId: text(raw.userId),
        jobId: text(raw.jobId),
      });
      continue;
    }

    skipped += 1;
  }

  return { records, skipped };
}

/**
 * p95 definition: linear interpolation (numpy's default). Sort ascending,
 * rank = (n - 1) * 0.95 (zero-based), then
 * value = sorted[floor(rank)] + (sorted[ceil(rank)] - sorted[floor(rank)]) * (rank - floor(rank)).
 * n = 0 → null; n = 1 → that single value. No nearest-rank rounding.
 */
export function percentile(values: readonly number[], quantile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (sorted.length - 1) * quantile;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const fraction = rank - lower;
  return sorted[lower] + (sorted[upper] - sorted[lower]) * fraction;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value: number, digits = 1): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function roundedPercentile(values: readonly number[], quantile: number): number | null {
  const value = percentile(values, quantile);
  return value === null ? null : round(value);
}

const UNKNOWN = "(unknown)";

/** Aggregate parsed records into the D2/D3 report shape. Pure. */
export function aggregateTelemetry(records: readonly TelemetryRecord[]): TelemetryReport {
  type MutableModel = {
    calls: number;
    ok: number;
    providerError: number;
    parseFailed: number;
    retried: number;
    tokensIn: number;
    tokensOut: number;
    latency: number[];
  };
  type MutableOrg = { scans: number; jobsFailed: number };

  const models = new Map<string, MutableModel>();
  const orgs = new Map<string, MutableOrg>();
  const queueWaits: number[] = [];
  const timestamps: string[] = [];
  let calls = 0;
  let jobs = 0;
  let validationFailed = 0;
  let jobsWithOutcome = 0;
  let quotaDiscarded = 0;

  const modelFor = (key: string): MutableModel => {
    let bucket = models.get(key);
    if (!bucket) {
      bucket = {
        calls: 0,
        ok: 0,
        providerError: 0,
        parseFailed: 0,
        retried: 0,
        tokensIn: 0,
        tokensOut: 0,
        latency: [],
      };
      models.set(key, bucket);
    }
    return bucket;
  };
  const orgFor = (key: string): MutableOrg => {
    let bucket = orgs.get(key);
    if (!bucket) {
      bucket = { scans: 0, jobsFailed: 0 };
      orgs.set(key, bucket);
    }
    return bucket;
  };

  for (const record of records) {
    if (record.ts) timestamps.push(record.ts);

    if (record.kind === "ocr_call") {
      calls += 1;
      const bucket = modelFor(record.model ?? UNKNOWN);
      bucket.calls += 1;
      if (record.outcome === "ok") bucket.ok += 1;
      else if (record.outcome === "provider_error") bucket.providerError += 1;
      else if (record.outcome === "parse_failed") bucket.parseFailed += 1;
      if (record.retried === true) bucket.retried += 1;
      bucket.tokensIn += record.tokensIn ?? 0;
      bucket.tokensOut += record.tokensOut ?? 0;
      if (record.latencyMs !== null) bucket.latency.push(record.latencyMs);
      if (record.queueWaitMs !== null) queueWaits.push(record.queueWaitMs);
      continue;
    }

    jobs += 1;
    const org = orgFor(record.orgId ?? UNKNOWN);
    if (record.outcome === null) continue;
    jobsWithOutcome += 1;
    if (record.outcome === "persisted") org.scans += 1;
    else {
      org.jobsFailed += 1;
      if (record.outcome === "validation_failed") validationFailed += 1;
      if (record.outcome === "quota_discarded") quotaDiscarded += 1;
    }
  }

  const modelReports: ModelReport[] = [...models.entries()]
    .map(([model, bucket]) => ({
      model,
      calls: bucket.calls,
      ok: bucket.ok,
      providerError: bucket.providerError,
      parseFailed: bucket.parseFailed,
      retryRatePct: bucket.calls ? round((bucket.retried / bucket.calls) * 100) : 0,
      tokensIn: bucket.tokensIn,
      tokensOut: bucket.tokensOut,
      avgTokensIn: bucket.calls ? round(bucket.tokensIn / bucket.calls) : 0,
      avgTokensOut: bucket.calls ? round(bucket.tokensOut / bucket.calls) : 0,
      latencyAvgMs: bucket.latency.length ? round(mean(bucket.latency)) : null,
      latencyP95Ms: roundedPercentile(bucket.latency, 0.95),
    }))
    .sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model));

  const orgReports: OrgReport[] = [...orgs.entries()]
    .map(([orgId, bucket]) => ({ orgId, scans: bucket.scans, jobsFailed: bucket.jobsFailed }))
    .sort((a, b) => b.scans - a.scans || a.orgId.localeCompare(b.orgId));

  timestamps.sort();
  return {
    window: {
      from: timestamps.length ? timestamps[0] : null,
      to: timestamps.length ? timestamps[timestamps.length - 1] : null,
      records: records.length,
      skipped: 0, // filled by the shell; aggregation itself never skips
      calls,
      jobs,
    },
    models: modelReports,
    orgs: orgReports,
    global: {
      validationFailedRatePct: jobsWithOutcome
        ? round((validationFailed / jobsWithOutcome) * 100)
        : 0,
      validationFailed,
      jobsWithOutcome,
      quotaDiscarded,
      queueWaitAvgMs: queueWaits.length ? round(mean(queueWaits)) : null,
      queueWaitP95Ms: roundedPercentile(queueWaits, 0.95),
    },
  };
}

/** Convenience: parse + aggregate in one call (the shell still supplies lines). */
export function reportFromLines(lines: readonly string[]): TelemetryReport {
  const { records, skipped } = parseTelemetryLines(lines);
  const report = aggregateTelemetry(records);
  report.window.skipped = skipped;
  return report;
}

// ---------------------------------------------------------------------------
// Plain-text rendering — one screen, fixed alignment, no dependencies.
// ---------------------------------------------------------------------------

function fixed(value: string | number, width: number, align: "left" | "right" = "left"): string {
  const s = String(value);
  return align === "right" ? s.padStart(width) : s.padEnd(width);
}

function ms(value: number | null): string {
  return value === null ? "n/a" : `${value}ms`;
}

function pct(value: number): string {
  return `${value}%`;
}

/** Render a report as aligned plain text. Never emits NaN/undefined. */
export function formatReport(report: TelemetryReport, windowLabel = "custom"): string {
  const { window, global } = report;
  const lines: string[] = [];
  const span = window.from && window.to ? `${window.from} → ${window.to}` : "no records";
  lines.push(`OCR telemetry — window ${windowLabel} (${span})`);
  lines.push(
    `parsed ${window.records} line(s), skipped ${window.skipped}  |  calls ${window.calls}  jobs ${window.jobs}`,
  );
  lines.push("");

  const modelCols = [
    fixed("MODEL", 34),
    fixed("CALLS", 6, "right"),
    fixed("OK", 4, "right"),
    fixed("ERR", 4, "right"),
    fixed("PARSE", 6, "right"),
    fixed("RETRY", 7, "right"),
    fixed("TOK_IN", 9, "right"),
    fixed("TOK_OUT", 9, "right"),
    fixed("AVG_IN", 8, "right"),
    fixed("AVG_OUT", 8, "right"),
    fixed("LAT_AVG", 9, "right"),
    fixed("LAT_P95", 9, "right"),
  ].join("  ");
  lines.push(modelCols);
  if (report.models.length === 0) lines.push("(none)");
  for (const model of report.models) {
    lines.push(
      [
        fixed(model.model, 34),
        fixed(model.calls, 6, "right"),
        fixed(model.ok, 4, "right"),
        fixed(model.providerError, 4, "right"),
        fixed(model.parseFailed, 6, "right"),
        fixed(pct(model.retryRatePct), 7, "right"),
        fixed(model.tokensIn, 9, "right"),
        fixed(model.tokensOut, 9, "right"),
        fixed(model.avgTokensIn, 8, "right"),
        fixed(model.avgTokensOut, 8, "right"),
        fixed(ms(model.latencyAvgMs), 9, "right"),
        fixed(ms(model.latencyP95Ms), 9, "right"),
      ].join("  "),
    );
  }
  lines.push("");

  lines.push(`${fixed("ORG", 38)}  ${fixed("SCANS", 7, "right")}  ${fixed("FAILED", 7, "right")}`);
  if (report.orgs.length === 0) lines.push("(none)");
  for (const org of report.orgs) {
    lines.push(
      `${fixed(org.orgId, 38)}  ${fixed(org.scans, 7, "right")}  ${fixed(org.jobsFailed, 7, "right")}`,
    );
  }
  lines.push("");
  lines.push(
    `GLOBAL  validation_failed ${pct(global.validationFailedRatePct)} (${global.validationFailed}/${global.jobsWithOutcome})` +
      `  |  quota_discarded ${global.quotaDiscarded}` +
      `  |  queue_wait ${ms(global.queueWaitAvgMs)} avg / ${ms(global.queueWaitP95Ms)} p95`,
  );
  return lines.join("\n");
}
