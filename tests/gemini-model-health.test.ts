import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  classifyModelCheckError,
  evaluateModelHealth,
  formatModelHealthResult,
  formatProviderErrorAlert,
  parseModelChain,
  providerErrorAlert,
  PROVIDER_ERROR_ALERT_MIN_CALLS,
  PROVIDER_ERROR_ALERT_THRESHOLD_PCT,
} from "@/lib/gemini/model-health";

// Every input below is injected — no network, no env, no SDK. The rules
// under test: retired (404) is the ONLY hard failure; transient provider
// trouble warns; output never carries secrets or raw provider messages.

const SENTINEL_SECRET = "SENTINEL-SECRET-DO-NOT-PRINT";

describe("parseModelChain", () => {
  it("trims, drops empties, and dedupes preserving order (primary wins)", () => {
    expect(
      parseModelChain(" gemini-a ", "gemini-b, , gemini-a, gemini-c ,"),
    ).toEqual(["gemini-a", "gemini-b", "gemini-c"]);
  });

  it("absent config falls back to the repo defaults", () => {
    expect(parseModelChain(undefined, undefined)).toEqual([
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite",
    ]);
    expect(parseModelChain(null, null)).toEqual([
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite",
    ]);
  });

  it("explicit empty fallbacks mean no fallbacks; blank primary uses the default", () => {
    expect(parseModelChain("gemini-a", "")).toEqual(["gemini-a"]);
    expect(parseModelChain("", "gemini-b")).toEqual([
      "gemini-3.1-flash-lite",
      "gemini-b",
    ]);
    expect(parseModelChain("  ", "  ")).toEqual(["gemini-3.1-flash-lite"]);
  });
});

describe("classifyModelCheckError", () => {
  it("numeric status outranks status-like numbers in the message", () => {
    const err = Object.assign(new Error("quota 404 happened"), { status: 429 });
    expect(classifyModelCheckError(err)).toEqual({
      kind: "rate_limited",
      status: 429,
    });
  });

  it("maps numeric statuses to kinds", () => {
    expect(classifyModelCheckError(Object.assign(new Error("x"), { status: 404 }))).toEqual({
      kind: "not_found",
      status: 404,
    });
    expect(classifyModelCheckError(Object.assign(new Error("x"), { code: 503 }))).toEqual({
      kind: "server_error",
      status: 503,
    });
    expect(classifyModelCheckError(Object.assign(new Error("x"), { status: 400 }))).toEqual({
      kind: "unknown",
      status: 400,
    });
  });

  it("maps message-only SDK errors", () => {
    expect(classifyModelCheckError(new Error("404 NOT_FOUND models/gemini-x"))).toEqual({
      kind: "not_found",
      status: 404,
    });
    expect(classifyModelCheckError(new Error("429 RESOURCE_EXHAUSTED"))).toEqual({
      kind: "rate_limited",
      status: 429,
    });
    expect(classifyModelCheckError(new Error("503 Service Unavailable"))).toEqual({
      kind: "server_error",
      status: 503,
    });
    expect(classifyModelCheckError(new TypeError("fetch failed"))).toEqual({
      kind: "network",
    });
    expect(classifyModelCheckError(new Error("Request timed out"))).toEqual({
      kind: "network",
    });
    expect(classifyModelCheckError(new Error("something entirely different"))).toEqual({
      kind: "unknown",
    });
  });

  it("stray 404 inside a rate-limit message is rate-limited, not a false retired-model block", () => {
    expect(
      classifyModelCheckError(new Error("429 quota exceeded for user 404")),
    ).toEqual({ kind: "rate_limited", status: 429 });
    expect(
      classifyModelCheckError(new Error("RESOURCE_EXHAUSTED: requests 404 today")),
    ).toEqual({ kind: "rate_limited", status: 429 });
    // ...while a definitive not-found phrase still fails.
    expect(classifyModelCheckError(new Error("models/gemini-x not found"))).toEqual({
      kind: "not_found",
      status: 404,
    });
  });
});

describe("evaluateModelHealth — exit code fails ONLY on 404", () => {
  it("all models exist → ok, exit 0", () => {
    const { results, exitCode, failed, warned } = evaluateModelHealth([
      { model: "gemini-a" },
      { model: "gemini-b" },
    ]);
    expect(exitCode).toBe(0);
    expect(failed).toBe(0);
    expect(warned).toBe(0);
    expect(results).toEqual([
      { model: "gemini-a", kind: "ok", severity: "ok" },
      { model: "gemini-b", kind: "ok", severity: "ok" },
    ]);
  });

  it("a retired model (404) → fail severity and exit 1", () => {
    const { results, exitCode, failed } = evaluateModelHealth([
      { model: "gemini-a" },
      {
        model: "gemini-retired",
        error: Object.assign(new Error("404 model not found"), { status: 404 }),
      },
    ]);
    expect(exitCode).toBe(1);
    expect(failed).toBe(1);
    expect(results[1]).toEqual({
      model: "gemini-retired",
      kind: "not_found",
      severity: "fail",
      status: 404,
    });
  });

  it.each([
    ["429", Object.assign(new Error("quota"), { status: 429 })],
    ["503", new Error("503 unavailable")],
    ["network", new TypeError("fetch failed")],
    ["timeout", new Error("timeout of 15000ms exceeded")],
    ["unknown", new Error("mystery failure")],
  ])("transient %s → warn only, exit 0 (never blocks a deploy)", (_label, error) => {
    const { results, exitCode, failed, warned } = evaluateModelHealth([
      { model: "gemini-a", error },
    ]);
    expect(exitCode).toBe(0);
    expect(failed).toBe(0);
    expect(warned).toBe(1);
    expect(results[0]?.severity).toBe("warn");
  });

  it("results and formatted lines never carry provider messages or secrets", () => {
    const leaky = new Error(`404 not found key=${SENTINEL_SECRET}`);
    const { results } = evaluateModelHealth([{ model: "gemini-x", error: leaky }]);
    const serialized = JSON.stringify(results);
    expect(serialized).not.toContain(SENTINEL_SECRET);
    expect(serialized).not.toContain("not found key=");
    for (const result of results) {
      const line = formatModelHealthResult(result);
      expect(line).not.toContain(SENTINEL_SECRET);
      expect(line).not.toContain("models/gemini");
    }
  });
});

describe("formatModelHealthResult", () => {
  it("renders severity + model + status class only", () => {
    expect(
      formatModelHealthResult({ model: "gemini-a", kind: "ok", severity: "ok" }),
    ).toBe("OK gemini-a");
    expect(
      formatModelHealthResult({
        model: "gemini-retired",
        kind: "not_found",
        severity: "fail",
        status: 404,
      }),
    ).toBe("FAIL gemini-retired 404 not_found");
    expect(
      formatModelHealthResult({
        model: "gemini-a",
        kind: "rate_limited",
        severity: "warn",
        status: 429,
      }),
    ).toBe("WARN gemini-a 429 rate_limited");
    expect(
      formatModelHealthResult({ model: "gemini-a", kind: "network", severity: "warn" }),
    ).toBe("WARN gemini-a network");
  });
});

describe("providerErrorAlert — threshold + minimum sample", () => {
  it("documents a strict-greater-than threshold with a minimum sample", () => {
    expect(PROVIDER_ERROR_ALERT_THRESHOLD_PCT).toBe(10);
    expect(PROVIDER_ERROR_ALERT_MIN_CALLS).toBeGreaterThan(0);
  });

  it("alerts above the threshold with enough calls", () => {
    const evaluation = providerErrorAlert({ calls: 20, providerErrors: 3 });
    expect(evaluation.alert).toBe(true);
    expect(evaluation.ratePct).toBe(15);
    const line = formatProviderErrorAlert(evaluation);
    expect(line).toContain("ALERT");
    expect(line).toContain("15%");
    expect(line).toContain("3/20");
  });

  it("stays quiet below the threshold", () => {
    const evaluation = providerErrorAlert({ calls: 20, providerErrors: 1 });
    expect(evaluation.alert).toBe(false);
    expect(formatProviderErrorAlert(evaluation)).toBeNull();
  });

  it("stays quiet exactly AT the threshold (must exceed it)", () => {
    const evaluation = providerErrorAlert({ calls: 20, providerErrors: 2 });
    expect(evaluation.ratePct).toBe(10);
    expect(evaluation.alert).toBe(false);
  });

  it("stays quiet on tiny samples no matter the rate", () => {
    expect(providerErrorAlert({ calls: 4, providerErrors: 4 }).alert).toBe(false);
    expect(providerErrorAlert({ calls: 0, providerErrors: 0 }).alert).toBe(false);
    expect(providerErrorAlert({ calls: 0, providerErrors: 0 }).ratePct).toBe(0);
  });

  it("clamps providerErrors to calls (inconsistent telemetry never renders >100%)", () => {
    const evaluation = providerErrorAlert({ calls: 10, providerErrors: 15 });
    expect(evaluation.providerErrors).toBe(10);
    expect(evaluation.ratePct).toBe(100);
  });
});

describe("thin shells — exit codes and ALERT wiring (spawned)", () => {
  const SCRIPT_DIR = process.cwd();

  function ocrCallLine(outcome: string, i: number): string {
    return JSON.stringify({
      v: 1,
      kind: "ocr_call",
      ts: "2026-12-07T10:00:00.000Z",
      model: "gemini-x",
      outcome,
      retried: false,
      latencyMs: 10,
      tokensIn: 1,
      tokensOut: 1,
      orgId: "o1",
      userId: "u1",
      jobId: `j${i}`,
      queueWaitMs: 1,
      attempt: 1,
    });
  }

  it("ocr-report prints ALERT above the threshold and not below", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ocr-alert-"));
    try {
      const above = path.join(dir, "above.txt");
      const below = path.join(dir, "below.txt");
      writeFileSync(
        above,
        [
          ...Array.from({ length: 3 }, (_, i) => ocrCallLine("provider_error", i)),
          ...Array.from({ length: 17 }, (_, i) => ocrCallLine("ok", i + 3)),
        ].join("\n") + "\n",
        "utf8",
      );
      writeFileSync(
        below,
        [
          ocrCallLine("provider_error", 0),
          ...Array.from({ length: 19 }, (_, i) => ocrCallLine("ok", i + 1)),
        ].join("\n") + "\n",
        "utf8",
      );
      const script = path.join(SCRIPT_DIR, "scripts/ocr-report.mjs");
      const aboveOut = execFileSync(process.execPath, [script, "--file", above], {
        encoding: "utf8",
      });
      expect(aboveOut).toContain("ALERT provider-error rate 15% (3/20 calls)");
      const belowOut = execFileSync(process.execPath, [script, "--file", below], {
        encoding: "utf8",
      });
      expect(belowOut).not.toContain("ALERT");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("check-ocr-models with no key warns, skips, and exits 0 (never blocks a deploy)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "check-models-"));
    try {
      // Isolated copy so no repo .env.local (or its key) can leak in and
      // no network call happens: the no-key path returns before the SDK.
      mkdirSync(path.join(dir, "scripts"));
      mkdirSync(path.join(dir, "lib/gemini"), { recursive: true });
      copyFileSync(
        path.join(SCRIPT_DIR, "scripts/check-ocr-models.mjs"),
        path.join(dir, "scripts/check-ocr-models.mjs"),
      );
      copyFileSync(
        path.join(SCRIPT_DIR, "lib/gemini/model-health.ts"),
        path.join(dir, "lib/gemini/model-health.ts"),
      );
      // Sanity: the copied core is the real one.
      expect(readFileSync(path.join(dir, "lib/gemini/model-health.ts"), "utf8")).toContain(
        "parseModelChain",
      );
      const stdout = execFileSync(
        process.execPath,
        [path.join(dir, "scripts/check-ocr-models.mjs")],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...process.env,
            GEMINI_API_KEY: "",
            GEMINI_MODEL: "gemini-x",
            GEMINI_MODEL_FALLBACKS: "",
          },
        },
      );
      expect(stdout).toContain("WARN");
      expect(stdout).toContain("skipping model check");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
