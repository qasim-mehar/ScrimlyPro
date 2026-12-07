#!/usr/bin/env node
// Deploy-time Gemini model check (thin shell; all rules live in the pure
// lib/gemini/model-health.ts core). Verifies every model in the configured
// chain (GEMINI_MODEL + GEMINI_MODEL_FALLBACKS) still exists via a metadata
// lookup (models.get — consumes no generation tokens):
//
//   node scripts/check-ocr-models.mjs
//
// Exit code: 1 ONLY when a configured model is retired (404). Transient
// provider trouble (429 / 5xx / network) prints WARN and exits 0, so a
// Google capacity spike can never block a deploy. ANY other failure to
// even run the check (old Node, broken import, SDK load) also warns and
// exits 0 — only a positively-retired model may stop a deploy. Output
// names models and status classes only — never the API key or raw
// provider messages. Note models.get verifies catalog existence; a model
// deprecated for generation specifically is a runtime signal, not this
// check's.
//
// Config comes from the environment; when GEMINI_* vars are absent there,
// `.env.local` / `.env` in the repo root are read for those keys only
// (deploy.sh runs after `npm ci` from the app dir, where .env.local lives).
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const WANTED_KEYS = ["GEMINI_API_KEY", "GEMINI_MODEL", "GEMINI_MODEL_FALLBACKS"];

function loadEnvFiles() {
  const root = new URL("..", import.meta.url);
  for (const name of [".env.local", ".env"]) {
    const file = new URL(name, root);
    if (!existsSync(file)) continue;
    let text;
    try {
      // Strip BOM.
      text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      // dotenv accepts a leading `export ` — so do we.
      const assignment = trimmed.replace(/^export\s+/, "");
      const eq = assignment.indexOf("=");
      if (eq === -1) continue;
      const key = assignment.slice(0, eq).trim();
      if (!WANTED_KEYS.includes(key)) continue;
      if (process.env[key] !== undefined && process.env[key] !== "") continue;
      let value = assignment.slice(eq + 1).trim();
      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      } else {
        // Unquoted inline comment (`KEY=value # note`) is not part of the value.
        value = value.replace(/\s+#.*$/, "").trim();
      }
      process.env[key] = value;
    }
  }
}

/**
 * The core is TypeScript. Node >= 22.18 strips types by default; 22.6–22.17
 * needs the flag. Re-exec once with it (same pattern as ocr-report.mjs).
 */
function ensureTypeStripping() {
  if (process.features.typescript) return;
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (!(major > 22 || (major === 22 && minor >= 6))) {
    throw new Error(
      `Node ${process.versions.node} cannot load the TypeScript core. Use Node >= 22.18 ` +
        `(or 22.6–22.17, which this script upgrades automatically).`,
    );
  }
  if (process.env.CHECK_OCR_MODELS_TS_RETRY === "1") {
    throw new Error("type-stripping retry loop — check Node's --experimental-strip-types support");
  }
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: "inherit", env: { ...process.env, CHECK_OCR_MODELS_TS_RETRY: "1" } },
  );
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

async function main() {
  ensureTypeStripping();
  loadEnvFiles();

  const { parseModelChain, evaluateModelHealth, formatModelHealthResult } =
    await import(new URL("../lib/gemini/model-health.ts", import.meta.url).href);

  const models = parseModelChain(
    process.env.GEMINI_MODEL,
    process.env.GEMINI_MODEL_FALLBACKS,
  );
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey?.trim()) {
    console.log("WARN no GEMINI_API_KEY configured — skipping model check");
    return;
  }

  let ai;
  try {
    const { GoogleGenAI } = await import("@google/genai");
    ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: 15_000 } });
  } catch {
    // A local SDK load failure is not a retired model; never block a
    // deploy on it (the app surfaces real config errors at runtime).
    console.log("WARN could not load the Gemini SDK — skipping model check");
    return;
  }

  const checks = [];
  for (const model of models) {
    try {
      await ai.models.get({ model });
      checks.push({ model });
    } catch (err) {
      checks.push({ model, error: err });
    }
  }

  const { results, exitCode, failed } = evaluateModelHealth(checks);
  for (const result of results) {
    console.log(formatModelHealthResult(result));
  }
  if (exitCode === 1) {
    console.error(
      `check-ocr-models: ${failed} configured model(s) not found (404) — ` +
        `fix GEMINI_MODEL / GEMINI_MODEL_FALLBACKS before deploying`,
    );
  }
  process.exitCode = exitCode;
}

try {
  await main();
} catch {
  // Only a positively-retired model (404, handled inside main via
  // process.exitCode) may fail a deploy. Any failure to RUN this check —
  // old Node, broken imports, SDK trouble — warns and passes: blocking
  // deploys (potentially mid-deploy, service down) on infrastructure
  // noise here would be worse than the retired-model case this guards.
  console.log("WARN model check could not run — skipping (deploy continues)");
  process.exitCode = 0;
}
