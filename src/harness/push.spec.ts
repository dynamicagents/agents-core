import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { LifecycleJobContext, LifecycleJobs } from "../alarm/index.js";
import type { HarnessAddress, HarnessEvent } from "../contract/harness.js";
import type { TestEnv } from "../../test/worker.js";
import {
  SESSION_PUSH_RETRY,
  SessionEventOutbox,
  pushSessionEvents,
  sessionRunsOn
} from "./push.js";
import type { SessionRuns } from "./session-runs.js";

/**
 * A session's events pushed from a plain Durable Object: to each run's own
 * `reportTo`, in order, and retried by a lifecycle job until they land.
 */

const testEnv = env as unknown as TestEnv;

/** A run ledger over a fresh plain object's SQLite. */
async function withRuns<R>(fn: (runs: SessionRuns) => Promise<R>): Promise<R> {
  const ns = (env as unknown as Record<string, DurableObjectNamespace>)
    .PLAIN_SCHEDULED!;
  const stub = ns.get(ns.idFromName(`push:${crypto.randomUUID()}`));
  return runInDurableObject(stub, (_instance, state) =>
    fn(sessionRunsOn(state.storage))
  );
}

const agent = (): HarnessAddress => ({
  binding: "TEST_AGENT",
  name: `push:${crypto.randomUUID()}`
});

/** A run started for `reportTo`, with one note per key. */
function noted(runs: SessionRuns, reportTo: HarnessAddress, ...keys: string[]) {
  const operationId = crypto.randomUUID();
  const runId = runs.accept({
    operationId,
    text: "go",
    metadata: { taskId: operationId },
    reportTo
  })!;
  runs.takeTurn(runId);
  for (const key of keys) note(runs, runId, key);
  return runId;
}

function note(runs: SessionRuns, runId: string, key: string) {
  runs.note(runId, { key, label: "Spec", text: key, at: Date.now() });
}

async function notesAt(address: HarnessAddress): Promise<string[]> {
  const stub = testEnv.TEST_AGENT.get(
    testEnv.TEST_AGENT.idFromName(address.name)
  );
  return (await stub.debugPushedNotes()).map((n) => n.key);
}

/** The jobs a host would run, recorded rather than run. */
function recordedJobs() {
  const pushed: { id: string; time: number; failures: number }[] = [];
  const jobs = {
    push: async (job: { id: string; time: number; payload?: unknown }) => {
      pushed.push({
        id: job.id,
        time: job.time,
        failures: (job.payload as { failures: number }).failures
      });
      return job;
    }
  } as unknown as LifecycleJobs;
  return { jobs, pushed };
}

const due = (failures: number) =>
  ({
    job: { payload: { failures } },
    attempt: 1
  }) as unknown as LifecycleJobContext;

describe("a session's events", () => {
  it("reach each run's reportTo in order, and are sent once", async () => {
    const a = agent();
    const b = agent();
    await withRuns(async (runs) => {
      const runA = noted(runs, a, "a1", "a2");
      expect(runs.endTurn(runA, 1, "done")).toBe("done");
      noted(runs, b, "b1");
      await pushSessionEvents({ runs, env: testEnv, session: "s" });
      expect(runs.unsent(100)).toEqual([]);
      // Nothing is owed, so nothing goes again.
      await pushSessionEvents({ runs, env: testEnv, session: "s" });
    });
    expect(await notesAt(a)).toEqual(["a1", "a2"]);
    expect(await notesAt(b)).toEqual(["b1"]);
  });

  it("stay unsent when a push fails, with the retry queued before it", async () => {
    await withRuns(async (runs) => {
      noted(runs, { binding: "NOT_BOUND", name: "x" }, "n1");
      await expect(
        pushSessionEvents({ runs, env: testEnv, session: "s" })
      ).rejects.toThrow(/no binding NOT_BOUND/);
      expect(runs.unsent(100)).toHaveLength(2);

      const { jobs, pushed } = recordedJobs();
      const outbox = new SessionEventOutbox({
        runs,
        env: testEnv,
        session: () => "s",
        jobs
      });
      const before = Date.now();
      await outbox.owe();
      expect(pushed).toEqual([
        { id: "session:push", time: expect.any(Number), failures: 0 }
      ]);
      expect(pushed[0]!.time).toBeGreaterThanOrEqual(
        before + SESSION_PUSH_RETRY.baseDelayMs
      );

      await outbox.run(due(0));
      expect(pushed.at(-1)).toMatchObject({ id: "session:push", failures: 1 });
      expect(pushed.at(-1)!.time).toBeGreaterThanOrEqual(
        before + SESSION_PUSH_RETRY.baseDelayMs * 2
      );

      // The last attempt gives up, until the next event is owed.
      const queued = pushed.length;
      await outbox.run(due(SESSION_PUSH_RETRY.maxAttempts - 1));
      expect(pushed).toHaveLength(queued);
      expect(runs.unsent(100)).toHaveLength(2);
    });
  });

  it("owed while a push is in flight, go after it without waiting on it", async () => {
    await withRuns(async (runs) => {
      const reportTo = { binding: "CALLS_BACK", name: "r" };
      const runId = noted(runs, reportTo, "n1");
      const received: string[][] = [];
      // A receiver that, taking the first batch, records another event and
      // owes it, as a step agent does when it stops a failed job's other run:
      // its call reaches the session while the session's push waits on it.
      const receiver = {
        __unsafe_ensureInitialized: async () => {},
        harnessEvents: async (_session: string, events: HarnessEvent[]) => {
          received.push(
            events.map((e) => (e.type === "note" ? e.key : e.type))
          );
          if (received.length > 1) return;
          note(runs, runId, "n2");
          await outbox.owe();
        }
      };
      const outbox = new SessionEventOutbox({
        runs,
        env: { CALLS_BACK: { idFromName: String, get: () => receiver } },
        session: () => "s",
        jobs: recordedJobs().jobs
      });
      await outbox.owe();
      expect(received).toEqual([["run-start", "n1"], ["n2"]]);
      expect(runs.unsent(100)).toEqual([]);
    });
  });

  it("carry a held ask once it is due, from a job set for then", async () => {
    await withRuns(async (runs) => {
      const received: string[][] = [];
      const receiver = {
        __unsafe_ensureInitialized: async () => {},
        harnessEvents: async (_session: string, events: HarnessEvent[]) => {
          received.push(events.map((e) => e.type));
        }
      };
      const runId = noted(runs, { binding: "HEARS", name: "r" });
      const { jobs, pushed } = recordedJobs();
      const outbox = new SessionEventOutbox({
        runs,
        env: { HEARS: { idFromName: String, get: () => receiver } },
        session: () => "s",
        jobs
      });
      runs.ask(runId, "call-1", { questions: [{ question: "Which one?" }] });
      await outbox.owe();
      expect(received).toEqual([["run-start"]]);
      // Under an id of its own: the retry's would replace it.
      const held = { id: "session:push:held", time: runs.heldUntil() };
      expect(pushed.at(-1)).toMatchObject(held);
      // Set once, however much the turn says meanwhile.
      note(runs, runId, "n1");
      await outbox.owe();
      expect(pushed.filter((j) => j.id === held.id)).toHaveLength(1);

      vi.useFakeTimers({ now: held.time!, toFake: ["Date"] });
      try {
        await outbox.run(due(0));
      } finally {
        vi.useRealTimers();
      }
      expect(received).toEqual([["run-start"], ["note"], ["ask"]]);
    });
  });

  it("are retried until the session has a name, then pushed", async () => {
    const a = agent();
    await withRuns(async (runs) => {
      noted(runs, a, "n1");
      const { jobs, pushed } = recordedJobs();
      const named: { session?: string } = {};
      const outbox = new SessionEventOutbox({
        runs,
        env: testEnv,
        session: () => named.session,
        jobs
      });
      await outbox.run(due(0));
      expect(runs.unsent(100)).toHaveLength(2);
      expect(pushed).toEqual([
        { id: "session:push", time: expect.any(Number), failures: 1 }
      ]);

      named.session = "s";
      await outbox.run(due(1));
      expect(runs.unsent(100)).toEqual([]);
      expect(pushed).toHaveLength(1);
    });
    expect(await notesAt(a)).toEqual(["n1"]);
  });
});
