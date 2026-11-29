// Phase E — draft label generator for the OCR eval harness.
//
// Runs the REAL production pipeline (parseMatchSquads: generateSquads →
// validateSquads → one corrective retry) over shots-eval/<match-id>/screens/
// and writes expected.draft.json — the MACHINE-DRAFTED labels a human then
// eyeballs against the screenshots and corrects into expected.json. The
// production prompt/schema/model chain are never reimplemented here: they are
// loaded from lib/gemini unmodified (see eval-shared.mjs).
//
// Usage: node --env-file=.env.local scripts/eval-draft-labels.mjs <match-id> [--teams N]
// Draft labels are NOT ground truth — a model grading itself is a fake test.

import path from "node:path";

import {
  EvalUsageError,
  assertSafeMatchId,
  createInstrumentedCallModel,
  ensurePipeline,
  loadScreens,
  matchDir,
  parseArgs,
  resolveTeamCount,
  requireApiKeyOrExit,
  sumCalls,
  writeJson,
} from "./eval-shared.mjs";

const USAGE = `Draft label generator for the OCR eval harness (Phase E).

Runs the REAL production pipeline (lib/gemini parseMatchSquads: generateSquads
+ validateSquads + corrective retry) over shots-eval/<match-id>/screens/ and
writes shots-eval/<match-id>/expected.draft.json — machine-drafted labels for
a human to eyeball and correct into expected.json.

Usage:
  node scripts/eval-draft-labels.mjs <match-id> [--teams N]

Arguments:
  <match-id>   directory under shots-eval/ whose screens/ holds the match's
               screenshots, named in capture order (01.jpg, 02.jpg, ...)
  --teams N    squads in the lobby. Falls back to match.json {"teamCount":N}
               or the teamCount in an existing label file.

Requires GEMINI_API_KEY (env or .env.local); without it nothing runs and no
network call is attempted. Uses the DEFAULT model chain — GEMINI_MODEL is
deliberately NOT set here so drafts reflect production behavior.

Draft labels are NOT ground truth: eyeball every name character-for-character
(symbols, x, ·, |, _, emojis, stylized capitals), fix kills, then save the
corrected copy as shots-eval/<match-id>/expected.json. Only expected.json is
graded — grading a model against its own draft is a fake test.`;

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2), { teams: "value" });
  if (flags.help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length !== 1) {
    throw new EvalUsageError("expected exactly one <match-id> positional argument");
  }
  const matchId = positionals[0];
  assertSafeMatchId(matchId);
  requireApiKeyOrExit("scripts/eval-draft-labels.mjs");

  // Drafts are supposed to reflect PRODUCTION behavior. The script itself
  // never sets GEMINI_MODEL, but an ambient value (env or --env-file) would
  // silently pick the chain — surface that loudly instead of hiding it.
  if (process.env.GEMINI_MODEL) {
    console.error(
      `note: ambient GEMINI_MODEL=${process.env.GEMINI_MODEL} — these drafts will use that chain, ` +
        `not the repo default. Unset it for true production behavior.`,
    );
  }

  const teamCount = resolveTeamCount(matchId, flags.teams);
  if (teamCount === null) {
    throw new EvalUsageError(
      `no teamCount for "${matchId}". Add shots-eval/${matchId}/match.json with {"teamCount":N} or pass --teams N — the prompt and V1 validation are squad-count driven`,
    );
  }

  // Real run: only now load the pipeline (Node-version gate + lib/gemini).
  // --help and usage errors above never get here, so they work on any Node.
  const { parseMatchSquads } = await ensurePipeline();

  const images = loadScreens(matchId);
  const { callModel, calls } = createInstrumentedCallModel();

  console.error(
    `running the production pipeline over shots-eval/${matchId}/screens/ (${images.length} screenshots, teamCount ${teamCount}) ...`,
  );
  const started = performance.now();
  const result = await parseMatchSquads(images, teamCount, { callModel });
  const wallMs = Math.round(performance.now() - started);

  const usage = sumCalls(calls);
  const draft = {
    matchId,
    generatedAt: new Date().toISOString(),
    teamCount,
    model: result.model,
    retried: result.retried,
    warnings: result.warnings,
    squads: result.squads,
    calls,
  };
  const draftPath = path.join(matchDir(matchId), "expected.draft.json");
  writeJson(draftPath, draft);

  const playerCount = result.squads.reduce((sum, squad) => sum + squad.players.length, 0);
  console.error(`wrote ${draftPath} (${result.squads.length} squads, ${playerCount} players)`);
  console.error(
    `model: ${result.model}  retried: ${result.retried ? "yes" : "no"}  validation: V1-V3 pass`,
  );
  for (const warning of result.warnings) {
    console.error(`warning: ${warning.code} (lobby kills total ${warning.total}) — human judgement required`);
  }
  console.error(
    `API calls: ${usage.callsCount}  input tokens: ${usage.inputTokens}  output tokens: ${usage.outputTokens}` +
      ` (thoughts: ${usage.thoughtTokens})  call latency: ${(usage.latencyMs / 1000).toFixed(1)}s  wall: ${(wallMs / 1000).toFixed(1)}s`,
  );
  console.error(
    `\nNEXT: eyeball every squad against shots-eval/${matchId}/screens/ — copy names CHARACTER-FOR-CHARACTER,\n` +
      `fix kills/placements, then save the corrected copy as shots-eval/${matchId}/expected.json.\n` +
      `Do NOT grade against expected.draft.json — a model grading itself is a fake test.`,
  );
}

try {
  await main();
} catch (err) {
  if (err instanceof EvalUsageError) {
    console.error(`error: ${err.message}\n\n${USAGE}`);
    process.exitCode = 1;
  } else if (err?.name === "GeminiError") {
    // Checked by name, not instanceof: the class lives behind ensurePipeline()
    // and usage errors can surface before it loads.
    console.error(`pipeline failed: ${err.code}${err.detail ? `: ${err.detail}` : ""}`);
    if (err.failure) console.error(JSON.stringify(err.failure));
    console.error("No draft was written. Check the screenshots (count/legibility) and teamCount, then rerun.");
    process.exitCode = 1;
  } else {
    console.error(`failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
