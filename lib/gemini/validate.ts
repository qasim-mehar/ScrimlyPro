import type { RawSquad, ReadWarning } from "@/lib/db/schema";

/**
 * The persisted consensus-outcome type lives with the other persisted JSON
 * shapes in lib/db/schema.ts (it is the `$type` of `matches.read_warnings`);
 * re-exported here so gemini-side consumers import it next to the other
 * validation types. The comparator + warning constructors are in
 * lib/gemini/consensus.ts.
 */
export type { ReadWarning };

export type ValidationFailure =
  | { code: "BAD_PLACEMENTS"; detail: string }
  | { code: "BAD_KILLS"; detail: string };

export type ValidationWarning =
  | {
      /**
       * Extracted squad count disagrees with the session's team count.
       * Evidence to check in review, never a failure: the read is saved as a
       * draft either way — pressuring the model to hit the setup number on
       * retry would silently drop or invent squads.
       */
      code: "TEAM_COUNT_MISMATCH";
      extracted: number;
      expected: number;
    }
  | { code: "LOBBY_KILLS_HIGH"; total: number };

export type ValidationResult =
  | { ok: true; squads: RawSquad[]; warnings: ValidationWarning[] }
  | { ok: false; failure: ValidationFailure }; // failures = V2–V3 only (count is a warning)

/**
 * Clean a model-supplied `sourceScreenshots` list (per-screenshot
 * attribution, best-effort): keep only true integers in `1..imageCount`,
 * de-duplicated and sorted ascending; drop everything else (floats,
 * strings, out-of-range, garbage) rather than failing the read. Missing or
 * empty-after-cleaning → `undefined` (the field is simply absent).
 * Pure and deterministic — no localeCompare.
 *
 * When `imageCount` is omitted (direct validateSquads callers that never
 * saw the upload) the upper bound cannot be checked, so only the
 * `>= 1` integer rule applies; the OCR path always passes the real count.
 * `sanitizeSquads` (lib/matches/mapping) reuses this with no bound as a
 * second, defensive pass over already-persisted drafts.
 */
export function cleanSourceScreenshots(
  value: unknown,
  imageCount?: number,
): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const bound =
    imageCount !== undefined && Number.isInteger(imageCount) && imageCount >= 1
      ? imageCount
      : undefined;
  const kept = new Set<number>();
  for (const entry of value) {
    if (!Number.isInteger(entry)) continue;
    const n = entry as number;
    if (n < 1) continue;
    if (bound !== undefined && n > bound) continue;
    kept.add(n);
  }
  if (kept.size === 0) return undefined;
  return [...kept].sort((a, b) => a - b);
}

const MAX_PLAYERS = 4;
const MAX_NAME_LENGTH = 30;
// Rondo recalls inflate individual totals — legit 16–19s must pass;
// 77/99 digit misreads are still caught above 20.
export const MAX_PLAYER_KILLS = 20;
// Soft V4: lobby kills > 99 means Rondo recalls OR OCR double-count;
// a human judges, the validator doesn't.
export const LOBBY_KILLS_WARN_THRESHOLD = 99;

/**
 * PRD §F2 V1–V4, checked in order. Pure: failures are returned as values,
 * never thrown. V1 (squad count vs the session setup) is a soft WARNING
 * (TEAM_COUNT_MISMATCH), like V4 — never a failure, never retried: a clean
 * 19-squad read on a 16-team session is evidence for the review screen to
 * act on, and retrying on count alone pressures the model to drop/invent
 * squads to hit the setup number. Structural rules V2–V3 still fail.
 */
export function validateSquads(
  squads: RawSquad[],
  teamCount: number,
  imageCount?: number,
): ValidationResult {
  // An empty extraction has no placements to check against 1..N at all —
  // structural garbage the corrective retry exists for, not a count warning.
  if (squads.length === 0) {
    return {
      ok: false,
      failure: {
        code: "BAD_PLACEMENTS",
        detail: "no squads extracted",
      },
    };
  }

  // V2: placements exactly 1..N (the EXTRACTED count), unique, no gaps
  const seen = new Set<number>();
  for (let index = 0; index < squads.length; index++) {
    const squad = squads[index] as RawSquad | null | undefined;
    // A null/non-object squad entry is structural garbage (the provider
    // schema is a promise, not a proof) — fail as a value so the ONE
    // corrective retry runs, never throw out of the validator.
    if (squad === null || typeof squad !== "object") {
      return {
        ok: false,
        failure: {
          code: "BAD_PLACEMENTS",
          detail: `squad at index ${index} is missing or not an object`,
        },
      };
    }
    if (seen.has(squad.placement)) {
      return {
        ok: false,
        failure: {
          code: "BAD_PLACEMENTS",
          detail: `duplicate placement ${squad.placement}`,
        },
      };
    }
    seen.add(squad.placement);
  }
  for (let placement = 1; placement <= squads.length; placement++) {
    if (!seen.has(placement)) {
      return {
        ok: false,
        failure: {
          code: "BAD_PLACEMENTS",
          detail: `missing placement ${placement}`,
        },
      };
    }
  }

  // V3: squad size 1–4, name 1–30 chars (trimmed), kills 0–MAX_PLAYER_KILLS
  for (const squad of squads) {
    const label = `squad placement ${squad.placement}`;
    // Missing/non-array `players` (provider schema drift) is a structural
    // BAD_KILLS the corrective retry exists for — never a thrown TypeError.
    if (!Array.isArray(squad.players)) {
      return {
        ok: false,
        failure: {
          code: "BAD_KILLS",
          detail: `${label}: players missing (expected 1–${MAX_PLAYERS})`,
        },
      };
    }
    if (squad.players.length < 1 || squad.players.length > MAX_PLAYERS) {
      return {
        ok: false,
        failure: {
          code: "BAD_KILLS",
          detail: `${label}: ${squad.players.length} players (expected 1–${MAX_PLAYERS})`,
        },
      };
    }
    for (const player of squad.players) {
      if (player === null || typeof player !== "object" || typeof player.name !== "string") {
        return {
          ok: false,
          failure: {
            code: "BAD_KILLS",
            detail: `${label}: a player entry is missing or malformed`,
          },
        };
      }
      const name = player.name.trim();
      if (name.length < 1 || name.length > MAX_NAME_LENGTH) {
        return {
          ok: false,
          failure: {
            code: "BAD_KILLS",
            detail: `${label}, player "${player.name}": name is ${name.length} characters (expected 1–${MAX_NAME_LENGTH})`,
          },
        };
      }
      if (
        !Number.isInteger(player.kills) ||
        player.kills < 0 ||
        player.kills > MAX_PLAYER_KILLS
      ) {
        return {
          ok: false,
          failure: {
            code: "BAD_KILLS",
            detail: `${label}, player "${player.name}": kills ${player.kills} (expected 0–${MAX_PLAYER_KILLS})`,
          },
        };
      }
    }
  }

  // V4-as-warning: lobby-wide total kills > threshold → warning, never failure
  const totalKills = squads.reduce(
    (sum, squad) => sum + squad.players.reduce((s, p) => s + p.kills, 0),
    0,
  );
  const warnings: ValidationWarning[] = [];
  // V1-as-warning: extracted count vs the session setup → warning, never failure
  if (squads.length !== teamCount) {
    warnings.push({
      code: "TEAM_COUNT_MISMATCH",
      extracted: squads.length,
      expected: teamCount,
    });
  }
  if (totalKills > LOBBY_KILLS_WARN_THRESHOLD) {
    warnings.push({ code: "LOBBY_KILLS_HIGH", total: totalKills });
  }

  // Per-screenshot attribution (best-effort, never a failure): clean each
  // squad's indices against the actual upload. Squads are copied so the
  // caller's raw model output is never mutated, and a squad whose indices
  // all clean away simply has no `sourceScreenshots` property.
  const cleaned = squads.map((squad) => {
    const sourceScreenshots = cleanSourceScreenshots(
      squad.sourceScreenshots,
      imageCount,
    );
    if (sourceScreenshots === undefined) {
      const copy = { ...squad };
      delete copy.sourceScreenshots;
      return copy;
    }
    return { ...squad, sourceScreenshots };
  });

  return { ok: true, squads: cleaned, warnings };
}
