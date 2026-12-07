import { AsyncLocalStorage } from "node:async_hooks";

import { GoogleGenAI, type Part } from "@google/genai";

import type { RawSquad } from "@/lib/db/schema";
import { parseModelChain } from "@/lib/gemini/model-health";
import type { ValidationFailure } from "@/lib/gemini/validate";

export type ImageInput = {
  mimeType: "image/jpeg" | "image/png";
  dataBase64: string;
};

/**
 * Phase B (B10): per-call token usage side-channel. CallModel stays
 * `Promise<string>` (tests and lib/ocr/ingest.ts are unchanged) — the queue
 * installs a sink around each transport call and reads tokensIn/tokensOut from
 * it. AsyncLocalStorage keeps concurrent workers' sinks separate.
 */
export type ModelUsage = { tokensIn: number | null; tokensOut: number | null };
type UsageSink = (usage: ModelUsage) => void;
const usageSinks = new AsyncLocalStorage<UsageSink>();

export function runWithUsageSink<T>(sink: UsageSink, fn: () => Promise<T>): Promise<T> {
  return usageSinks.run(sink, fn);
}

/** Injectable transport — tests pass fakes; default uses @google/genai. */
export type CallModel = (
  model: string,
  parts: Array<Record<string, unknown>>,
) => Promise<string>; // resolves to the model's text output

export type GeminiErrorCode =
  | "GEMINI_NO_KEY"
  | "MODEL_FAILED"
  | "PARSE_FAILED"
  | "VALIDATION_FAILED";

export class GeminiError extends Error {
  code: GeminiErrorCode;
  detail?: string;
  failure?: ValidationFailure;

  constructor(code: GeminiErrorCode, detail?: string, failure?: ValidationFailure) {
    super(`${code}${detail ? ": " + detail : ""}`);
    this.name = "GeminiError";
    this.code = code;
    this.detail = detail;
    this.failure = failure;
  }
}

/**
 * OCR prompt version, mixed into the result-cache key (lib/ocr/cache.ts).
 * Bump whenever OCR_PROMPT_TEMPLATE changes so a stale cached read can never
 * be served under new wording. v2: the expected team count became a hint —
 * the reader reports exactly what is printed instead of being pressured to
 * hit the setup number (team-count mismatch campaign). v3: optional
 * per-screenshot attribution (`sourceScreenshots`) — a stale read without
 * attribution must never be served as a v3 read.
 */
export const OCR_PROMPT_VERSION = 3;

export const OCR_PROMPT_TEMPLATE = `You are parsing PUBG Mobile custom-room match results.
You will receive several sequential screenshots of ONE end-of-match results screen, captured by scrolling. Consecutive screenshots OVERLAP — the same squad may appear in multiple screenshots.

Extract every squad in the lobby:
- placement: the rank number PRINTED ON SCREEN (1 = the winner / Winner Winner Chicken Dinner squad), never the order rows appear in.
- players: every player in that squad with their exact in-game name and elimination count ("X eliminations").
- squadTag: shared prefix/tag across the squad's names, else "".
- sourceScreenshots: the 1-based numbers of the uploaded screenshots this squad appeared in (for example [2, 3] when it was visible in screenshots 2 and 3). The screenshots are numbered in the order they were sent, counting from 1.

Rules:
- Copy names CHARACTER-FOR-CHARACTER — symbols, ×, ·, |, _, emojis, stylized capitals. Never normalize, translate, or "fix" spelling.
- Kills = the number beside each name. Unreadable → 0 and confidence "low".
- Deduplicate squads/players appearing in multiple screenshots.
- Never invent a screenshot number: omit sourceScreenshots entirely when you are unsure which screenshots a squad appeared in — a missing attribution is always better than a guessed one.
- Order squads by placement ascending, 1..N, no gaps, no duplicates.
- The session was set up expecting {TEAM_COUNT} squads, but that count is only a hint: report exactly what is printed on screen even if you see more or fewer squads than expected. Never drop, merge, or invent squads, players, or numbers to match the expected count.
- Anything ambiguous → confidence "low".`;

export const RESPONSE_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      placement: { type: "INTEGER" },
      squadTag: { type: "STRING" },
      confidence: { type: "STRING", enum: ["high", "low"] },
      sourceScreenshots: { type: "ARRAY", items: { type: "INTEGER" } },
      players: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            name: { type: "STRING" },
            kills: { type: "INTEGER" },
            confidence: { type: "STRING", enum: ["high", "low"] },
          },
          required: ["name", "kills"],
        },
      },
    },
    required: ["placement", "players"],
  },
} as const;

const TIMEOUT_MS = 60_000;

function modelChain(skipModel?: string): string[] {
  // Single shared parser (lib/gemini/model-health.ts): the runtime chain
  // is exactly the chain the deploy-time model check validates — trim,
  // drop empties, dedupe, repo defaults when unset/blank.
  const chain = parseModelChain(
    process.env.GEMINI_MODEL,
    process.env.GEMINI_MODEL_FALLBACKS,
  );
  if (!skipModel) return chain;
  const index = chain.indexOf(skipModel);
  if (index === -1 || chain.length === 1) return chain;
  // Start past the model that produced the failed reading; keep it as the
  // last resort so a multi-model chain can still answer (one model → same).
  return [...chain.slice(index + 1), ...chain.slice(0, index), skipModel];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * B13: Phase A discarded provider messages and reported only the last model,
 * so chain-wide 403 vs 429 was undiagnosable. Summarize EVERY model as
 * `model: STATUS first-120-chars` — status class + a bounded message slice.
 * Provider messages never contain image data (the transport only sees base64
 * payloads; the SDK error message is status/quota text).
 */
function statusClass(err: unknown): string {
  const numeric = numericStatus(err);
  if (numeric !== undefined) return String(numeric);
  const message = errorMessage(err);
  const match = message.match(/\b(401|403|404|429|500|502|503|504)\b/);
  if (match) return match[1]!;
  if (/RESOURCE_EXHAUSTED|quota/i.test(message)) return "429";
  if (/timeout|timed\s*out|abort/i.test(message)) return "TIMEOUT";
  return "UNKNOWN";
}

function providerSummaries(
  failures: Array<{ model: string; err: unknown }>,
): string {
  return failures
    .map(
      ({ model, err }) =>
        `${model}: ${statusClass(err)} ${errorMessage(err).slice(0, 120)}`,
    )
    .join("; ");
}

function numericStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const { status, code } = err as { status?: unknown; code?: unknown };
  for (const value of [status, code]) {
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return undefined;
}

/**
 * Temporary provider trouble (missing/rate-limited/5xx/timeout) should walk
 * the fallback chain. Auth/config mistakes (401, invalid API key) are an ops
 * problem: fail fast instead of silently burning every model.
 * The SDK surfaces status in the message, so match that plus numeric fields.
 */
function isRetryableProviderError(err: unknown): boolean {
  const message = errorMessage(err);
  const timedOut = /timeout|timed\s*out|abort(?:ed)?/i.test(message);
  // A bad-key phrase cannot be incidental: it fails fast on any status.
  if (/api\s*key\s*(?:is\s*)?not\s*valid|invalid\s*api\s*key/i.test(message))
    return false;
  const status = numericStatus(err);
  // A numeric status from the SDK outranks bare status-like numbers in its
  // message body; 401 is always fail-fast, timeout stays retryable. Any other
  // status falls through to the message match below.
  if (status !== undefined) {
    if (status === 401) return false;
    if ([403, 404, 429, 500, 502, 503, 504].includes(status) || timedOut)
      return true;
  }
  if (/\b401\b/.test(message)) return false;
  return (
    /\b404\b|not\s*found/i.test(message) ||
    /\b403\b/.test(message) ||
    /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(message) ||
    /\b500\b|\b502\b|\b503\b|\b504\b/.test(message) ||
    timedOut
  );
}

export async function defaultCallModel(
  model: string,
  parts: Array<Record<string, unknown>>,
): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new GeminiError("GEMINI_NO_KEY");
  // 60s timeout via the SDK's httpOptions (supported in @google/genai 2.21).
  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: TIMEOUT_MS } });
  // Phase B (B10) installs a per-call sink and owns the FULL ocr_call line
  // (org/user/job/queue/attempt). Without a sink (direct generateSquads calls,
  // e.g. Phase D's D5 suite) keep the minimal v1 fallback line so the parser
  // still sees a contract-valid record. Never log names/prompts/image data.
  const sink = usageSinks.getStore();
  const started = Date.now();
  let outcome: "ok" | "provider_error" = "ok";
  let tokensIn: number | null = null;
  let tokensOut: number | null = null;
  try {
    const response = await ai.models.generateContent({
      model,
      contents: [{ role: "user", parts: parts as unknown as Part[] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: RESPONSE_SCHEMA,
      },
    });
    tokensIn = response.usageMetadata?.promptTokenCount ?? null;
    tokensOut = response.usageMetadata?.candidatesTokenCount ?? null;
    return response.text ?? "";
  } catch (err) {
    outcome = "provider_error";
    throw err;
  } finally {
    if (sink) {
      sink({ tokensIn, tokensOut });
    }
  }
}

export async function generateSquads(
  images: ImageInput[],
  teamCount: number,
  opts?: {
    callModel?: CallModel;
    extraInstructions?: string; // appended by the retry orchestrator
    skipModel?: string; // corrective retry: start past this model
    /**
     * Delay before the single second pass that runs when EVERY model in
     * the chain failed with a retryable provider error (default 2000ms;
     * tests inject 0). Non-retryable failures never reach a second pass.
     */
    retryDelayMs?: number;
    /** Injectable delay clock for the second-pass wait (tests). */
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<{ squads: RawSquad[]; model: string }> {
  const callModel = opts?.callModel ?? defaultCallModel;
  const prompt =
    OCR_PROMPT_TEMPLATE.replace("{TEAM_COUNT}", String(teamCount)) +
    (opts?.extraInstructions ? `\n\n${opts.extraInstructions}` : "");
  const parts: Array<Record<string, unknown>> = [
    ...images.map((image) => ({
      inlineData: { mimeType: image.mimeType, data: image.dataBase64 },
    })),
    { text: prompt },
  ];

  const retryDelayMs = opts?.retryDelayMs ?? 2_000;
  const sleep =
    opts?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const chain = modelChain(opts?.skipModel);
  const failures: Array<{ model: string; err: unknown }> = [];
  // Bounded two-pass walk: when EVERY model in the chain failed with a
  // retryable provider error (capacity / 5xx / timeout), pause briefly
  // and walk the chain once more — transient provider capacity often
  // clears in seconds, and a dead-end "all models unavailable" helps no
  // one. Non-retryable failures (bad key) throw on the spot below and
  // never reach the second pass; successes and parse failures return or
  // throw immediately. Two passes maximum (no loop): at most 2×chain
  // dispatches per read. Queue dispatch is paced and deadline-gated
  // (lib/gemini/queue.ts checks the job deadline before dispatch), but
  // this pass is not itself deadline-aware: one already-dispatched call
  // can overrun the job budget by up to its 60s SDK timeout, and the
  // corrective retry / consensus reads above this layer multiply the
  // bound per job. A failed read still consumes no usage event
  // (metering lives in the queue/route layer and only charges
  // completed reads).
  for (let pass = 0; pass < 2; pass++) {
    for (const model of chain) {
      let text: string;
      try {
        text = await callModel(model, parts);
      } catch (err) {
        if (err instanceof GeminiError) throw err;
        if (isRetryableProviderError(err)) {
          failures.push({ model, err });
          continue;
        }
        // B13 applies to the fail-fast path too: name the model and its status
        // class instead of leaking a bare provider message. Earlier
        // passes' failures stay in the summary (a pass-2 bad-key must not
        // erase the pass-1 capacity evidence).
        throw new GeminiError(
          "MODEL_FAILED",
          `all models unavailable [${providerSummaries([...failures, { model, err }])}]`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw new GeminiError(
          "PARSE_FAILED",
          `model ${model}: response was not valid JSON (${errorMessage(err)})`,
        );
      }
      if (!Array.isArray(parsed)) {
        throw new GeminiError(
          "PARSE_FAILED",
          `model ${model}: response was not a JSON array`,
        );
      }
      return { squads: parsed as RawSquad[], model };
    }
    // Reached only when every model in this pass failed retryably.
    if (pass === 0 && failures.length > 0) {
      await sleep(retryDelayMs);
    }
  }
  throw new GeminiError(
    "MODEL_FAILED",
    `all models unavailable [${providerSummaries(failures)}]`,
  );
}
