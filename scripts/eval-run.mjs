// Phase E — run the OCR exam: a candidate model over the labeled match set.
//
// For every match (shots-eval/<id>/screens/), runs the REAL production
// pipeline (parseMatchSquads — prompt, schema, corrective retry all live in
// lib/gemini, never reimplemented here) and scores the extraction against
// shots-eval/<id>/expected.json. When only expected.draft.json exists the
// run proceeds but is LOUDLY UNGRADED — a model grading its own draft labels
// is a fake test. Prints a per-match + total table and writes
// shots-eval/report-<timestamp>.json (counts + label-derived names only,
// never image bytes).
//
// Usage:
//   node --env-file=.env.local scripts/eval-run.mjs [--model <model-id>] [--match <match-id>] [--teams N]

import path from "node:path";

import {
  EvalUsageError,
  REPO_ROOT,
  assertSafeMatchId,
  collectNameMismatches,
  createInstrumentedCallModel,
  ensurePipeline,
  listMatchIds,
  listScreenFiles,
  loadLabels,
  loadScreens,
  parseArgs,
  pct,
  requireApiKeyOrExit,
  resolveTeamCount,
  squadsOf,
  sumCalls,
  writeJson,
  reportFilePath,
} from "./eval-shared.mjs";

const USAGE = `Run the OCR eval (Phase E): score a candidate model over the labeled match set.

For each match under shots-eval/, runs the REAL production pipeline
(parseMatchSquads) over screens/ and scores the extraction against
expected.json (human-corrected ground truth). Matches with only
expected.draft.json still run but are reported UNGRADED — draft labels are
the model's own output, so scoring against them is a fake test.

Usage:
  node scripts/eval-run.mjs [--model <model-id>] [--match <match-id>] [--teams N]

Options:
  --model <id>   candidate model id; sets GEMINI_MODEL for this run only.
                 Omit it to exercise the default production chain.
  --match <id>   a single shots-eval/ match directory (default: every match
                 whose screens/ contains .jpg/.jpeg/.png files)
  --teams N      squad-count override; else match.json {"teamCount":N} or the
                 teamCount recorded in the match's label file

Requires GEMINI_API_KEY (env or .env.local); without it nothing runs and no
network call is attempted. Writes shots-eval/report-<timestamp>.json.`;

function fmtNum(value) {
  return value === null || value === undefined ? "?" : String(value);
}

/** Aggregate score/usage across scored rows — one computation for table + report. */
function totalsFor(rows) {
  const names = rows.reduce(
    (acc, row) => ({
      exact: acc.exact + row.score.names.exact,
      total: acc.total + row.score.names.total,
      nearMiss: acc.nearMiss + row.score.names.nearMiss,
      wrong: acc.wrong + row.score.names.wrong,
    }),
    { exact: 0, total: 0, nearMiss: 0, wrong: 0 },
  );
  const kills = rows.reduce(
    (acc, row) => ({
      exact: acc.exact + row.score.kills.exact,
      total: acc.total + row.score.kills.total,
    }),
    { exact: 0, total: 0 },
  );
  return {
    matches: rows.length,
    names,
    kills,
    placementsExact: rows.filter((row) => row.score.placementsExact).length,
    validationPass: rows.filter((row) => row.validation.ok).length,
    retries: rows.filter((row) => row.result.retried).length,
    inputTokens: rows.reduce((sum, row) => sum + row.usage.inputTokens, 0),
    outputTokens: rows.reduce((sum, row) => sum + row.usage.outputTokens, 0),
    thoughtTokens: rows.reduce((sum, row) => sum + row.usage.thoughtTokens, 0),
    wallMs: rows.reduce((sum, row) => sum + row.wallMs, 0),
  };
}

function totalsLine(label, totals) {
  return [
    label,
    `${totals.names.exact}/${totals.names.total} (${pct(totals.names.exact, totals.names.total)})`,
    `${totals.kills.exact}/${totals.kills.total} (${pct(totals.kills.exact, totals.kills.total)})`,
    `${totals.placementsExact}/${totals.matches}`,
    `${totals.validationPass}/${totals.matches}`,
    String(totals.retries),
    String(totals.inputTokens),
    String(totals.outputTokens),
    `${(totals.wallMs / 1000).toFixed(1)}s`,
  ];
}

async function runMatch(matchId, flags, pipeline) {
  const started = performance.now();
  let calls = [];
  try {
    const teamCount = resolveTeamCount(matchId, flags.teams);
    if (teamCount === null) {
      throw new Error(
        `no teamCount: add shots-eval/${matchId}/match.json {"teamCount":N} or pass --teams N`,
      );
    }
    const labels = loadLabels(matchId);
    if (!labels) {
      throw new Error(
        `no label file: run scripts/eval-draft-labels.mjs ${matchId} and correct the draft into expected.json`,
      );
    }
    const expectedSquads = squadsOf(labels.data);

    const instrumented = createInstrumentedCallModel();
    calls = instrumented.calls;
    const result = await pipeline.parseMatchSquads(loadScreens(matchId), teamCount, {
      callModel: instrumented.callModel,
    });
    const wallMs = Math.round(performance.now() - started);
    // The pipeline only returns on V1–V3 success; re-running the validator
    // here records that fact (and the soft V4 warning) in the report.
    const validation = pipeline.validateSquads(result.squads, teamCount);
    const score = pipeline.scoreExtraction(result.squads, expectedSquads);
    return {
      matchId,
      ok: true,
      graded: labels.graded,
      labelFile: labels.file,
      teamCount,
      result,
      validation,
      score,
      nameMismatches: await collectNameMismatches(result.squads, expectedSquads),
      calls,
      usage: sumCalls(calls),
      wallMs,
    };
  } catch (err) {
    // A global flag error (e.g. bad --teams) aborts the whole run with usage
    // text instead of becoming a per-match row.
    if (err instanceof EvalUsageError) throw err;
    const wallMs = Math.round(performance.now() - started);
    // Law: report JSONs carry names ONLY from label comparisons. GeminiError
    // detail embeds the model's own extraction (validate's failureReason
    // quotes model-read player names), so the report keeps the code only;
    // the full detail stays console-only.
    const isGeminiError = err instanceof pipeline.GeminiError;
    const error = isGeminiError ? err.code : String(err?.message ?? err);
    const errorDetail = isGeminiError ? `${err.code}${err.detail ? ": " + err.detail : ""}` : error;
    console.error(`${matchId}: FAILED — ${errorDetail}`);
    return {
      matchId,
      ok: false,
      error,
      calls,
      usage: sumCalls(calls),
      wallMs,
    };
  }
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2), {
    model: "value",
    match: "value",
    teams: "value",
  });
  if (flags.help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length > 0) {
    // `eval-run m01` (forgotten --match) must not silently run the whole set
    // against the real API — same positional strictness as the draft script.
    throw new EvalUsageError(
      `unexpected argument "${positionals[0]}" — to run a single match, pass --match ${positionals[0]}`,
    );
  }
  requireApiKeyOrExit("scripts/eval-run.mjs");

  const chainNote =
    flags.model !== undefined
      ? `candidate model "${flags.model}" (GEMINI_MODEL set for this run only)`
      : process.env.GEMINI_MODEL
        ? `chain from ambient GEMINI_MODEL=${process.env.GEMINI_MODEL} (unset it for the repo default)`
        : "default production chain (GEMINI_MODEL unset)";
  if (flags.model !== undefined) {
    process.env.GEMINI_MODEL = flags.model;
  }
  console.error(`eval-run: ${chainNote}`);

  let matchIds;
  if (flags.match !== undefined) {
    assertSafeMatchId(flags.match);
    if (listScreenFiles(flags.match).length === 0) {
      throw new EvalUsageError(`shots-eval/${flags.match}/screens/ has no .jpg/.jpeg/.png files`);
    }
    matchIds = [flags.match];
  } else {
    matchIds = listMatchIds();
  }
  if (matchIds.length === 0) {
    throw new EvalUsageError(
      "no matches found under shots-eval/ — each match needs <id>/screens/ with .jpg/.jpeg/.png files",
    );
  }

  // Real run: only now load the pipeline (Node-version gate + lib/gemini).
  // --help and usage errors above never get here, so they work on any Node.
  const pipeline = await ensurePipeline();

  const rows = [];
  for (const matchId of matchIds) {
    console.error(`running shots-eval/${matchId} ...`);
    rows.push(await runMatch(matchId, flags, pipeline));
  }

  const report = {
    generatedAt: new Date().toISOString(),
    model: { requested: flags.model ?? null, chain: chainNote },
    matches: rows.map((row) => ({
      matchId: row.matchId,
      ok: row.ok,
      graded: row.ok ? row.graded : null,
      labelFile: row.ok ? row.labelFile : null,
      teamCount: row.ok ? row.teamCount : null,
      model: row.ok ? row.result.model : null,
      retried: row.ok ? row.result.retried : null,
      warnings: row.ok ? row.result.warnings : null,
      // failure is hard-null: ValidationFailure detail embeds model-read
      // names, and the report may only carry label-comparison names. (The
      // pipeline only returns on V1–V3 success, so this path is also dead.)
      validation: row.ok ? { ok: row.validation.ok, failure: null } : null,
      score: row.ok ? row.score : null,
      nameMismatches: row.ok ? row.nameMismatches : null,
      calls: row.calls,
      tokens: row.usage,
      wallMs: row.wallMs,
      error: row.ok ? null : row.error,
    })),
    totals: null,
  };

  const scored = rows.filter((row) => row.ok);
  const gradedRows = scored.filter((row) => row.graded);
  const draftRows = scored.filter((row) => !row.graded);
  const failedIds = rows.filter((row) => !row.ok).map((row) => row.matchId);
  report.totals = {
    graded: gradedRows.length > 0 ? totalsFor(gradedRows) : null,
    draft: draftRows.length > 0 ? totalsFor(draftRows) : null,
    failed: failedIds,
  };

  const reportPath = reportFilePath();
  writeJson(reportPath, report);

  // Loud ungraded warnings BEFORE the table — nobody scrolls past them.
  for (const row of rows) {
    if (row.ok && !row.graded) {
      console.error(
        `!! UNGRADED: ${row.matchId} is scored against ${row.labelFile} — the model's own draft labels. ` +
          `Correct them into expected.json and rerun; a model grading itself is a fake test.`,
      );
    }
  }

  const header = ["match", "graded", "names", "kills", "plac", "V1-V3", "retry", "tok-in", "tok-out", "wall"];
  const table = [
    header,
    ...rows.map((row) =>
      row.ok
        ? [
            row.matchId,
            row.graded ? "graded" : "DRAFT",
            `${row.score.names.exact}/${row.score.names.total} (${pct(row.score.names.exact, row.score.names.total)})`,
            `${row.score.kills.exact}/${row.score.kills.total} (${pct(row.score.kills.exact, row.score.kills.total)})`,
            row.score.placementsExact ? "ok" : "FAIL",
            row.validation.ok ? "pass" : "fail",
            row.result.retried ? "1" : "0",
            fmtNum(row.usage.inputTokens),
            fmtNum(row.usage.outputTokens),
            `${(row.wallMs / 1000).toFixed(1)}s`,
          ]
        : [
            row.matchId,
            "ERR",
            "-",
            "-",
            "-",
            "-",
            "-",
            fmtNum(row.usage.inputTokens),
            fmtNum(row.usage.outputTokens),
            `${(row.wallMs / 1000).toFixed(1)}s`,
          ],
    ),
  ];
  if (gradedRows.length > 0) {
    table.push(totalsLine(`TOTAL (graded, ${gradedRows.length} match(es))`, totalsFor(gradedRows)));
  }
  if (draftRows.length > 0) {
    table.push(totalsLine(`TOTAL (DRAFT labels, ${draftRows.length})`, totalsFor(draftRows)));
  }
  const widths = header.map((_, column) => Math.max(...table.map((cells) => cells[column].length)));
  console.log(
    table
      .map((cells) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  "))
      .join("\n")
      // avoid trailing whitespace on the last column
      .replace(/ +$/gm, ""),
  );

  for (const row of rows) {
    if (row.ok && row.result.warnings.length > 0) {
      for (const warning of row.result.warnings) {
        console.log(`${row.matchId}: warning ${warning.code} (lobby kills total ${warning.total}) — human judgement required`);
      }
    }
    if (!row.ok) {
      console.log(`${row.matchId}: FAILED — ${row.error}`);
    }
  }
  console.log(`report: ${path.relative(REPO_ROOT, reportPath)}`);

  if (rows.some((row) => !row.ok)) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  if (err instanceof EvalUsageError) {
    console.error(`error: ${err.message}\n\n${USAGE}`);
    process.exitCode = 1;
  } else {
    console.error(`failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
