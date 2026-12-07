import type { RawSquad } from "@/lib/db/schema";
import {
  generateSquads,
  GeminiError,
  type CallModel,
  type ImageInput,
} from "@/lib/gemini/client";
import {
  validateSquads,
  type ValidationFailure,
  type ValidationWarning,
} from "@/lib/gemini/validate";

function failureReason(failure: ValidationFailure): string {
  switch (failure.code) {
    case "BAD_PLACEMENTS":
      return `${failure.code}: ${failure.detail}`;
    case "BAD_KILLS":
      return `${failure.code}: ${failure.detail}`;
  }
}

/**
 * generateSquads → validateSquads, with ONE corrective retry: the second call
 * appends "Previous extraction failed: {reason}. Fix this." to the prompt and
 * starts on another model (same model again only if it is the sole option).
 * Still failing → GeminiError("VALIDATION_FAILED") carrying the failure.
 *
 * The retry fires ONLY on structural failures (V2 placements / V3 bounds).
 * Warnings return immediately with `retried: false` — lobby kills > 99
 * (Rondo recalls legitimately exceed 99) and, since the team-count
 * campaign, a TEAM_COUNT_MISMATCH: retrying on either would pressure the
 * model to fabricate numbers (or drop/invent squads) when the read may be
 * exactly what the screenshots show. Warnings go to the human instead.
 */
export async function parseMatchSquads(
  images: ImageInput[],
  teamCount: number,
  opts?: {
    callModel?: CallModel;
    /**
     * Consensus double-read: start the model chain past this model so the
     * second read prefers a DIFFERENT model (the first read's model stays
     * the last resort in the chain — see modelChain in client.ts). The
     * corrective retry below still skips whichever model produced THIS
     * read's structural failure, exactly as the single-read path does.
     */
    skipModel?: string;
  },
): Promise<{
  squads: RawSquad[];
  model: string;
  retried: boolean;
  warnings: ValidationWarning[];
}> {
  const first = await generateSquads(images, teamCount, {
    callModel: opts?.callModel,
    skipModel: opts?.skipModel,
  });
  // imageCount bounds the screenshot-attribution indices (WS2): the model
  // may only name screenshots that were actually uploaded.
  const firstResult = validateSquads(first.squads, teamCount, images.length);
  if (firstResult.ok) {
    return {
      squads: firstResult.squads,
      model: first.model,
      retried: false,
      warnings: firstResult.warnings,
    };
  }

  const second = await generateSquads(images, teamCount, {
    callModel: opts?.callModel,
    skipModel: first.model, // re-read with the OTHER model, not the one that just failed
    extraInstructions: `Previous extraction failed: ${failureReason(firstResult.failure)}. Fix this.`,
  });
  const secondResult = validateSquads(second.squads, teamCount, images.length);
  if (secondResult.ok) {
    return {
      squads: secondResult.squads,
      model: second.model,
      retried: true,
      warnings: secondResult.warnings,
    };
  }

  throw new GeminiError(
    "VALIDATION_FAILED",
    failureReason(secondResult.failure),
    secondResult.failure,
  );
}
