#!/usr/bin/env node
// Phase D — one-screen OCR telemetry report. THIN SHELL ONLY:
// arg parsing → line source (journalctl or --file) → lib/ocr/telemetry.ts → print.
// All parsing/aggregation/rendering lives in the pure core; no dependency here.
//
//   node scripts/ocr-report.mjs [--since "24h"|"7d"|ISO] [--file <path>]
//                               [--unit <systemd-unit>] [--json]
//
// Default source: journalctl -u scrimlypro --since "24 hours ago" -o cat
// Unit override: --unit <name> or OCR_JOURNAL_UNIT in the environment.
// --file reads a plain text file of lines (testing / ad-hoc captures).
//
// Privacy: only ids/counts/tokens/latencies pass through the whitelisted core.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const USAGE = `OCR telemetry report (Phase D) — one screen, no dependencies.

Usage:
  node scripts/ocr-report.mjs [--since "24h"|"7d"|ISO] [--file <path>] [--unit <name>] [--json]

Options:
  --since <window>   "24h" (default), "7d", or any ISO timestamp journalctl
                     accepts. "24h"/"7d" map to "24 hours ago"/"7 days ago".
  --file <path>      read lines from a plain text file instead of journalctl.
  --unit <name>      systemd unit to read (default: scrimlypro, or
                     OCR_JOURNAL_UNIT from the environment).
  --json             print the same aggregates as machine-readable JSON.
  -h, --help         print this help and exit 0 — no journalctl, no TS load.

  Text mode prints an ALERT line when provider errors exceed 10% of calls
  over the window (minimum 20 calls; thresholds live in
  lib/gemini/model-health.ts). JSON mode output is unchanged.

Example (VM):
  node scripts/ocr-report.mjs --since 24h
  node scripts/ocr-report.mjs --since 7d --json > ocr-7d.json
  node scripts/ocr-report.mjs --file /tmp/ocr-lines.txt`;

class UsageError extends Error {}

function parseArgs(argv) {
  const flags = { json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg === "--json") {
      flags.json = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (name !== "since" && name !== "file" && name !== "unit") {
        throw new UsageError(`unknown flag --${name}`);
      }
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "") {
        throw new UsageError(`--${name} requires a value`);
      }
      flags[name] = value;
      continue;
    }
    throw new UsageError(`unexpected argument "${arg}"`);
  }
  return flags;
}

function journalSince(since) {
  if (since === "24h") return "24 hours ago";
  if (since === "7d") return "7 days ago";
  return since;
}

function readJournal(unit, since) {
  const args = ["-u", unit, "--since", journalSince(since), "--no-pager", "-o", "cat"];
  const result = spawnSync("journalctl", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`cannot run journalctl (${result.error.message}); use --file instead`);
  }
  if (result.status !== 0) {
    throw new Error(
      `journalctl exited ${result.status}: ${(result.stderr ?? "").trim() || "no details"}`,
    );
  }
  return (result.stdout ?? "").split(/\r?\n/);
}

/**
 * The core is TypeScript. Node >= 22.18 strips types by default; 22.6–22.17
 * needs the flag. Re-exec once with it (never on --help — that path returns
 * before this function). Anything older gets a clear instruction.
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
  if (process.env.OCR_REPORT_TS_RETRY === "1") {
    throw new Error("type-stripping retry loop — check Node's --experimental-strip-types support");
  }
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: "inherit", env: { ...process.env, OCR_REPORT_TS_RETRY: "1" } },
  );
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

async function main() {
  const argv = process.argv.slice(2);
  // --help is an unconditional zero-side-effect exit, even alongside bad flags.
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(USAGE);
    return;
  }

  let flags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    console.error(`ocr-report: ${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  const since = flags.since ?? "24h";
  const isoShape = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
  if (since !== "24h" && since !== "7d" && !(isoShape.test(since) && !Number.isNaN(Date.parse(since)))) {
    console.error(`ocr-report: --since "${since}" is not 24h, 7d, or an ISO timestamp`);
    process.exit(2);
  }

  ensureTypeStripping();

  let lines;
  try {
    lines = flags.file
      ? readFileSync(flags.file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)
      : readJournal(flags.unit ?? process.env.OCR_JOURNAL_UNIT ?? "scrimlypro", since);
  } catch (err) {
    console.error(`ocr-report: ${err.message}`);
    process.exit(1);
  }

  const { reportFromLines, formatReport } = await import(
    new URL("../lib/ocr/telemetry.ts", import.meta.url).href
  );
  const report = reportFromLines(lines);
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report, since));
    // Provider-outage visibility: a clear ALERT when the provider-error
    // rate crosses the documented threshold (model-health.ts). Text mode
    // only — JSON consumers keep the exact report shape.
    const { providerErrorAlert, formatProviderErrorAlert } = await import(
      new URL("../lib/gemini/model-health.ts", import.meta.url).href
    );
    const alertLine = formatProviderErrorAlert(
      providerErrorAlert({
        calls: report.window.calls,
        providerErrors: report.models.reduce(
          (sum, model) => sum + model.providerError,
          0,
        ),
      }),
    );
    if (alertLine) console.log(alertLine);
  }
}

await main();
