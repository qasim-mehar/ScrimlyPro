import { describe, expect, it } from "vitest";

import {
  backoffMs,
  createOcrQueue,
  OcrQueue,
  pacificDayKey,
  parsePerModel,
  QueueBusyError,
  type JobExecution,
} from "@/lib/gemini/queue";

/**
 * Phase B's load / storm suite. EVERY wait is a fake-clock advance: no real
 * network, no wall-clock sleeps. The transport records (model, jobId) pairs
 * and advances the fake clock to simulate latency.
 */

const WINDOW_MS = 60_000;
const VALID_TEXT = JSON.stringify([
  { placement: 1, players: [{ name: "SECRET_PLAYER_NAME", kills: 1 }] },
]);

class FakeClock {
  readonly t0 = 1_800_000_000_000; // fixed start (2027-01-15 UTC)
  t = this.t0;
  now = (): number => this.t;
  advance = (ms: number): void => {
    this.t += ms;
  };
  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
    await Promise.resolve();
  };
}

function doneExecution(): JobExecution {
  return {
    state: "done",
    body: { ok: true, matchId: "m1" },
    logOutcome: "persisted",
    squads: 1,
    retried: false,
  };
}

function linesOf(raw: string[]): Array<Record<string, unknown>> {
  return raw.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("queue helpers", () => {
  it("Pacific day key is DST-safe (crosses the 2026-03-08 spring-forward)", () => {
    // 2026-03-08T09:59Z = 01:59 PST; 10:01Z = 03:01 PDT — same day.
    expect(pacificDayKey(Date.parse("2026-03-08T09:59:00Z"))).toBe("2026-03-08");
    expect(pacificDayKey(Date.parse("2026-03-08T10:01:00Z"))).toBe("2026-03-08");
    // Pacific midnight (00:00 PDT) is 07:00Z the next day.
    expect(pacificDayKey(Date.parse("2026-03-09T06:59:00Z"))).toBe("2026-03-08");
    expect(pacificDayKey(Date.parse("2026-03-09T07:01:00Z"))).toBe("2026-03-09");
    // Fall back: 2026-11-01T09:00Z = 02:00 PDT / 01:00 PST, still 11-01.
    expect(pacificDayKey(Date.parse("2026-11-01T09:00:00Z"))).toBe("2026-11-01");
  });

  it("parsePerModel: single value fans out, list maps positionally", () => {
    expect(parsePerModel(undefined, 12, ["a", "b"])).toEqual([12, 12]);
    expect(parsePerModel("9", 12, ["a", "b"])).toEqual([9, 9]);
    expect(parsePerModel("9,4", 12, ["a", "b"])).toEqual([9, 4]);
    expect(parsePerModel("bad", 12, ["a", "b"])).toEqual([12, 12]);
  });

  it("backoff: Retry-After wins; missing header is capped full jitter", () => {
    expect(backoffMs(new Error("429 Retry-After: 7"), 1)).toBe(7000);
    expect(backoffMs(new Error("503 RESOURCE_EXHAUSTED"), 1, () => 0.5)).toBe(1000);
    expect(backoffMs(new Error("503 RESOURCE_EXHAUSTED"), 5, () => 0.5)).toBe(15_000);
    expect(backoffMs(new Error("503 RESOURCE_EXHAUSTED"), 99, () => 1)).toBe(30_000);
  });
});

describe("30-at-once storm (B2 pacing + workers + scaled budget)", () => {
  it("drains all 30 jobs, never exceeds RPM or worker concurrency, inside the derived bound", async () => {
    const clock = new FakeClock();
    const dispatchTimes: number[] = [];
    const rawLines: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: (line) => rawLines.push(line),
      transport: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        dispatchTimes.push(clock.now());
        clock.advance(50); // fake 50ms provider latency
        await Promise.resolve();
        inFlight -= 1;
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        await ctx.callModel("model-a", [{ text: ctx.jobId }]);
        return doneExecution();
      },
      workers: 6,
      rpm: [12, 12],
      rpd: [500, 500],
      models: ["model-a", "model-b"],
    });

    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      ids.push(
        queue.enqueue({
          userId: `user-${i % 5}`,
          orgId: "org-1",
          payload: { name: "SECRET_PLAYER_NAME" },
          imageBytes: 1024,
        }).jobId,
      );
    }
    await Promise.all(ids.map((id) => queue.whenSettled(id)));

    expect(dispatchTimes).toHaveLength(30);
    expect(ids.every((id) => queue.status(id, `user-${0}`).state === "done" || queue.status(id, `user-${1}`).state === "done" || queue.status(id, `user-${2}`).state === "done" || queue.status(id, `user-${3}`).state === "done" || queue.status(id, `user-${4}`).state === "done")).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(6);

    // Sliding-window invariant: at any dispatch, ≤ 12 calls in the prior 60s.
    for (const t of dispatchTimes) {
      const inWindow = dispatchTimes.filter((other) => other > t - WINDOW_MS && other <= t);
      expect(inWindow.length).toBeLessThanOrEqual(12);
    }

    // Derived budget: ceil(30 calls / 12-per-minute-per-model) windows. The
    // final job must settle inside that bound (+ the 50ms simulated latency).
    const expectedBound = WINDOW_MS * Math.ceil(30 / 12) + 30 * 50;
    const lastDispatchRelative = Math.max(...dispatchTimes) - clock.t0;
    expect(lastDispatchRelative).toBeLessThanOrEqual(expectedBound);
    expect(clock.now() - clock.t0).toBeLessThanOrEqual(expectedBound);

    // Log contract: 30 call lines + 30 job lines, no image data / names.
    const lines = linesOf(rawLines);
    expect(lines.filter((l) => l.kind === "ocr_call")).toHaveLength(30);
    expect(lines.filter((l) => l.kind === "ocr_job")).toHaveLength(30);
    expect(rawLines.join("\n")).not.toContain("SECRET_PLAYER_NAME");
    queue.dispose();
  });
});

describe("429 storm (B5 backoff + Phase A spill)", () => {
  it("sleeps via the fake clock, spills to the other model, bounds attempts", async () => {
    const clock = new FakeClock();
    const seen: Array<{ model: string; jobId: string }> = [];
    let aFailuresRemaining = 3;

    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      transport: async (model, parts) => {
        seen.push({ model, jobId: String((parts[0] as { text: string }).text) });
        if (model === "model-a" && aFailuresRemaining-- > 0) {
          throw new Error("429 RESOURCE_EXHAUSTED Retry-After: 1");
        }
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        // Phase A chain semantics: a retryable failure walks to model-b.
        try {
          await ctx.callModel("model-a", [{ text: ctx.jobId }]);
        } catch {
          await ctx.callModel("model-b", [{ text: ctx.jobId }]);
        }
        return doneExecution();
      },
      workers: 1,
      rpm: [100, 100],
      models: ["model-a", "model-b"],
    });

    const ids = Array.from({ length: 4 }, () =>
      queue.enqueue({ userId: "u1", orgId: "org", payload: null, imageBytes: 10 }).jobId,
    );
    await Promise.all(ids.map((id) => queue.whenSettled(id)));

    // Three jobs spill a→b after a 429; the fourth succeeds on a directly.
    expect(seen).toHaveLength(7);
    expect(seen.slice(0, 6).map((s) => s.model)).toEqual([
      "model-a", "model-b", "model-a", "model-b", "model-a", "model-b",
    ]);
    expect(seen[6]!.model).toBe("model-a");
    // Three Retry-After: 1s sleeps advanced the fake clock — no busy-loop,
    // and at most two provider attempts per job.
    expect(clock.now() - clock.t0).toBeGreaterThanOrEqual(3000);
    expect(new Set(seen.map((s) => s.jobId)).size).toBe(4);
    expect(ids.every((id) => queue.status(id, "u1").state === "done")).toBe(true);
    queue.dispose();
  });

  it("missing Retry-After uses bounded jitter and never loops forever", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      random: () => 0, // full jitter floor ⇒ 0ms backoff (still one sleep)
      transport: async () => {
        calls += 1;
        throw new Error("503 Service Unavailable");
      },
      execute: async (ctx) => {
        await ctx.callModel("model-a", []);
        return doneExecution();
      },
      workers: 1,
      rpm: [100, 100],
      timeoutMs: 100_000,
      models: ["model-a", "model-b"],
    });
    const { jobId } = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(jobId);
    expect(calls).toBe(1);
    queue.dispose();
  });
});

describe("daily odometer (B3)", () => {
  it("at-cap model gets zero dispatches until the Pacific day resets", async () => {
    const clock = new FakeClock();
    clock.t = Date.parse("2026-03-08T09:00:00Z"); // 01:00 PST on 03-08
    const seen: string[] = [];

    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      transport: async (model) => {
        seen.push(model);
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        try {
          await ctx.callModel("model-a", []);
        } catch {
          await ctx.callModel("model-b", []);
        }
        return doneExecution();
      },
      workers: 1,
      rpm: [1000, 1000],
      rpd: [2, 100],
      models: ["model-a", "model-b"],
    });

    for (let i = 0; i < 2; i++) {
      const { jobId } = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
      await queue.whenSettled(jobId);
    }
    expect(seen).toEqual(["model-a", "model-a"]);

    // Third job: model-a is at cap ⇒ declined with zero provider calls.
    const third = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(third.jobId);
    expect(seen).toEqual(["model-a", "model-a", "model-b"]);

    // Cross Pacific midnight (07:00Z = 00:00 PDT on 03-09) ⇒ reset.
    clock.t = Date.parse("2026-03-09T07:30:00Z");
    const fourth = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(fourth.jobId);
    expect(seen[3]).toBe("model-a");
    queue.dispose();
  });

  it("near-cap prefers the other model", async () => {
    const clock = new FakeClock();
    const seen: string[] = [];
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      transport: async (model) => {
        seen.push(model);
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        try {
          await ctx.callModel("model-a", []);
        } catch {
          await ctx.callModel("model-b", []);
        }
        return doneExecution();
      },
      workers: 1,
      rpm: [1000, 1000],
      rpd: [20, 20], // near cap at 19
      models: ["model-a", "model-b"],
    });

    // Fill 19 dispatches on model-a (below near-cap).
    for (let i = 0; i < 19; i++) {
      const { jobId } = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
      await queue.whenSettled(jobId);
    }
    expect(seen.filter((m) => m === "model-a")).toHaveLength(19);

    const next = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(next.jobId);
    expect(seen[19]).toBe("model-b"); // a was near cap ⇒ b preferred
    queue.dispose();
  });
});

describe("fairness (B4)", () => {
  it("round-robins users so a batch of 8 cannot starve a single job", async () => {
    const clock = new FakeClock();
    const served: string[] = [];
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      transport: async (_model, parts) => {
        served.push(String((parts[0] as { text: string }).text));
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        await ctx.callModel("model-a", [{ text: ctx.jobId }]);
        return doneExecution();
      },
      workers: 1,
      rpm: [1000, 1000],
      models: ["model-a", "model-b"],
    });

    const many = Array.from({ length: 8 }, () =>
      queue.enqueue({ userId: "user-1", orgId: "o", payload: null, imageBytes: 1 }).jobId,
    );
    const single = queue.enqueue({ userId: "user-2", orgId: "o", payload: null, imageBytes: 1 }).jobId;
    await Promise.all([...many, single].map((id) => queue.whenSettled(id)));

    expect(served[0]).toBe(many[0]);
    expect(served[1]).toBe(single); // served in the FIRST round, not after 8
    expect(served.slice(2)).toEqual(many.slice(1));
    queue.dispose();
  });
});

describe("registry lifecycle (B7 / memory / caps)", () => {
  it("unknown jobId after a restart is lost", async () => {
    const clock = new FakeClock();
    const make = (): OcrQueue =>
      createOcrQueue({
        now: clock.now,
        sleep: clock.sleep,
        log: () => {},
        transport: async () => VALID_TEXT,
        execute: async () => doneExecution(),
        workers: 1,
      });
    const first = make();
    const { jobId } = first.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await first.whenSettled(jobId);
    first.dispose();

    const restarted = make();
    expect(restarted.status(jobId, "u")).toEqual({ state: "lost" });
    restarted.dispose();
  });

  it("foreign user cannot read a job (indistinguishable from lost)", async () => {
    const clock = new FakeClock();
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      transport: async () => VALID_TEXT,
      execute: async () => doneExecution(),
      workers: 1,
    });
    const { jobId } = queue.enqueue({ userId: "owner", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(jobId);
    expect(queue.status(jobId, "owner").state).toBe("done");
    expect(queue.status(jobId, "attacker")).toEqual({ state: "lost" });
    queue.dispose();
  });

  it("enqueue past the job/byte cap throws QueueBusyError", async () => {
    const clock = new FakeClock();
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      transport: async () => VALID_TEXT,
      execute: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        return doneExecution();
      },
      workers: 1,
      maxJobs: 2,
      maxQueuedBytes: 1000,
    });
    const a = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 10 });
    const b = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 10 });
    expect(() =>
      queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 10 }),
    ).toThrow(QueueBusyError);
    expect(() =>
      queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 2000 }),
    ).toThrow(QueueBusyError);
    await Promise.all([queue.whenSettled(a.jobId), queue.whenSettled(b.jobId)]);
    // References and bytes are released when jobs settle.
    expect(queue.hasPayload(a.jobId)).toBe(false);
    expect(queue.trackedBytes).toBe(0);
    expect(queue.activeJobs).toBe(0);
    queue.dispose();
  });
});

describe("deadline (B12)", () => {
  it("fails at the deadline with zero provider calls and a reason-tagged log line", async () => {
    const clock = new FakeClock();
    const rawLines: string[] = [];
    let calls = 0;
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: (line) => rawLines.push(line),
      transport: async () => {
        calls += 1;
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        // Simulate two hung models eating the whole budget before dispatch.
        clock.advance(200_000);
        try {
          await ctx.callModel("model-a", []);
        } catch {
          try {
            await ctx.callModel("model-b", []);
          } catch {
            return {
              state: "failed" as const,
              body: { ok: false, error: { code: "MODEL_FAILED", message: "all models unavailable" } },
              error: { code: "MODEL_FAILED", message: "all models unavailable" },
              logOutcome: "error" as const,
              squads: null,
              retried: false,
            };
          }
        }
        return doneExecution();
      },
      workers: 1,
      timeoutMs: 180_000,
    });
    const { jobId } = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(jobId);

    expect(calls).toBe(0); // no provider call after the budget is gone
    expect(queue.status(jobId, "u").state).toBe("failed");
    const jobLines = linesOf(rawLines).filter((l) => l.kind === "ocr_job");
    expect(jobLines).toHaveLength(1);
    expect(jobLines[0]!.reason).toBe("job_deadline");
    expect(Object.keys(jobLines[0]!).sort()).toEqual(
      ["jobId", "kind", "orgId", "outcome", "reason", "retried", "squads", "ts", "userId", "v"].sort(),
    );
    queue.dispose();
  });
});

describe("QA regressions", () => {
  it("daily cap is not crossed by workers waking from the RPM window (QA M1)", async () => {
    const clock = new FakeClock();
    const seen: string[] = [];
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      transport: async (model) => {
        seen.push(model);
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        try {
          await ctx.callModel("model-a", []);
        } catch {
          await ctx.callModel("model-b", []);
        }
        return doneExecution();
      },
      workers: 3,
      rpm: [1, 100],
      rpd: [1, 100],
      models: ["model-a", "model-b"],
    });

    const ids = Array.from({ length: 3 }, () =>
      queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 }).jobId,
    );
    await Promise.all(ids.map((id) => queue.whenSettled(id)));

    // Exactly ONE dispatch to the at-cap model, even though three workers
    // passed the gate before the RPM window forced them to sleep.
    expect(seen.filter((m) => m === "model-a")).toHaveLength(1);
    expect(seen.filter((m) => m === "model-b")).toHaveLength(2);
    queue.dispose();
  });

  it("queueWaitMs is latched at first dispatch, not inflated by backoff (QA m3)", async () => {
    const clock = new FakeClock();
    const rawLines: string[] = [];
    let aFailed = false;
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: (line) => rawLines.push(line),
      transport: async (model) => {
        if (model === "model-a" && !aFailed) {
          aFailed = true;
          throw new Error("429 RESOURCE_EXHAUSTED Retry-After: 1");
        }
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        try {
          await ctx.callModel("model-a", []);
        } catch {
          await ctx.callModel("model-b", []);
        }
        return doneExecution();
      },
      workers: 1,
      rpm: [100, 100],
      models: ["model-a", "model-b"],
    });
    const { jobId } = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(jobId);
    const waits = linesOf(rawLines)
      .filter((l) => l.kind === "ocr_call")
      .map((l) => l.queueWaitMs);
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBe(waits[1]); // backoff is not "queue wait"
    queue.dispose();
  });

  it("no GEMINI_NO_KEY failure emits no ocr_call line (QA m6)", async () => {
    const clock = new FakeClock();
    const rawLines: string[] = [];
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: (line) => rawLines.push(line),
      transport: async () => {
        throw Object.assign(new Error("no key"), { code: "GEMINI_NO_KEY" });
      },
      execute: async (ctx) => {
        await ctx.callModel("model-a", []);
        return doneExecution();
      },
      workers: 1,
    });
    const { jobId } = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(jobId);
    expect(linesOf(rawLines).filter((l) => l.kind === "ocr_call")).toHaveLength(0);
    expect(linesOf(rawLines).filter((l) => l.kind === "ocr_job")).toHaveLength(1);
    queue.dispose();
  });

  it("backoff is clamped to the remaining job budget (QA m2)", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: () => {},
      transport: async () => {
        calls += 1;
        throw new Error("429 RESOURCE_EXHAUSTED Retry-After: 100");
      },
      execute: async (ctx) => {
        try {
          await ctx.callModel("model-a", []);
        } catch {
          try {
            await ctx.callModel("model-b", []);
          } catch {
            return {
              state: "failed" as const,
              body: { ok: false, error: { code: "MODEL_FAILED" } },
              error: { code: "MODEL_FAILED" },
              logOutcome: "error" as const,
              squads: null,
              retried: false,
            };
          }
        }
        return doneExecution();
      },
      workers: 1,
      timeoutMs: 1000,
      rpm: [100, 100],
      models: ["model-a", "model-b"],
    });
    const { jobId } = queue.enqueue({ userId: "u", orgId: "o", payload: null, imageBytes: 1 });
    await queue.whenSettled(jobId);
    expect(calls).toBe(1); // no provider call after the deadline
    expect(clock.now() - clock.t0).toBeLessThanOrEqual(1000);
    queue.dispose();
  });
});

describe("log contract (B10)", () => {
  it("emits exactly the specified fields for ocr_call and ocr_job", async () => {
    const clock = new FakeClock();
    const rawLines: string[] = [];
    const queue = createOcrQueue({
      now: clock.now,
      sleep: clock.sleep,
      log: (line) => rawLines.push(line),
      transport: async (_model, _parts, sink) => {
        sink({ tokensIn: 11, tokensOut: 7 });
        return VALID_TEXT;
      },
      execute: async (ctx) => {
        await ctx.callModel("model-a", []);
        return doneExecution();
      },
      workers: 1,
    });
    const { jobId } = queue.enqueue({
      userId: "user-id",
      orgId: "org-id",
      payload: { name: "SECRET_PLAYER_NAME" },
      imageBytes: 1,
    });
    await queue.whenSettled(jobId);

    const lines = linesOf(rawLines);
    const call = lines.find((l) => l.kind === "ocr_call")!;
    const job = lines.find((l) => l.kind === "ocr_job")!;
    expect(Object.keys(call).sort()).toEqual(
      [
        "attempt", "jobId", "kind", "latencyMs", "model", "orgId", "outcome",
        "queueWaitMs", "retried", "tokensIn", "tokensOut", "ts", "userId", "v",
      ].sort(),
    );
    expect(call.tokensIn).toBe(11);
    expect(call.tokensOut).toBe(7);
    expect(call.outcome).toBe("ok");
    expect(Object.keys(job).sort()).toEqual(
      ["jobId", "kind", "orgId", "outcome", "retried", "squads", "ts", "userId", "v"].sort(),
    );
    expect(rawLines.join("\n")).not.toContain("SECRET_PLAYER_NAME");
    queue.dispose();
  });
});
