import type { RawSquad } from "@/lib/db/schema";

/**
 * Phase E OCR eval scorer — pure, tested, networkless.
 *
 * The law this harness enforces (AGENTS.md / PRD §F): player names must be
 * copied CHARACTER-FOR-CHARACTER. So "exact" here is string equality and
 * nothing else — no trimming, no case folding, no symbol normalization is
 * ever merged into the score. Differences that LOOK like OCR noise
 * (whitespace, case, a single punctuation/symbol swap) go into a separate
 * "near miss" DIAGNOSTIC bucket so a human can see how the model failed,
 * but they still count as wrong names.
 *
 * Pairing semantics (deliberate, documented):
 * - Squads are matched by PLACEMENT (the rank printed on screen), never by
 *   array index.
 * - Players within a matched squad are paired BY INDEX (row order on the
 *   results screen is stable within a squad). Reordered players will score
 *   as name mismatches; that is a scoring limitation, not a bug — the
 *   per-squad rows make the pattern visible.
 *
 * Combo policy: the classes are checked in order and the FIRST match wins,
 * so case+whitespace differences land in "case" (whitespace is removed
 * first), while case+symbol or two-symbol differences fail the single-code-
 * point requirement and land in "different". Every bucket is diagnostic —
 * none of them credits the score.
 *
 * Immutability: inputs are never mutated (the eval scripts deep-freeze
 * fixtures in tests to prove it). Malformed entries (missing players array,
 * non-number placement) are scored as misses instead of throwing — a broken
 * candidate run must produce a low score, never a crash.
 */

export type NearMissClass = "whitespace" | "case" | "symbol";

/** Verdict for one (actual, expected) name pair, before aggregation. */
export type NamePairVerdict = "exact" | NearMissClass | "different";

/**
 * Verdict for one index-aligned player slot, including the unpaired edges.
 * "missing" = expected player with no actual counterpart; "extra" = actual
 * player beyond the expected count.
 */
export type PlayerPairVerdict = NamePairVerdict | "missing" | "extra";

export type NamePair = {
  expected: string | null;
  actual: string | null;
  verdict: PlayerPairVerdict;
};

export type SquadScore = {
  placement: number;
  /** How this squad's placement resolved against expected. */
  kind: "matched" | "missing" | "extra";
  playersExpected: number;
  playersActual: number;
  namesExact: number;
  namesNearMiss: number;
  /** Names compared and simply different (not near-miss classes). */
  namesWrong: number;
  killsExact: number;
  /** Expected players with no actual player at the paired index. */
  missingPlayers: number;
  /** Actual players beyond the expected count (model invented rows). */
  extraPlayers: number;
};

export type MatchScore = {
  squadsExpected: number;
  squadsExtracted: number;
  names: {
    total: number;
    exact: number;
    nearMiss: number;
    wrong: number;
    /** nearMiss decomposed by class — never merged into the score. */
    breakdown: Record<NearMissClass, number>;
  };
  kills: { total: number; exact: number };
  placementsExact: boolean;
  perSquad: SquadScore[];
};

const WHITESPACE_RE = /\p{White_Space}/gu;
// Letters and digits are name CONTENT; anything else (punctuation, symbols,
// emoji) is decoration. Both classes matter to the character-for-character
// law — the distinction only decides the near-miss diagnostic bucket.
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;

/**
 * Classify one (actual, expected) name pair. The classes, checked in order:
 *
 * - "exact":     string equality — the only thing the score credits.
 * - "whitespace": the strings become equal once ALL Unicode whitespace is
 *                removed (extra, missing, or different whitespace — e.g.
 *                "TRB HANAN" vs "TRB  HANAN"). Note the boundaries: a
 *                symbol vs a space ("Bawa·Qadra" vs "Bawa Qadra") is NOT
 *                whitespace — · is protected name content (the law lists
 *                it explicitly), so that pair is "different".
 * - "case":      equal after whitespace removal AND Unicode lowercasing
 *                (e.g. "TRB HANAN" vs "trb hanan").
 * - "symbol":    equal length (in code points after whitespace removal),
 *                differing in exactly ONE code point, and BOTH differing
 *                code points are non-letter/non-digit (e.g. "A_B" vs
 *                "A-B", "Bawa·Qadra" vs "Bawa•Qadra", emoji swap). A
 *                symbol→letter swap (× → x) changes name content and is
 *                NOT a near miss — it is "different".
 * - "different": anything else, including every letter/digit change and
 *                every length change outside the whitespace class.
 */
export function classifyNamePair(actual: string, expected: string): NamePairVerdict {
  if (actual === expected) return "exact";
  const a = actual.replace(WHITESPACE_RE, "");
  const e = expected.replace(WHITESPACE_RE, "");
  if (a === e) return "whitespace";
  if (a.toLowerCase() === e.toLowerCase()) return "case";

  const aCp = Array.from(a);
  const eCp = Array.from(e);
  if (aCp.length === eCp.length) {
    let diffIndex = -1;
    let diffs = 0;
    for (let i = 0; i < aCp.length; i++) {
      if (aCp[i] !== eCp[i]) {
        diffs += 1;
        if (diffs > 1) break;
        diffIndex = i;
      }
    }
    if (
      diffs === 1 &&
      !LETTER_OR_DIGIT_RE.test(aCp[diffIndex]) &&
      !LETTER_OR_DIGIT_RE.test(eCp[diffIndex])
    ) {
      return "symbol";
    }
  }
  return "different";
}

function playersOf(squad: RawSquad | undefined): RawSquad["players"] {
  return Array.isArray(squad?.players) ? squad.players : [];
}

function nameOf(player: unknown): string {
  const candidate = (player as { name?: unknown } | undefined)?.name;
  return typeof candidate === "string" ? candidate : "";
}

/**
 * Index-pair the players of one matched squad and classify every slot.
 * This is the single source of pairing semantics — scoreExtraction counts
 * from it and the eval-run script reports its non-exact entries as the
 * per-match mismatch list (names only ever come from label comparisons).
 */
export function pairNames(
  expectedSquad: RawSquad | undefined,
  actualSquad: RawSquad | undefined,
): NamePair[] {
  const expectedPlayers = playersOf(expectedSquad);
  const actualPlayers = playersOf(actualSquad);
  const slots = Math.max(expectedPlayers.length, actualPlayers.length);
  const pairs: NamePair[] = [];
  for (let i = 0; i < slots; i++) {
    if (i >= expectedPlayers.length) {
      pairs.push({ expected: null, actual: nameOf(actualPlayers[i]), verdict: "extra" });
    } else if (i >= actualPlayers.length) {
      pairs.push({ expected: nameOf(expectedPlayers[i]), actual: null, verdict: "missing" });
    } else {
      pairs.push({
        expected: nameOf(expectedPlayers[i]),
        actual: nameOf(actualPlayers[i]),
        verdict: classifyNamePair(nameOf(actualPlayers[i]), nameOf(expectedPlayers[i])),
      });
    }
  }
  return pairs;
}

/** Index-paired per-squad score. Does not mutate either squad. */
function scoreSquadPair(
  placement: number,
  expectedSquad: RawSquad,
  actualSquad: RawSquad,
): { row: SquadScore; names: PlayerPairVerdict[] } {
  const expectedPlayers = playersOf(expectedSquad);
  const actualPlayers = playersOf(actualSquad);
  const pairs = pairNames(expectedSquad, actualSquad);

  const names: PlayerPairVerdict[] = pairs.map((pair) => pair.verdict);
  const killsExact = pairs.reduce((count, _pair, i) => {
    const actualKills = actualPlayers[i]?.kills;
    const expectedKills = expectedPlayers[i]?.kills;
    return count + (Number.isInteger(actualKills) && actualKills === expectedKills ? 1 : 0);
  }, 0);

  const row: SquadScore = {
    placement,
    kind: "matched",
    playersExpected: expectedPlayers.length,
    playersActual: actualPlayers.length,
    namesExact: names.filter((v) => v === "exact").length,
    namesNearMiss: names.filter(
      (v) => v === "whitespace" || v === "case" || v === "symbol",
    ).length,
    namesWrong: names.filter((v) => v === "different").length,
    killsExact,
    missingPlayers: names.filter((v) => v === "missing").length,
    extraPlayers: names.filter((v) => v === "extra").length,
  };
  return { row, names };
}

function emptySquadRow(
  placement: number,
  kind: "missing" | "extra",
  playersExpected: number,
  playersActual: number,
): SquadScore {
  return {
    placement,
    kind,
    playersExpected,
    playersActual,
    namesExact: 0,
    namesNearMiss: 0,
    namesWrong: 0,
    killsExact: 0,
    missingPlayers: kind === "missing" ? playersExpected : 0,
    extraPlayers: kind === "extra" ? playersActual : 0,
  };
}

/**
 * Score one match: actual = the pipeline's extraction, expected = ground
 * truth. Pure; never throws on malformed input; never mutates either array.
 */
export function scoreExtraction(actual: RawSquad[], expected: RawSquad[]): MatchScore {
  const expectedSquads = Array.isArray(expected) ? expected : [];
  const actualSquads = Array.isArray(actual) ? actual : [];

  // Bucket actual squads by placement without consuming the input arrays.
  // First squad per placement matches; duplicates become "extra" rows.
  const actualByPlacement = new Map<number, RawSquad[]>();
  for (const squad of actualSquads) {
    if (squad && typeof squad.placement === "number") {
      const list = actualByPlacement.get(squad.placement) ?? [];
      list.push(squad);
      actualByPlacement.set(squad.placement, list);
    }
  }

  let namesTotal = 0;
  let namesExact = 0;
  let namesNearMiss = 0;
  let namesWrong = 0;
  let killsTotal = 0;
  let killsExact = 0;
  const breakdown: Record<NearMissClass, number> = { whitespace: 0, case: 0, symbol: 0 };
  const perSquad: SquadScore[] = [];

  for (const expectedSquad of expectedSquads) {
    const placement =
      expectedSquad && typeof expectedSquad.placement === "number" ? expectedSquad.placement : NaN;
    const candidates = Number.isNaN(placement) ? [] : (actualByPlacement.get(placement) ?? []);
    const actualSquad = candidates.shift(); // consumes MY bucket copy, not the input
    namesTotal += playersOf(expectedSquad).length;
    killsTotal += playersOf(expectedSquad).length;

    if (!actualSquad) {
      perSquad.push(emptySquadRow(placement, "missing", playersOf(expectedSquad).length, 0));
      continue;
    }
    const { row, names } = scoreSquadPair(placement, expectedSquad, actualSquad);
    perSquad.push(row);
    namesExact += row.namesExact;
    namesNearMiss += row.namesNearMiss;
    namesWrong += row.namesWrong;
    killsExact += row.killsExact;
    for (const verdict of names) {
      if (verdict === "whitespace" || verdict === "case" || verdict === "symbol") {
        breakdown[verdict] += 1;
      }
    }
  }

  // Every actual squad not consumed above is an invention or a duplicate.
  for (const [placement, candidates] of actualByPlacement) {
    for (const actualSquad of candidates) {
      perSquad.push(
        emptySquadRow(placement, "extra", 0, playersOf(actualSquad).length),
      );
    }
  }

  // Set equality over placements; the count guard keeps duplicate placements
  // (a V2 violation that slips through to the scorer) from scoring as exact.
  const expectedPlacements = new Set(
    expectedSquads.map((s) => s?.placement).filter((p) => typeof p === "number"),
  );
  const actualPlacements = new Set(
    actualSquads.map((s) => s?.placement).filter((p) => typeof p === "number"),
  );
  const setsEqual =
    expectedPlacements.size === actualPlacements.size &&
    [...expectedPlacements].every((p) => actualPlacements.has(p));
  const placementsExact = setsEqual && expectedSquads.length === actualSquads.length;

  perSquad.sort((a, b) =>
    typeof a.placement === "number" && typeof b.placement === "number"
      ? a.placement - b.placement
      : 0,
  );

  return {
    squadsExpected: expectedSquads.length,
    squadsExtracted: actualSquads.length,
    names: { total: namesTotal, exact: namesExact, nearMiss: namesNearMiss, wrong: namesWrong, breakdown },
    kills: { total: killsTotal, exact: killsExact },
    placementsExact,
    perSquad,
  };
}
