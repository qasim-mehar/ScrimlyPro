import { and, eq } from "drizzle-orm";

import type { Db } from "@/lib/db/client";
import {
  matches,
  sessions,
  type RawSquad,
  type ReadWarning,
} from "@/lib/db/schema";
import { SAMPLE_MATCHES } from "@/lib/fixtures/sampleMatches";
import {
  compareSquads,
  consensusAgreedWarning,
  consensusDisagreementWarning,
  consensusUnavailableWarning,
  GeminiError,
  parseMatchSquads,
  type CallModel,
  type ImageInput,
  type ValidationWarning,
} from "@/lib/gemini";
import type { ValidationFailure } from "@/lib/gemini/validate";

export type IngestInput = {
  sessionId: string;
  matchNo: number;
  images: ImageInput[];
  /**
   * Opt-in consensus double-read (default off): after the first read, run a
   * second independent read and record agreement/disagreement. Exactly one
   * read is accepted and metered either way — see runSquadsExtraction.
   */
  consensus?: boolean;
};

export type IngestErrorCode =
  | "SESSION_NOT_FOUND"
  | "SESSION_COMPLETED"
  | "MATCH_NO_INVALID"
  | "MATCH_CONFIRMED"
  | "SAMPLE_UNAVAILABLE"
  | "GEMINI_NO_KEY"
  | "MODEL_FAILED"
  | "PARSE_FAILED"
  | "VALIDATION_FAILED";

export type IngestError = {
  code: IngestErrorCode;
  message: string;
  matchId?: string;
  failure?: ValidationFailure;
};

export type IngestResult =
  | {
      ok: true;
      matchId: string;
      model: string;
      retried: boolean;
      warnings: ValidationWarning[];
      /** Consensus outcomes persisted on the match ([] for a single read). */
      readWarnings: ReadWarning[];
      squads: RawSquad[];
    }
  | { ok: false; error: IngestError };

export type IngestOpts = {
  callModel?: CallModel;
  /** Opt-in consensus double-read; see IngestInput.consensus. */
  consensus?: boolean;
};

/**
 * Core OCR ingest: validate → model (or fixtures) → upsert draft match row.
 *
 * INVARIANTS (PRD R1/R6/R10):
 * - Raw images are never persisted: only the parsed `squads` JSON lands on
 *   the match row (`rawSquadData`). The base64 payloads die with the request.
 * - Base64 is never logged: any logging must record counts/sizes only.
 * - Re-parsing an existing draft REPLACES its `rawSquadData` (new OCR cost);
 *   reopening a draft in C5.3 must NOT call this again.
 */
export type IngestTarget = {
  ok: true;
  matchNo: number;
  session: typeof sessions.$inferSelect;
  existing: typeof matches.$inferSelect | null;
};

/**
 * Short-transaction piece 1: all state guards (session exists + active,
 * matchNo in range, match not confirmed). Runs inside a withUserDb
 * transaction in the request path — NO model call may follow in the same
 * transaction (the Gemini call takes ~15s and would pin a pooled connection;
 * M1 review C1).
 */
export async function resolveIngestTarget(
  db: Db,
  sessionId: string,
  matchNo: number,
): Promise<IngestTarget | { ok: false; error: IngestError }> {
  const session =
    (
      await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1)
    )[0] ?? null;
  if (!session) {
    return {
      ok: false,
      error: {
        code: "SESSION_NOT_FOUND",
        message: `No session with id "${sessionId}".`,
      },
    };
  }
  if (session.status === "completed") {
    return {
      ok: false,
      error: {
        code: "SESSION_COMPLETED",
        message: "Session is completed. Reopen the session first.",
      },
    };
  }

  if (
    !Number.isInteger(matchNo) ||
    matchNo < 1 ||
    matchNo > session.plannedMatches
  ) {
    return {
      ok: false,
      error: {
        code: "MATCH_NO_INVALID",
        message: `matchNo must be an integer 1..${session.plannedMatches} (planned matches).`,
      },
    };
  }

  const existing =
    (
      await db
        .select()
        .from(matches)
        .where(
          and(eq(matches.sessionId, sessionId), eq(matches.matchNo, matchNo)),
        )
        .limit(1)
    )[0] ?? null;
  if (existing && existing.status === "confirmed") {
    return {
      ok: false,
      error: {
        code: "MATCH_CONFIRMED",
        message: "Match is already confirmed. Unlock the match first.",
        matchId: existing.id,
      },
    };
  }
  return { ok: true, matchNo, session, existing };
}

/**
 * Transaction-FREE piece 2: the model call (or sample fixtures). Runs
 * OUTSIDE any DB transaction so the Gemini round trip (~15s on a real match)
 * never pins a pooled connection (M1 review C1). Pure input→output: no DB.
 */
export type SquadsExtraction =
  | {
      ok: true;
      squads: RawSquad[];
      model: string;
      retried: boolean;
      warnings: ValidationWarning[];
      readWarnings: ReadWarning[];
    }
  | { ok: false; error: IngestError };

export async function runSquadsExtraction(
  session: { teamCount: number },
  matchNo: number,
  images: ImageInput[],
  opts?: IngestOpts,
): Promise<SquadsExtraction> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    if (process.env.SAMPLE_OCR === "1") {
      const fixture = SAMPLE_MATCHES[matchNo - 1];
      if (!fixture) {
        return {
          ok: false,
          error: {
            code: "SAMPLE_UNAVAILABLE",
            message: `Fixtures exist for matches 1–3 (requested match ${matchNo}).`,
          },
        };
      }
      // Deep copy so callers can never mutate the module-level fixture.
      // Fixture mode has no model to double-read: an opt-in consensus
      // request records UNAVAILABLE (honest: no second read happened)
      // rather than a fabricated agreement or a silent empty outcome.
      const squads = JSON.parse(JSON.stringify(fixture)) as RawSquad[];
      return {
        ok: true,
        squads,
        model: "sample",
        retried: false,
        warnings: [],
        readWarnings:
          opts?.consensus === true ? [consensusUnavailableWarning()] : [],
      };
    }
    return {
      ok: false,
      error: {
        code: "GEMINI_NO_KEY",
        message:
          "GEMINI_API_KEY is not set. Set the key or run with SAMPLE_OCR=1 for fixture mode.",
      },
    };
  }
  let first: Awaited<ReturnType<typeof parseMatchSquads>>;
  try {
    first = await parseMatchSquads(images, session.teamCount, {
      callModel: opts?.callModel,
    });
  } catch (err) {
    if (err instanceof GeminiError) {
      const error: IngestError = { code: err.code, message: err.message };
      if (err.failure !== undefined) error.failure = err.failure;
      return { ok: false, error };
    }
    throw err;
  }

  // Consensus double-read (opt-in): a SECOND independent read of the same
  // images inside this same transaction-free piece, preferring a different
  // model than the first read (its model stays the chain's last resort, and
  // the second read's own corrective retry may also land back on it — the
  // campaign spec explicitly allows that same-model fallback, so an
  // agreement recorded here means "a fresh second read agreed", whether or
  // not the provider served it from a different model).
  // Cost rule: two model calls, but the route still appends exactly ONE
  // usage row for the one accepted read — metering lives in tx2 on the
  // persisted draft, which is always the first read. The second read is
  // never merged in and never persisted as squads; only its comparison
  // outcome (a ReadWarning) is. A failed second read degrades to
  // CONSENSUS_UNAVAILABLE — it can never fail a scan the first read passed.
  const readWarnings: ReadWarning[] = [];
  if (opts?.consensus === true) {
    try {
      const second = await parseMatchSquads(images, session.teamCount, {
        callModel: opts?.callModel,
        skipModel: first.model,
      });
      const comparison = compareSquads(first.squads, second.squads);
      readWarnings.push(
        comparison.agreed
          ? consensusAgreedWarning()
          : consensusDisagreementWarning(
              comparison.diffs,
              comparison.differences,
            ),
      );
    } catch {
      readWarnings.push(consensusUnavailableWarning());
    }
  }

  return {
    ok: true,
    squads: first.squads,
    model: first.model,
    retried: first.retried,
    warnings: first.warnings,
    readWarnings,
  };
}

/**
 * Short-transaction piece 3: upsert the draft match row. Callers must pass a
 * target resolved in the SAME RLS scope and re-resolve it if time has passed —
 * the route re-checks MATCH_CONFIRMED via the earlier target under withUserDb.
 */
export async function persistDraftMatch(
  db: Db,
  target: IngestTarget,
  extraction: SquadsExtraction & { ok: true },
): Promise<Extract<IngestResult, { ok: true }>> {
  const sessionId = target.session.id;
  const existing = target.existing;
  const resolvedMatchNo = existing?.matchNo ?? target.matchNo;
  const now = new Date().toISOString();
  const readWarnings = extraction.readWarnings ?? [];
  let matchId: string;
  if (existing) {
    // Draft re-parse: replace the OCR snapshot, keep the row identity. The
    // new read is the evidence for this draft, so any did-not-play marks from
    // the previous read are cleared (the organizer re-marks after reviewing),
    // and the consensus outcome is replaced with THIS read's (a fresh single
    // read therefore clears a stale double-check warning).
    await db
      .update(matches)
      .set({
        rawSquadData: extraction.squads,
        absentTeamIds: [],
        // A fresh read replaces the evidence: stale guest ticks from the
        // previous draft are cleared with the absent marks.
        guestPlacements: [],
        readWarnings,
        status: "draft",
      })
      .where(eq(matches.id, existing.id));
    matchId = existing.id;
  } else {
    matchId = crypto.randomUUID();
    await db.insert(matches).values({
      id: matchId,
      sessionId,
      matchNo: resolvedMatchNo,
      status: "draft",
      rawSquadData: extraction.squads,
      readWarnings,
      createdAt: now,
    });
  }
  return {
    ok: true,
    matchId,
    model: extraction.model,
    retried: extraction.retried,
    warnings: extraction.warnings,
    readWarnings,
    squads: extraction.squads,
  };
}

/**
 * Core OCR ingest: validate → model (or fixtures) → upsert draft match row.
 * Sequential composition of the three pieces on ONE db handle — kept for the
 * lib test suite (tests/ocr-ingest.test.ts) which passes a plain handle. The
 * REQUEST PATH must NOT use this: use the split pieces (see app/api/ocr/route.ts)
 * so the model call never runs inside a transaction (M1 review C1).
 *
 * INVARIANTS (PRD R1/R6/R10):
 * - Raw images are never persisted: only the parsed `squads` JSON lands on
 *   the match row (`rawSquadData`). The base64 payloads die with the request.
 * - Base64 is never logged: any logging must record counts/sizes only.
 * - Re-parsing an existing draft REPLACES its `rawSquadData` (new OCR cost);
 *   reopening a draft in C5.3 must NOT call this again.
 */
export async function ingestMatchOcr(
  db: Db,
  input: IngestInput,
  opts?: IngestOpts,
): Promise<IngestResult> {
  const target = await resolveIngestTarget(db, input.sessionId, input.matchNo);
  if (!target.ok) return target;
  const extraction = await runSquadsExtraction(
    target.session,
    input.matchNo,
    input.images,
    { ...opts, consensus: opts?.consensus ?? input.consensus ?? false },
  );
  if (!extraction.ok) return extraction;
  return persistDraftMatch(db, target, extraction);
}
