import type { RawSquad } from "@/lib/db/schema";
import { SAMPLE_MATCHES, SAMPLE_TEAM_NAMES } from "@/lib/fixtures/sampleMatches";
import {
  cleanSourceScreenshots,
  GeminiError,
  generateSquads,
  OCR_PROMPT_TEMPLATE,
  parseMatchSquads,
  RESPONSE_SCHEMA,
  validateSquads,
} from "@/lib/gemini";
import { afterEach, describe, expect, it, vi } from "vitest";

// Network guard: every SDK path below runs through an INJECTED fake CallModel.
// The only test that exercises the default transport omits the API key, so
// defaultCallModel throws GEMINI_NO_KEY before a GoogleGenAI client (or any
// network call) can ever be constructed.

type CallArgs = [string, Array<Record<string, unknown>>];

/** vi.fn with a parameterless impl infers `[]` for mock.calls; widen it. */
function mockCalls(fn: { mock: { calls: unknown[][] } }): CallArgs[] {
  return fn.mock.calls as CallArgs[];
}

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Pin the model chain so fallback tests are deterministic. */
function stubModelEnv() {
  vi.stubEnv("GEMINI_MODEL", "model-a");
  vi.stubEnv("GEMINI_MODEL_FALLBACKS", "model-b,model-c");
  vi.stubEnv("GEMINI_API_KEY", "not-a-real-key");
}

function player(name: string, kills: number) {
  return { name, kills };
}

function makeSquad(placement: number, kills: number[]): RawSquad {
  return {
    placement,
    squadTag: "",
    confidence: "high",
    players: kills.map((k, i) => player(`P${placement}-${i}`, k)),
  };
}

/** 16 valid squads: placements 1..16, 1–4 players, lobby kills 38 (≤ 99). */
function makeValidSquads(): RawSquad[] {
  return [
    makeSquad(1, [3, 3, 3, 2]),
    makeSquad(2, [3, 3, 2]),
    makeSquad(3, [2, 2, 1]),
    makeSquad(4, [2, 2]),
    makeSquad(5, [2, 1]),
    makeSquad(6, [2]),
    makeSquad(7, [1, 1]),
    makeSquad(8, [1]),
    makeSquad(9, [1]),
    makeSquad(10, [1]),
    makeSquad(11, [0]),
    makeSquad(12, [0]),
    makeSquad(13, [0]),
    makeSquad(14, [0]),
    makeSquad(15, [0]),
    makeSquad(16, [0]),
  ];
}

/** N clean squads: placements 1..N, one 0-kill player each. */
function makeCleanSquads(count: number): RawSquad[] {
  return Array.from({ length: count }, (_, i) => makeSquad(i + 1, [0]));
}

/** Structural failure fixture: duplicate placement 1 (no placement 2). */
function makeDuplicatePlacementSquads(): RawSquad[] {
  const squads = makeValidSquads();
  squads[1]!.placement = 1;
  return squads;
}

const VALID_TEXT = JSON.stringify(makeValidSquads());
const IMAGES = [{ mimeType: "image/jpeg" as const, dataBase64: "ZmFrZQ==" }];

describe("validateSquads", () => {
  it("V-pass: valid 16-squad input is ok", () => {
    const result = validateSquads(makeValidSquads(), 16);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.squads).toHaveLength(16);
  });

  it("V1-as-warning: 19 clean squads vs expected 16 → ok + TEAM_COUNT_MISMATCH {19, 16}", () => {
    const result = validateSquads(makeCleanSquads(19), 16);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.squads).toHaveLength(19);
      expect(result.warnings).toEqual([
        { code: "TEAM_COUNT_MISMATCH", extracted: 19, expected: 16 },
      ]);
    }
  });

  it("V1-as-warning: 14 clean squads vs expected 16 → ok + TEAM_COUNT_MISMATCH {14, 16}", () => {
    const result = validateSquads(makeCleanSquads(14), 16);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.squads).toHaveLength(14);
      expect(result.warnings).toEqual([
        { code: "TEAM_COUNT_MISMATCH", extracted: 14, expected: 16 },
      ]);
    }
  });

  it("V1-as-warning: placements are checked against the EXTRACTED count (gap at 19 still fails)", () => {
    const squads = makeCleanSquads(19);
    squads[18]!.placement = 20; // 1..18, 20 — missing 19
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe("BAD_PLACEMENTS");
      if (result.failure.code === "BAD_PLACEMENTS") {
        expect(result.failure.detail).toContain("missing placement 19");
      }
    }
  });

  it("empty extraction → structural BAD_PLACEMENTS failure (never a count warning)", () => {
    const result = validateSquads([], 16);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("BAD_PLACEMENTS");
  });

  it("V2: duplicate placement → BAD_PLACEMENTS", () => {
    const squads = makeValidSquads();
    squads[1].placement = 1; // duplicate 1, no 2
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe("BAD_PLACEMENTS");
      if (result.failure.code === "BAD_PLACEMENTS") {
        expect(result.failure.detail).toContain("duplicate placement 1");
      }
    }
  });

  it("V2: gap (1..15 then 17) → BAD_PLACEMENTS", () => {
    const squads = makeValidSquads();
    squads[15].placement = 17;
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe("BAD_PLACEMENTS");
      if (result.failure.code === "BAD_PLACEMENTS") {
        expect(result.failure.detail).toContain("missing placement 16");
      }
    }
  });

  it("V3: 5-player squad → BAD_KILLS", () => {
    const squads = makeValidSquads();
    squads[0].players.push(player("P1-extra", 0));
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe("BAD_KILLS");
      if (result.failure.code === "BAD_KILLS") {
        expect(result.failure.detail).toContain("squad placement 1");
      }
    }
  });

  it("V3: 31-char name → BAD_KILLS", () => {
    const squads = makeValidSquads();
    squads[0].players[0] = player("A".repeat(31), 3);
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe("BAD_KILLS");
      if (result.failure.code === "BAD_KILLS") {
        expect(result.failure.detail).toContain("31 characters");
      }
    }
  });

  it("V3: squad omitting `players` → BAD_KILLS as a value, never a thrown TypeError", () => {
    const squads = makeValidSquads();
    delete (squads[0] as Partial<RawSquad>).players;
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("BAD_KILLS");
  });

  it("V3: null player entry → BAD_KILLS as a value, never a thrown TypeError", () => {
    const squads = makeValidSquads();
    (squads[0]!.players as unknown[])[0] = null;
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("BAD_KILLS");
  });

  it("V3: null squad entry → BAD_PLACEMENTS as a value, never a thrown TypeError", () => {
    const squads = makeValidSquads() as unknown[];
    squads[3] = null;
    const result = validateSquads(squads as RawSquad[], 16);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("BAD_PLACEMENTS");
  });

  it("V3: kills 16 → ok (Rondo-inflated 16–19 are legit, bound is 0–20)", () => {
    const squads = makeValidSquads();
    squads[0].players[0] = player("P1-0", 16);
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.warnings).toEqual([]);
  });

  it("V3: kills 21 → BAD_KILLS", () => {
    const squads = makeValidSquads();
    squads[0].players[0] = player("P1-0", 21);
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("BAD_KILLS");
  });

  it("V3: kills −1 → BAD_KILLS", () => {
    const squads = makeValidSquads();
    squads[0].players[0] = player("P1-0", -1);
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("BAD_KILLS");
  });

  it("V4: lobby kills 100 → ok with LOBBY_KILLS_HIGH warning (never a failure)", () => {
    const squads = makeValidSquads();
    // base total is 38; squads 1–2 originally contribute 11 + 8 = 19,
    // remaining 14 squads contribute 19 → set squads 1–2 to 60 + 21 = 100 − 19
    squads[0].players = [player("a", 15), player("b", 15), player("c", 15), player("d", 15)];
    squads[1].players = [player("e", 15), player("f", 6)];
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.warnings).toEqual([{ code: "LOBBY_KILLS_HIGH", total: 100 }]);
    }
  });

  it("V4: lobby kills exactly 99 → ok with no warnings", () => {
    const squads = makeValidSquads();
    // base total is 38; squad 1 originally contributes 11 → set it to
    // 72 (4 × 18) for a total of exactly 99
    squads[0].players = [player("a", 18), player("b", 18), player("c", 18), player("d", 18)];
    const result = validateSquads(squads, 16);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.warnings).toEqual([]);
  });
});

describe("generateSquads", () => {
  it("parses valid JSON from the fake and returns the first model", async () => {
    stubModelEnv();
    const squads = makeValidSquads();
    const callModel = vi.fn(async () => JSON.stringify(squads));

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-a");
    expect(result.squads).toEqual(squads);
    expect(callModel).toHaveBeenCalledTimes(1);
    const [model, parts] = mockCalls(callModel)[0];
    expect(model).toBe("model-a");
    expect(parts[0]).toEqual({ inlineData: { mimeType: "image/jpeg", data: "ZmFrZQ==" } });
    const prompt = String(parts[parts.length - 1].text);
    expect(prompt).toContain(OCR_PROMPT_TEMPLATE.replace("{TEAM_COUNT}", "16"));
  });

  it("non-JSON garbage → PARSE_FAILED", async () => {
    stubModelEnv();
    const callModel = vi.fn(async () => "I could not read the screenshot");

    await expect(generateSquads(IMAGES, 16, { callModel })).rejects.toMatchObject({
      name: "GeminiError",
      code: "PARSE_FAILED",
    });
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it("JSON that is not an array → PARSE_FAILED", async () => {
    stubModelEnv();
    const callModel = vi.fn(async () => JSON.stringify({ squads: [] }));
    await expect(generateSquads(IMAGES, 16, { callModel })).rejects.toMatchObject({
      code: "PARSE_FAILED",
    });
  });

  it.each([
    ["non-JSON", "I could not read the screenshot"],
    ["non-array", JSON.stringify({ squads: [] })],
  ])(
    "%s from the fallback model → PARSE_FAILED there, no third call",
    async (_label, text) => {
      stubModelEnv();
      const callModel = vi.fn(async (model: string) => {
        if (model === "model-a") throw new Error("429 quota exceeded");
        if (model === "model-b") return text;
        return VALID_TEXT;
      });

      await expect(generateSquads(IMAGES, 16, { callModel })).rejects.toMatchObject({
        code: "PARSE_FAILED",
        detail: expect.stringContaining("model-b"),
      });
      expect(callModel).toHaveBeenCalledTimes(2);
    },
  );

  it("404 on models 1 and 2 → falls back to model 3, called 3×", async () => {
    stubModelEnv();
    const callModel = vi.fn(async (model: string) => {
      if (model !== "model-c") throw new Error("404 model not found");
      return VALID_TEXT;
    });

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-c");
    expect(callModel).toHaveBeenCalledTimes(3);
  });

  it("all models 404 → MODEL_FAILED after exactly 2× chain-length calls (two bounded passes)", async () => {
    stubModelEnv();
    const callModel = vi.fn(async () => {
      throw new Error("404 NOT_FOUND");
    });

    // retryDelayMs 0: the injected zero delay proves tests never wait on
    // the real backoff clock while still exercising the second pass.
    await expect(
      generateSquads(IMAGES, 16, { callModel, retryDelayMs: 0 }),
    ).rejects.toMatchObject({
      code: "MODEL_FAILED",
      detail: expect.stringContaining("model-c"),
    });
    expect(callModel).toHaveBeenCalledTimes(6);
  });

  it("429 → falls through to model-b, called 2×", async () => {
    stubModelEnv();
    const callModel = vi.fn(async (model: string) => {
      if (model !== "model-b") throw new Error("429 quota exceeded");
      return VALID_TEXT;
    });

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-b");
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["403", "403 Forbidden"],
    ["503", "503 Service Unavailable"],
    ["RESOURCE_EXHAUSTED", "RESOURCE_EXHAUSTED"],
    ["quota", "quota exceeded"],
  ])("%s → falls through to model-b, called 2×", async (_label, message) => {
    stubModelEnv();
    const callModel = vi.fn(async (model: string) => {
      if (model !== "model-b") throw new Error(message);
      return VALID_TEXT;
    });

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-b");
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it("numeric SDK status field (429) → falls through too", async () => {
    stubModelEnv();
    const callModel = vi.fn(async (model: string) => {
      if (model !== "model-b") {
        throw Object.assign(new Error("provider busy"), { status: 429 });
      }
      return VALID_TEXT;
    });

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-b");
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["timeout", "Request timeout"],
    ["timed out", "The request timed out"],
    ["aborted", "The operation was aborted"],
  ])("SDK %s message → falls through to model-b", async (_label, message) => {
    stubModelEnv();
    const callModel = vi.fn(async (model: string) => {
      if (model !== "model-b") throw new Error(message);
      return VALID_TEXT;
    });

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-b");
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it("numeric SDK code field (503) → falls through too", async () => {
    stubModelEnv();
    const callModel = vi.fn(async (model: string) => {
      if (model !== "model-b") {
        throw Object.assign(new Error("provider unavailable"), { code: 503 });
      }
      return VALID_TEXT;
    });

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-b");
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it("numeric status beats an incidental 401 in the message", async () => {
    stubModelEnv();
    const callModel = vi.fn(async (model: string) => {
      if (model !== "model-b") {
        throw Object.assign(new Error("quota exceeded for user 401"), { status: 429 });
      }
      return VALID_TEXT;
    });

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-b");
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it.each([
    [400, "API key not valid. Please pass a valid API key."],
    [429, "API key not valid"],
    [403, "Invalid API key"],
  ])(
    "numeric status %s + bad-key phrase → MODEL_FAILED after exactly 1 call (fail fast)",
    async (status, message) => {
      stubModelEnv();
      const callModel = vi.fn(async () => {
        throw Object.assign(new Error(message), { status });
      });

      await expect(generateSquads(IMAGES, 16, { callModel })).rejects.toMatchObject({
        code: "MODEL_FAILED",
        // B13 also covers fail-fast errors: model + status class + message.
        detail: `all models unavailable [model-a: ${status} ${message}]`,
      });
      expect(callModel).toHaveBeenCalledTimes(1);
    },
  );

  it("unrecognized numeric status with a timeout message → falls through", async () => {
    stubModelEnv();
    const callModel = vi.fn(async (model: string) => {
      if (model !== "model-b") {
        throw Object.assign(new Error("Request timed out"), { status: 408 });
      }
      return VALID_TEXT;
    });

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("model-b");
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["401", "401 Unauthorized"],
    ["API key not valid", "API key not valid"],
  ])("%s → MODEL_FAILED after exactly 1 call (fail fast)", async (_label, message) => {
    stubModelEnv();
    const callModel = vi.fn(async () => {
      throw new Error(message);
    });

    await expect(generateSquads(IMAGES, 16, { callModel })).rejects.toMatchObject({
      code: "MODEL_FAILED",
      detail: expect.stringContaining(`model-a: `),
    });
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it("numeric SDK status 401 → MODEL_FAILED after exactly 1 call (fail fast)", async () => {
    stubModelEnv();
    const callModel = vi.fn(async () => {
      throw Object.assign(new Error("unauthorized"), { status: 401 });
    });

    await expect(generateSquads(IMAGES, 16, { callModel })).rejects.toMatchObject({
      code: "MODEL_FAILED",
      detail: "all models unavailable [model-a: 401 unauthorized]",
    });
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it("GeminiError from callModel is rethrown untouched (no fallback burn)", async () => {
    stubModelEnv();
    const original = new GeminiError("PARSE_FAILED", "sentinel detail");
    const callModel = vi.fn(async () => {
      throw original;
    });

    await expect(generateSquads(IMAGES, 16, { callModel })).rejects.toBe(original);
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["model-b", "model-c"],
    ["model-c", "model-a"],
    ["model-z", "model-a"],
  ])("skipModel %s → retry chain starts on %s", async (skipModel, expected) => {
    stubModelEnv();
    const callModel = vi.fn(async () => VALID_TEXT);

    const result = await generateSquads(IMAGES, 16, { callModel, skipModel });

    expect(result.model).toBe(expected);
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it("every model retryable-errored → MODEL_FAILED with a PER-MODEL status summary (B13)", async () => {
    stubModelEnv();
    const messages = [
      "429 RESOURCE_EXHAUSTED",
      "403 Forbidden",
      "503 unhealthy",
    ];
    const callModel = vi.fn(async (model: string) => {
      const index = ["model-a", "model-b", "model-c"].indexOf(model);
      throw new Error(messages[index]);
    });

    await expect(
      generateSquads(IMAGES, 16, { callModel, retryDelayMs: 0 }),
    ).rejects.toMatchObject({
      code: "MODEL_FAILED",
      // Phase A's "last tried" pin is replaced: chain-wide diagnosis needs
      // EVERY model's status class, not just the final name. Both bounded
      // passes are reported, in attempt order.
      detail: expect.stringContaining(
        "all models unavailable [model-a: 429 429 RESOURCE_EXHAUSTED; model-b: 403 403 Forbidden; model-c: 503 503 unhealthy; model-a: 429 429 RESOURCE_EXHAUSTED; model-b: 403 403 Forbidden; model-c: 503 503 unhealthy]",
      ),
    });
    expect(callModel).toHaveBeenCalledTimes(6);
    expect(mockCalls(callModel)[2][0]).toBe("model-c");
    expect(mockCalls(callModel)[5][0]).toBe("model-c");
  });

  describe("bounded second pass with backoff", () => {
    it("all-retryable first pass then success → succeeds on the second pass, exactly one injected sleep", async () => {
      stubModelEnv();
      let calls = 0;
      const sleep = vi.fn(async () => {});
      const callModel = vi.fn(async () => {
        calls += 1;
        if (calls <= 3) throw new Error("503 Service Unavailable");
        return VALID_TEXT;
      });

      const result = await generateSquads(IMAGES, 16, {
        callModel,
        retryDelayMs: 1234,
        sleep,
      });

      expect(result.model).toBe("model-a");
      expect(callModel).toHaveBeenCalledTimes(4);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledWith(1234);
    });

    it("all-retryable on both passes → MODEL_FAILED after exactly 2 passes and one sleep", async () => {
      stubModelEnv();
      const sleep = vi.fn(async () => {});
      const callModel = vi.fn(async () => {
        throw new Error("429 RESOURCE_EXHAUSTED");
      });

      await expect(
        generateSquads(IMAGES, 16, { callModel, retryDelayMs: 7, sleep }),
      ).rejects.toMatchObject({ code: "MODEL_FAILED" });
      expect(callModel).toHaveBeenCalledTimes(6);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledWith(7);
    });

    it("injectable zero delay still runs exactly one extra pass", async () => {
      stubModelEnv();
      const sleep = vi.fn(async () => {});
      const callModel = vi.fn(async () => {
        throw new Error("503 Service Unavailable");
      });

      await expect(
        generateSquads(IMAGES, 16, { callModel, retryDelayMs: 0, sleep }),
      ).rejects.toMatchObject({ code: "MODEL_FAILED" });
      expect(callModel).toHaveBeenCalledTimes(6);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledWith(0);
    });

    it("no second pass after a non-retryable failure (bad key fails fast, sleep never runs)", async () => {
      stubModelEnv();
      const sleep = vi.fn(async () => {});
      const callModel = vi.fn(async () => {
        throw new Error("API key not valid. Please pass a valid API key.");
      });

      await expect(
        generateSquads(IMAGES, 16, { callModel, retryDelayMs: 5, sleep }),
      ).rejects.toMatchObject({ code: "MODEL_FAILED" });
      expect(callModel).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it("no second pass after a first-pass success (sleep never runs)", async () => {
      stubModelEnv();
      const sleep = vi.fn(async () => {});
      const callModel = vi.fn(async () => VALID_TEXT);

      const result = await generateSquads(IMAGES, 16, {
        callModel,
        retryDelayMs: 5,
        sleep,
      });

      expect(result.model).toBe("model-a");
      expect(callModel).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it("non-retryable on pass 2 keeps pass-1 failures in the MODEL_FAILED summary", async () => {
      stubModelEnv();
      let calls = 0;
      const callModel = vi.fn(async () => {
        calls += 1;
        if (calls <= 3) throw new Error("503 Service Unavailable");
        throw new Error("401 Unauthorized");
      });

      await expect(
        generateSquads(IMAGES, 16, { callModel, retryDelayMs: 0 }),
      ).rejects.toMatchObject({
        code: "MODEL_FAILED",
        detail: expect.stringContaining(
          "model-a: 503 503 Service Unavailable; model-b: 503 503 Service Unavailable; model-c: 503 503 Service Unavailable; model-a: 401",
        ),
      });
      expect(callModel).toHaveBeenCalledTimes(4);
    });

    it("no second pass after a parse failure on a later model", async () => {
      stubModelEnv();
      const sleep = vi.fn(async () => {});
      const callModel = vi.fn(async (model: string) => {
        if (model === "model-a") throw new Error("429 quota exceeded");
        return "not json at all";
      });

      await expect(
        generateSquads(IMAGES, 16, { callModel, retryDelayMs: 5, sleep }),
      ).rejects.toMatchObject({ code: "PARSE_FAILED" });
      expect(callModel).toHaveBeenCalledTimes(2);
      expect(sleep).not.toHaveBeenCalled();
    });
  });

  it("blank GEMINI_MODEL uses the repo default primary (shared chain parser — check and runtime can't diverge)", async () => {
    vi.stubEnv("GEMINI_MODEL", "");
    vi.stubEnv("GEMINI_MODEL_FALLBACKS", " model-b ");
    vi.stubEnv("GEMINI_API_KEY", "not-a-real-key");
    const callModel = vi.fn(async () => VALID_TEXT);

    const result = await generateSquads(IMAGES, 16, { callModel });

    expect(result.model).toBe("gemini-3.1-flash-lite");
    expect(mockCalls(callModel)[0][0]).toBe("gemini-3.1-flash-lite");
    expect(callModel).toHaveBeenCalledTimes(1);
  });

  it("no API key and no injected callModel → GEMINI_NO_KEY (no network possible)", async () => {
    vi.stubEnv("GEMINI_MODEL", "model-a");
    vi.stubEnv("GEMINI_MODEL_FALLBACKS", "model-b");
    vi.stubEnv("GEMINI_API_KEY", "");

    await expect(generateSquads(IMAGES, 16)).rejects.toMatchObject({
      code: "GEMINI_NO_KEY",
    });
  });
});

describe("parseMatchSquads", () => {
  it("valid on first call → retried false, ONE call, prompt carries team count", async () => {
    stubModelEnv();
    const callModel = vi.fn(async () => VALID_TEXT);

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(false);
    expect(result.squads).toEqual(makeValidSquads());
    expect(callModel).toHaveBeenCalledTimes(1);
    const [, parts] = mockCalls(callModel)[0];
    expect(String(parts[parts.length - 1].text)).toContain("expecting 16 squads");
  });

  it("invalid (duplicate placement) then valid → retried true, corrective note on 2nd call", async () => {
    stubModelEnv();
    const invalidText = JSON.stringify(makeDuplicatePlacementSquads());
    // sequence: 1st call → 15 squads, 2nd call → full valid set
    const callModel = vi.fn(async () => VALID_TEXT);
    callModel.mockImplementationOnce(async () => invalidText);

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(true);
    expect(result.squads).toHaveLength(16);
    expect(validateSquads(result.squads, 16).ok).toBe(true);
    expect(callModel).toHaveBeenCalledTimes(2);
    const [, parts] = mockCalls(callModel)[1];
    const prompt = String(parts[parts.length - 1].text);
    expect(prompt).toContain(
      "Previous extraction failed: BAD_PLACEMENTS: duplicate placement 1",
    );
  });

  it("malformed shape (squad without players) then valid → corrective retry, retried true", async () => {
    stubModelEnv();
    const malformed = makeValidSquads() as unknown as Array<Record<string, unknown>>;
    delete malformed[0]!.players;
    const callModel = vi.fn(async () => VALID_TEXT);
    callModel.mockImplementationOnce(async () => JSON.stringify(malformed));

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(true);
    expect(result.squads).toHaveLength(16);
    expect(callModel).toHaveBeenCalledTimes(2);
    const [, parts] = mockCalls(callModel)[1];
    expect(String(parts[parts.length - 1].text)).toContain(
      "Previous extraction failed: BAD_KILLS:",
    );
  });

  it("validation failure → 2nd reading starts on a different model, note intact", async () => {
    stubModelEnv();
    const invalidText = JSON.stringify(makeDuplicatePlacementSquads());
    const callModel = vi.fn(async (model: string) =>
      model === "model-a" ? invalidText : VALID_TEXT,
    );

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(true);
    expect(result.model).toBe("model-b");
    expect(validateSquads(result.squads, 16).ok).toBe(true);
    expect(callModel).toHaveBeenCalledTimes(2);
    expect(mockCalls(callModel)[0][0]).toBe("model-a");
    expect(mockCalls(callModel)[1][0]).toBe("model-b");
    const [, parts] = mockCalls(callModel)[1];
    expect(String(parts[parts.length - 1].text)).toContain(
      "Previous extraction failed: BAD_PLACEMENTS: duplicate placement 1",
    );
  });

  it("single-model config → corrective retry uses model-a again, still succeeds", async () => {
    stubModelEnv();
    vi.stubEnv("GEMINI_MODEL_FALLBACKS", "");
    const invalidText = JSON.stringify(makeDuplicatePlacementSquads());
    const callModel = vi.fn(async () => VALID_TEXT);
    callModel.mockImplementationOnce(async () => invalidText);

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(true);
    expect(result.model).toBe("model-a");
    expect(result.squads).toHaveLength(16);
    expect(callModel).toHaveBeenCalledTimes(2);
    expect(mockCalls(callModel).map(([model]) => model)).toEqual([
      "model-a",
      "model-a",
    ]);
  });

  it("invalid twice → VALIDATION_FAILED carrying the structural failure, called exactly 2×", async () => {
    stubModelEnv();
    const invalidText = JSON.stringify(makeDuplicatePlacementSquads());
    const callModel = vi.fn(async () => invalidText);

    const error = await parseMatchSquads(IMAGES, 16, { callModel }).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(GeminiError);
    const geminiError = error as GeminiError;
    expect(geminiError.code).toBe("VALIDATION_FAILED");
    expect(geminiError.failure).toEqual({
      code: "BAD_PLACEMENTS",
      detail: "duplicate placement 1",
    });
    expect(callModel).toHaveBeenCalledTimes(2);
  });

  it("warning (lobby kills > 99) → NO retry: retried false, called EXACTLY once, warnings present", async () => {
    stubModelEnv();
    // base total 38; squad 1 contributes 11 → 4 × 20 = 80 gives 107 total
    const squads = makeValidSquads();
    squads[0].players = [player("a", 20), player("b", 20), player("c", 20), player("d", 20)];
    const callModel = vi.fn(async () => JSON.stringify(squads));

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.retried).toBe(false);
    expect(callModel).toHaveBeenCalledTimes(1);
    expect(result.warnings).toEqual([{ code: "LOBBY_KILLS_HIGH", total: 107 }]);
    expect(result.squads).toHaveLength(16);
  });

  it("warnings pass through to the caller", async () => {
    stubModelEnv();
    const squads = makeValidSquads();
    squads[0].players = [player("a", 20), player("b", 20), player("c", 20), player("d", 20)];
    const direct = validateSquads(squads, 16);
    if (!direct.ok) throw new Error("fixture should validate with a warning");
    const callModel = vi.fn(async () => JSON.stringify(squads));

    const result = await parseMatchSquads(IMAGES, 16, { callModel });

    expect(result.warnings).toEqual(direct.warnings);
    expect(result.warnings).toEqual([{ code: "LOBBY_KILLS_HIGH", total: 107 }]);
  });
});

describe("sample fixtures", () => {
  it("SAMPLE_TEAM_NAMES has the 16 seed teams", () => {
    expect(SAMPLE_TEAM_NAMES).toHaveLength(16);
    expect(SAMPLE_TEAM_NAMES).toContain("Straight Forward");
    expect(SAMPLE_TEAM_NAMES).toContain("TF Squad");
    expect(SAMPLE_TEAM_NAMES).toContain("TRB Gaming");
  });

  it.each([0, 1, 2])("match %i: 16 squads, passes V1–V4, lobby kills ≤ 99", (i) => {
    const match = SAMPLE_MATCHES[i];
    expect(match).toHaveLength(16);
    const result = validateSquads(match, 16);
    expect(result.ok).toBe(true);
    const lobbyKills = match.reduce(
      (sum, squad) => sum + squad.players.reduce((s, p) => s + p.kills, 0),
      0,
    );
    expect(lobbyKills).toBeLessThanOrEqual(99);
    expect(lobbyKills).toBeGreaterThanOrEqual(60);
  });

  it("mandated drift strings exist exactly where they should", () => {
    const names = (match: RawSquad[]) =>
      match.flatMap((squad) => squad.players.map((p) => p.name));

    expect(names(SAMPLE_MATCHES[0])).toContain("TF×MAₛOOR");
    expect(names(SAMPLE_MATCHES[1])).toContain("TFxMA_SODOR");
    expect(names(SAMPLE_MATCHES[0])).toContain("Bawa·Qadra");
    expect(names(SAMPLE_MATCHES[1])).toContain("Bawa Qadra");
    expect(names(SAMPLE_MATCHES[2])).toContain("Bawa Qadra");

    expect(names(SAMPLE_MATCHES[0])).not.toContain("FAHEEM");
    expect(names(SAMPLE_MATCHES[1])).not.toContain("FAHEEM");
    expect(names(SAMPLE_MATCHES[2])).toContain("FAHEEM");
    expect(names(SAMPLE_MATCHES[2])).not.toContain("KALEEM");
  });
});

describe("sourceScreenshots attribution (WS2)", () => {
  it("cleanSourceScreenshots keeps 1..imageCount integers, deduped + sorted; drops floats/strings/out-of-range", () => {
    expect(
      cleanSourceScreenshots([3, 1, 3, 0, 4, 2.5, "2", -1, 99, null], 3),
    ).toEqual([1, 3]);
    expect(cleanSourceScreenshots([], 3)).toBeUndefined();
    expect(cleanSourceScreenshots(undefined, 3)).toBeUndefined();
    expect(cleanSourceScreenshots("2", 3)).toBeUndefined();
    expect(cleanSourceScreenshots([0, -2, 1.5], 3)).toBeUndefined();
    // No image count known: only the >=1 integer rule applies.
    expect(cleanSourceScreenshots([5, 2, 2])).toEqual([2, 5]);
  });

  it("validateSquads cleans attribution against the image count and never fails the read over it", () => {
    const squads = makeCleanSquads(4);
    squads[0]!.sourceScreenshots = [2, 1, 2, 99, 0, 1.5] as unknown as number[];
    squads[1]!.sourceScreenshots = [99] as unknown as number[];
    squads[2]!.sourceScreenshots = [] as unknown as number[];

    const result = validateSquads(squads, 4, 2);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.squads[0]?.sourceScreenshots).toEqual([1, 2]);
    expect(result.squads[1]).not.toHaveProperty("sourceScreenshots");
    expect(result.squads[2]).not.toHaveProperty("sourceScreenshots");
    expect(result.squads[3]).not.toHaveProperty("sourceScreenshots");
    // Raw caller output is never mutated by cleaning.
    expect(squads[1]!.sourceScreenshots).toEqual([99]);
  });

  it("string indices from the wire are dropped, not coerced into attribution", () => {
    const squads = makeCleanSquads(2);
    squads[0]!.sourceScreenshots = ["1", "2"] as unknown as number[];
    const result = validateSquads(squads, 2, 2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.squads[0]).not.toHaveProperty("sourceScreenshots");
  });

  it("no indices at all (legacy read) → property absent, warnings unchanged", () => {
    const result = validateSquads(makeCleanSquads(19), 16, 3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.squads.every((s) => !("sourceScreenshots" in s))).toBe(true);
    expect(result.warnings).toEqual([
      { code: "TEAM_COUNT_MISMATCH", extracted: 19, expected: 16 },
    ]);
  });

  it("prompt asks for attribution and forbids inventing numbers; schema offers it as OPTIONAL", () => {
    expect(OCR_PROMPT_TEMPLATE).toContain("sourceScreenshots");
    expect(OCR_PROMPT_TEMPLATE).toContain("Never invent a screenshot number");
    expect(OCR_PROMPT_TEMPLATE).toContain(
      "omit sourceScreenshots entirely when you are unsure",
    );
    const items = RESPONSE_SCHEMA.items.properties as Record<
      string,
      { type?: string }
    >;
    expect(items.sourceScreenshots?.type).toBe("ARRAY");
    expect(RESPONSE_SCHEMA.items.required).not.toContain("sourceScreenshots");
  });

  it("parseMatchSquads bounds attribution by the ACTUAL upload (1 image → only [1] survives)", async () => {
    stubModelEnv();
    const squads = makeCleanSquads(4);
    squads[1]!.sourceScreenshots = [1, 2, 3];
    const callModel = vi.fn(async () => JSON.stringify(squads));

    const result = await parseMatchSquads(IMAGES, 4, { callModel });

    expect(result.squads[1]?.sourceScreenshots).toEqual([1]);
    expect(result.squads[0]).not.toHaveProperty("sourceScreenshots");
  });
});
