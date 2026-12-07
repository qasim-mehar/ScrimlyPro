/**
 * Pure Gemini model-chain health helpers (deploy-time config check + OCR
 * provider-outage alert). Zero I/O, zero env reads: callers inject the raw
 * config strings / provider errors / telemetry totals, which keeps every
 * rule unit-testable without network, timers, or secrets.
 *
 * Severity law (the production lesson): a retired model (404) is a hard
 * failure — it will fail every OCR read until config is fixed. Transient
 * capacity trouble (429 / 5xx / network) is only ever a warning — Google
 * capacity spikes clear on their own and must never block a deploy.
 * Nothing here ever carries an API key or a raw provider message: results
 * name only the model, its status class, and the failure kind.
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.1-flash-lite";
export const DEFAULT_GEMINI_MODEL_FALLBACKS = "gemini-3.5-flash-lite";

export type ModelHealthKind =
  | "ok"
  | "not_found"
  | "rate_limited"
  | "server_error"
  | "network"
  | "unknown";

export type ModelHealthSeverity = "ok" | "warn" | "fail";

export interface ModelHealthResult {
  model: string;
  kind: ModelHealthKind;
  severity: ModelHealthSeverity;
  /** Provider HTTP status when one could be determined. */
  status?: number;
}

/**
 * Parse the configured model chain: primary first, then fallbacks.
 * Trims whitespace, drops empties, dedupes preserving order (primary
 * wins). An absent/blank primary falls back to the repo default model;
 * absent fallbacks (null/undefined) mean the repo default fallbacks,
 * while an explicit empty string means "no fallbacks". Pure.
 *
 * This is the SINGLE chain parser: lib/gemini/client.ts builds the
 * runtime chain with it and scripts/check-ocr-models.mjs validates with
 * it, so the checked chain can never diverge from the attempted chain.
 */
export function parseModelChain(
  primary?: string | null,
  fallbacks?: string | null,
): string[] {
  const head = primary?.trim() ? primary.trim() : DEFAULT_GEMINI_MODEL;
  const fallbackRaw =
    fallbacks === undefined || fallbacks === null
      ? DEFAULT_GEMINI_MODEL_FALLBACKS
      : fallbacks;
  const parts = fallbackRaw
    .split(",")
    .map((model) => model.trim())
    .filter((model) => model.length > 0);
  return [...new Set([head, ...parts])];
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

function kindForStatus(status: number): ModelHealthKind {
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "server_error";
  return "unknown";
}

/**
 * Classify a provider/metadata error into a health kind. A numeric SDK
 * status outranks status-like numbers in the message body (the same
 * precedence lib/gemini/client.ts uses). Message matching covers the
 * SDK's string-only errors. Only "not_found" ever means fail — every
 * other kind (including unknown/auth-looking errors) is a warning, so a
 * transient spike can never block a deploy.
 */
export function classifyModelCheckError(err: unknown): {
  kind: ModelHealthKind;
  status?: number;
} {
  const numeric = numericStatus(err);
  if (numeric !== undefined) {
    return { kind: kindForStatus(numeric), status: numeric };
  }
  const message = errorMessage(err);
  // Rate-limit markers outrank a bare "404" mention: provider messages
  // routinely carry incidental numbers ("429 quota exceeded for user
  // 404"), and a transient spike must never be misread as a retired
  // model — that false positive is the one deploy-blocking error this
  // check can make. A definitive NOT_FOUND phrase still fails below.
  if (/\b429\b|RESOURCE_EXHAUSTED|rate[-\s]?limit/i.test(message)) {
    return { kind: "rate_limited", status: 429 };
  }
  if (/\b404\b|NOT_FOUND|not\s+found/i.test(message)) {
    return { kind: "not_found", status: 404 };
  }
  if (/quota/i.test(message)) {
    return { kind: "rate_limited", status: 429 };
  }
  const serverMatch = message.match(/\b(5\d\d)\b/);
  if (serverMatch || /UNAVAILABLE|internal(?:\s+)?error|server\s+error/i.test(message)) {
    return {
      kind: "server_error",
      status: serverMatch ? Number(serverMatch[1]) : undefined,
    };
  }
  if (
    /fetch\s+failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|timed?\s*out|timeout/i.test(
      message,
    )
  ) {
    return { kind: "network" };
  }
  return { kind: "unknown" };
}

/**
 * Evaluate per-model checks (`error` absent = the metadata lookup
 * succeeded). Exit code is 1 ONLY when at least one model is not_found;
 * warnings never change it. Pure — the CLI supplies the SDK calls.
 */
export function evaluateModelHealth(
  checks: ReadonlyArray<{ model: string; error?: unknown }>,
): {
  results: ModelHealthResult[];
  exitCode: 0 | 1;
  failed: number;
  warned: number;
} {
  const results: ModelHealthResult[] = checks.map((check) => {
    if (check.error === undefined || check.error === null) {
      return { model: check.model, kind: "ok", severity: "ok" };
    }
    const { kind, status } = classifyModelCheckError(check.error);
    return {
      model: check.model,
      kind,
      severity: kind === "not_found" ? "fail" : "warn",
      ...(status !== undefined ? { status } : {}),
    };
  });
  const failed = results.filter((r) => r.severity === "fail").length;
  const warned = results.filter((r) => r.severity === "warn").length;
  return { results, exitCode: failed > 0 ? 1 : 0, failed, warned };
}

/**
 * One-line rendering: severity + model + status class/kind ONLY. Never
 * includes a provider message or any secret-shaped text.
 */
export function formatModelHealthResult(result: ModelHealthResult): string {
  if (result.severity === "ok") return `OK ${result.model}`;
  const label = result.status !== undefined ? `${result.status} ${result.kind}` : result.kind;
  return `${result.severity === "fail" ? "FAIL" : "WARN"} ${result.model} ${label}`;
}

/* ------------------------------------------------------------------ */
/* OCR provider-error alert (consumed by scripts/ocr-report.mjs)       */
/* ------------------------------------------------------------------ */

/** Alert when provider errors exceed this % of calls over the window… */
export const PROVIDER_ERROR_ALERT_THRESHOLD_PCT = 10;
/** …but only with at least this many calls (tiny samples always lie). */
export const PROVIDER_ERROR_ALERT_MIN_CALLS = 20;

export interface ProviderErrorAlert {
  alert: boolean;
  ratePct: number;
  thresholdPct: number;
  minCalls: number;
  calls: number;
  providerErrors: number;
}

/**
 * Decide the ALERT for a telemetry window from injected totals. Alert
 * requires BOTH a rate strictly above the threshold AND the minimum
 * call sample. Pure.
 */
export function providerErrorAlert(totals: {
  calls: number;
  providerErrors: number;
}): ProviderErrorAlert {
  const calls = Math.max(0, Math.floor(totals.calls));
  // Clamp to calls: inconsistent telemetry must not render >100%.
  const providerErrors = Math.min(
    calls,
    Math.max(0, Math.floor(totals.providerErrors)),
  );
  const rawRate = calls > 0 ? (providerErrors / calls) * 100 : 0;
  return {
    alert:
      calls >= PROVIDER_ERROR_ALERT_MIN_CALLS &&
      rawRate > PROVIDER_ERROR_ALERT_THRESHOLD_PCT,
    ratePct: Math.round(rawRate * 10) / 10,
    thresholdPct: PROVIDER_ERROR_ALERT_THRESHOLD_PCT,
    minCalls: PROVIDER_ERROR_ALERT_MIN_CALLS,
    calls,
    providerErrors,
  };
}

/** The ALERT line, or null when no alert fires. */
export function formatProviderErrorAlert(
  evaluation: ProviderErrorAlert,
): string | null {
  if (!evaluation.alert) return null;
  return `ALERT provider-error rate ${evaluation.ratePct}% (${evaluation.providerErrors}/${evaluation.calls} calls) exceeds ${evaluation.thresholdPct}% threshold`;
}
