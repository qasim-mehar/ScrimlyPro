// Shared plumbing for the Phase E OCR eval harness (eval-draft-labels.mjs,
// eval-run.mjs). Nothing here may reimplement the prompt or the pipeline:
// lib/gemini owns the prompt/schema/validation and this file only
// (a) teaches plain Node to resolve the repo's "@/..." alias so the REAL
//     production modules load unmodified (E4) — done LAZILY in
//     ensurePipeline() so --help / usage errors work on any Node version
//     without ever touching the pipeline or the network,
// (b) wraps the @google/genai SDK in an instrumented callModel that mirrors
//     lib/gemini/client.ts defaultCallModel call-for-call while recording
//     usageMetadata + latency into a side-channel the scripts aggregate,
// (c) does filesystem IO for shots-eval/ (screens, labels, reports).
//
// Node support: the pipeline modules are plain .ts loaded via Node's native
// type stripping — Node ≥ 22.18 (recommended; stripping on by default),
// 22.10–22.17 with --experimental-strip-types. The "@/..." alias uses
// module.registerHooks (≥ 22.15) with a module.register() loader-thread
// fallback (≥ 22.10) so both bands work; anything older is refused with
// instructions instead of a cryptic SyntaxError — but only once a real run
// starts (ensurePipeline), never on the --help path. (The detection uses
// process.features.typescript, which exists from 22.10 on — 22.6–22.9 can't
// be detected reliably, so they are refused even with the flag.)
//
// Law: never log or persist raw image bytes; reports carry counts and names
// ONLY from label comparisons. GEMINI_API_KEY is read, never printed.

import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SHOTS_EVAL_DIR = path.join(REPO_ROOT, "shots-eval");
// Keep in sync with lib/gemini/client.ts TIMEOUT_MS (edit-locked by E6, so
// it is mirrored here rather than imported).
const GEMINI_TIMEOUT_MS = 60_000;

const IMAGE_MIME_BY_EXT = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
]);

// ---------------------------------------------------------------------------
// "@/..." alias resolution + production module loading — LAZY (see header).
// ensurePipeline() refuses unsupported Node versions, registers the alias
// hook, then dynamic-imports the REAL lib/gemini + lib/eval modules through
// it, all on first use. The scripts call it only after --help/usage errors
// have been handled, so `--help` works everywhere with zero side effects.
// The promise is cached: repeat calls (per-match runs, every callModel
// invocation) reuse the same loaded modules.
// ---------------------------------------------------------------------------
let pipelinePromise = null;

export function ensurePipeline() {
  if (!pipelinePromise) {
    pipelinePromise = loadPipeline().catch((err) => {
      pipelinePromise = null; // don't cache failures — rerun must retry cleanly
      throw err;
    });
  }
  return pipelinePromise;
}

async function loadPipeline() {
  const moduleApi = await import("node:module");

  function refuseNode(reason) {
    console.error(
      `REFUSING: ${reason}\n` +
        `The eval scripts load the TypeScript pipeline with Node's native type\n` +
        `stripping, which needs Node >= 22.18 (or 22.10-22.17 with\n` +
        `--experimental-strip-types). Found Node ${process.versions.node}.\n` +
        `Switch Node (e.g. "nvm use <version>") and rerun.`,
    );
    process.exit(1);
  }

  if (!process.features.typescript) {
    refuseNode("this Node cannot load .ts modules directly");
  }

  const { createResolveHook } = await import("./eval-alias-hook.mjs");
  if (typeof moduleApi.registerHooks === "function") {
    moduleApi.registerHooks({
      resolve: createResolveHook({ repoRoot: REPO_ROOT, explicitFormat: true }),
    });
  } else if (typeof moduleApi.register === "function") {
    // Loader-thread fallback for Node 22.10-22.14 (registerHooks is 22.15+;
    // process.features.typescript exists from 22.10, so older never gets here).
    moduleApi.register(
      new URL("./eval-alias-hook.mjs", import.meta.url),
      import.meta.url,
      { data: { repoRoot: REPO_ROOT } },
    );
  } else {
    refuseNode("this Node has no module.registerHooks or module.register");
  }

  // Production modules (resolve through the hook above, unmodified). ESM
  // resolves a module's static imports before any of its code runs, so the
  // hook must be registered before these dynamic imports — same reason the
  // original version imported lib/gemini with await import().
  const { parseMatchSquads } = await import("@/lib/gemini/parse");
  const { GeminiError, RESPONSE_SCHEMA } = await import("@/lib/gemini/client");
  const { validateSquads } = await import("@/lib/gemini/validate");
  const { scoreExtraction, pairNames } = await import("@/lib/eval/score");

  return { parseMatchSquads, GeminiError, RESPONSE_SCHEMA, validateSquads, scoreExtraction, pairNames };
}

/**
 * Per-match mismatch list for the report (names ONLY from label
 * comparisons — never image data). Walks squads by placement and pairs
 * players through the scorer's own pairNames(), so the report can never
 * drift from scoreExtraction's semantics. Verdicts other than "exact" are
 * listed; "exact" is omitted.
 */
export async function collectNameMismatches(actual, expected) {
  const { pairNames } = await ensurePipeline();
  const actualByPlacement = new Map();
  for (const squad of Array.isArray(actual) ? actual : []) {
    if (squad && typeof squad.placement === "number") {
      const list = actualByPlacement.get(squad.placement) ?? [];
      list.push(squad);
      actualByPlacement.set(squad.placement, list);
    }
  }
  const mismatches = [];
  const pushPairs = (placement, expectedSquad, actualSquad) => {
    pairNames(expectedSquad, actualSquad).forEach((pair, playerIndex) => {
      if (pair.verdict !== "exact") mismatches.push({ placement, playerIndex, ...pair });
    });
  };
  for (const expectedSquad of Array.isArray(expected) ? expected : []) {
    const placement =
      expectedSquad && typeof expectedSquad.placement === "number" ? expectedSquad.placement : NaN;
    const candidates = Number.isNaN(placement) ? [] : (actualByPlacement.get(placement) ?? []);
    const actualSquad = candidates.shift();
    pushPairs(placement, expectedSquad, actualSquad);
  }
  for (const [placement, candidates] of actualByPlacement) {
    for (const actualSquad of candidates) {
      pushPairs(placement, undefined, actualSquad);
    }
  }
  return mismatches;
}

// ---------------------------------------------------------------------------
// Instrumented SDK transport (E4): identical request shape to
// defaultCallModel — same responseMimeType/responseSchema, same timeout —
// returning response.text and recording usageMetadata/latency per call.
// ---------------------------------------------------------------------------
export function createInstrumentedCallModel() {
  const calls = [];

  const callModel = async (model, parts) => {
    const { GeminiError, RESPONSE_SCHEMA } = await ensurePipeline();
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new GeminiError("GEMINI_NO_KEY");
    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: GEMINI_TIMEOUT_MS } });
    const started = performance.now();
    const response = await ai.models.generateContent({
      model,
      contents: [{ role: "user", parts }],
      config: {
        responseMimeType: "application/json",
        responseSchema: RESPONSE_SCHEMA,
      },
    });
    const latencyMs = Math.round(performance.now() - started);
    // Degrade gracefully: every field is optional in the SDK types, and the
    // field is spelled thoughtsTokenCount (genai.d.ts) even though some
    // docs write thoughtTokenCount — read both.
    const usage = response.usageMetadata ?? {};
    calls.push({
      model,
      promptTokens: usage.promptTokenCount ?? null,
      outputTokens: usage.candidatesTokenCount ?? null,
      thoughtTokens: usage.thoughtsTokenCount ?? usage.thoughtTokenCount ?? null,
      totalTokens: usage.totalTokenCount ?? null,
      latencyMs,
    });
    return response.text ?? "";
  };

  return { callModel, calls };
}

export function sumCalls(calls) {
  return {
    callsCount: calls.length,
    inputTokens: calls.reduce((sum, c) => sum + (c.promptTokens ?? 0), 0),
    outputTokens: calls.reduce((sum, c) => sum + (c.outputTokens ?? 0), 0),
    thoughtTokens: calls.reduce((sum, c) => sum + (c.thoughtTokens ?? 0), 0),
    latencyMs: calls.reduce((sum, c) => sum + (c.latencyMs ?? 0), 0),
  };
}

// ---------------------------------------------------------------------------
// Key handling. Scripts run with the repo convention:
//   node --env-file=.env.local scripts/eval-run.mjs
// .env.local is also read as a fallback (same pattern as scripts/seed.mjs)
// but the key itself is never echoed.
// ---------------------------------------------------------------------------
export function resolveGeminiApiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  const envLocal = path.join(REPO_ROOT, ".env.local");
  if (existsSync(envLocal)) {
    const match = readFileSync(envLocal, "utf8").match(/^GEMINI_API_KEY=(.*)$/m);
    if (match) {
      const key = match[1].trim().replace(/^["']|["']$/g, "");
      if (key) {
        process.env.GEMINI_API_KEY = key;
        return key;
      }
    }
  }
  return null;
}

export function requireApiKeyOrExit(scriptName) {
  if (!resolveGeminiApiKey()) {
    // Startup-only, before any network handles exist — immediate exit is safe.
    console.error(`REFUSING: GEMINI_API_KEY is not set (env or .env.local) — no network call was attempted.

Set it without committing it, then rerun:
  node --env-file=.env.local ${scriptName}
`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// shots-eval/ layout: <match-id>/screens/*.jpg|png, optional match.json
// {"teamCount":N}, expected.draft.json (machine), expected.json (human).
// ---------------------------------------------------------------------------
export function assertSafeMatchId(matchId) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(matchId) || matchId.includes("..")) {
    throw new EvalUsageError(
      `match id "${matchId}" must be a plain directory name ([A-Za-z0-9._-])`,
    );
  }
}

export function matchDir(matchId) {
  return path.join(SHOTS_EVAL_DIR, matchId);
}

export function listScreenFiles(matchId) {
  const screensDir = path.join(matchDir(matchId), "screens");
  if (!existsSync(screensDir)) return [];
  return readdirSync(screensDir)
    .filter((name) => IMAGE_MIME_BY_EXT.has(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => path.join(screensDir, name));
}

/**
 * Screens become inlineData parts in lexicographic filename order — capture
 * screenshots with zero-padded names (01.jpg, 02.jpg, …) so the sort is the
 * capture order. Reads bytes ONLY into memory as base64 parts; nothing is
 * logged or copied elsewhere.
 */
export function loadScreens(matchId) {
  const files = listScreenFiles(matchId);
  if (files.length === 0) {
    // Throw (not exit): eval-run runs many matches and one bad directory
    // must become a failed row in the report, not a killed run.
    throw new Error(`shots-eval/${matchId}/screens/ has no .jpg/.jpeg/.png files`);
  }
  return files.map((file) => ({
    mimeType: IMAGE_MIME_BY_EXT.get(path.extname(file).toLowerCase()),
    dataBase64: readFileSync(file).toString("base64"),
  }));
}

/** Match ids = shots-eval subdirectories that contain a screens/ dir with images. */
export function listMatchIds() {
  if (!existsSync(SHOTS_EVAL_DIR)) return [];
  return readdirSync(SHOTS_EVAL_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => listScreenFiles(name).length > 0)
    .sort();
}

export function readJsonIfExists(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${path.relative(REPO_ROOT, file)} is not valid JSON: ${err.message}`);
  }
}

export function readMatchJson(matchId) {
  return readJsonIfExists(path.join(matchDir(matchId), "match.json"));
}

export function readExpectedJson(matchId) {
  return readJsonIfExists(path.join(matchDir(matchId), "expected.json"));
}

export function readDraftJson(matchId) {
  return readJsonIfExists(path.join(matchDir(matchId), "expected.draft.json"));
}

/**
 * Labels for scoring: expected.json (human-corrected ground truth) wins;
 * expected.draft.json scores but is loudly ungraded. Returns null when a
 * match has neither.
 */
export function loadLabels(matchId) {
  const expected = readExpectedJson(matchId);
  if (expected) return { data: expected, file: "expected.json", graded: true };
  const draft = readDraftJson(matchId);
  if (draft) return { data: draft, file: "expected.draft.json", graded: false };
  return null;
}

/**
 * teamCount precedence: --teams flag > match.json > expected.json >
 * expected.draft.json. Returns null when nothing declares it; callers must
 * refuse to run (the prompt + V1 validation are teamCount-driven).
 */
export function resolveTeamCount(matchId, flagTeams) {
  const flag = flagTeams !== undefined ? Number(flagTeams) : NaN;
  if (flagTeams !== undefined && (!Number.isInteger(flag) || flag < 1 || flag > 100)) {
    throw new EvalUsageError(`--teams must be an integer 1–100 (got "${flagTeams}")`);
  }
  if (Number.isInteger(flag)) return flag;
  const matchJson = readMatchJson(matchId);
  if (Number.isInteger(matchJson?.teamCount)) return matchJson.teamCount;
  const labels = loadLabels(matchId);
  if (Number.isInteger(labels?.data?.teamCount)) return labels.data.teamCount;
  return null;
}

export function squadsOf(labelData) {
  if (!labelData || !Array.isArray(labelData.squads)) {
    throw new Error("label file has no \"squads\" array (expected.json / expected.draft.json)");
  }
  return labelData.squads;
}

export function writeJson(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

export function reportFilePath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(SHOTS_EVAL_DIR, `report-${stamp}.json`);
}

// ---------------------------------------------------------------------------
// Tiny arg parsing (no deps): --flag value, --flag=value, -h/--help,
// unknown flags and missing values are usage errors.
// ---------------------------------------------------------------------------
export class EvalUsageError extends Error {}

export function parseArgs(argv, valueFlags) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (!(name in valueFlags)) throw new EvalUsageError(`unknown flag --${name}`);
      let value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "") {
        throw new EvalUsageError(`--${name} requires a value`);
      }
      flags[name] = value;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      throw new EvalUsageError(`unknown flag ${arg}`);
    }
    positionals.push(arg);
  }
  return { flags, positionals };
}

// ---------------------------------------------------------------------------
// Console table helpers (plain ASCII, fixed-width).
// ---------------------------------------------------------------------------
export function pct(exact, total) {
  if (!total) return "n/a";
  return `${((exact / total) * 100).toFixed(1)}%`;
}
