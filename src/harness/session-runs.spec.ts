import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { RUN_ABORTED, type HarnessEvent } from "../contract/harness.js";
import type { TestEnv } from "../../test/worker.js";
import { TASK_RETENTION_MS } from "../ledger.js";
import { sqlOf } from "../storage/index.js";
import { sessionRunsOn } from "./push.js";
import { ASK_HOLD_MS, type SessionRuns } from "./session-runs.js";

/**
 * The run ledger's guarded writes, one invariant each. Every one reaches a step
 * agent as a wrong or a missing event if it regresses.
 */

const testEnv = env as unknown as TestEnv;

/** A run ledger over a fresh object's SQLite. */
async function withRuns<R>(fn: (runs: SessionRuns) => R): Promise<R> {
  const stub = testEnv.SCRIPTED_SESSION.getByName(
    `runs:${crypto.randomUUID()}`
  );
  return runInDurableObject(stub, (_instance, state) =>
    fn(sessionRunsOn(state.storage))
  );
}

const REPORT_TO = { binding: "TEST_AGENT", name: "k" };

function accept(runs: SessionRuns, operationId: string, text = operationId) {
  return runs.accept({
    operationId,
    text,
    metadata: { taskId: operationId },
    reportTo: REPORT_TO
  });
}

/** Every event, without its number, for comparing bodies. */
function bodies(runs: SessionRuns) {
  return runs.events(0, 100).map(({ seq: _seq, ...body }) => body);
}

describe("an input", () => {
  it("is accepted once: an idle session starts a run with it, a busy one takes it into the inbox", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      expect(run1).toMatch(/^run:/);
      expect(accept(runs, "a")).toBeNull();
      expect(runs.isRunning(run1)).toBe(true);
      expect(accept(runs, "b")).toBe(run1);
      expect(runs.hasQueued(run1)).toBe(true);
    });
  });

  it("is taken in by the next turn in arrival order, and by no other turn", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      expect(runs.takeTurn(run1)?.ops.map((o) => o.operationId)).toEqual(["a"]);
      // One turn at a time.
      accept(runs, "b");
      accept(runs, "c");
      expect(runs.takeTurn(run1)).toBeNull();
      expect(runs.queued(run1).map((o) => o.operationId)).toEqual(["b", "c"]);
      expect(runs.endTurn(run1, 1, "first")).toBe("next");
      const second = runs.takeTurn(run1);
      expect(second?.turn).toBe(2);
      expect(second?.ops.map((o) => o.operationId)).toEqual(["b", "c"]);
      // A turn submitted again is the same turn.
      expect(runs.turnOps(run1, 2).map((o) => o.operationId)).toEqual([
        "b",
        "c"
      ]);
      expect(runs.hasQueued(run1)).toBe(false);
      expect(runs.queued(run1)).toEqual([]);
      expect(bodies(runs)).toEqual([
        { type: "run-start", runId: run1, operations: ["a"] },
        // A turn that is not the last says its reply now.
        { type: "text", runId: run1, text: "first" },
        { type: "fold", runId: run1, operationId: "b" },
        { type: "fold", runId: run1, operationId: "c" }
      ]);
    });
  });

  it("starts a turn alone when the harness names it, and folds into the open turn once", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      accept(runs, "b");
      expect(runs.takeTurn(run1, ["a"])?.ops.map((o) => o.operationId)).toEqual(
        ["a"]
      );
      expect(runs.op("b")?.state).toBe("queued");

      expect(runs.foldIn(run1, "b")).toBe(true);
      expect(runs.op("b")).toMatchObject({ state: "folded", turn: 1 });
      expect(runs.foldIn(run1, "b")).toBe(false);

      accept(runs, "c");
      expect(runs.endTurn(run1, 1, "")).toBe("next");
      // No turn is open, so it waits for the next one.
      expect(runs.foldIn(run1, "c")).toBe(false);
      expect(runs.takeTurn(run1, ["c"])?.turn).toBe(2);
      expect(runs.endTurn(run1, 2, "all")).toBe("done");
      expect(bodies(runs)).toEqual([
        { type: "run-start", runId: run1, operations: ["a"] },
        { type: "fold", runId: run1, operationId: "b" },
        { type: "fold", runId: run1, operationId: "c" },
        {
          type: "run-end",
          runId: run1,
          operations: ["a", "b", "c"],
          withdrawn: [],
          outcome: { status: "done", text: "all" }
        }
      ]);
    });
  });

  it("waits for the next run while this one is ending, and is withdrawn if that run is stopped", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      runs.beginEnd(run1, { status: "unanswered", reason: RUN_ABORTED });
      const run2 = accept(runs, "b")!;
      expect(run2).not.toBe(run1);
      expect(accept(runs, "c")).toBe(run2);
      expect(runs.run(run2)?.state).toBe("queued");
      // Nothing starts beside a run still stopping.
      expect(runs.startQueued()).toBeNull();

      runs.beginEnd(run2, { status: "unanswered", reason: RUN_ABORTED });
      expect(runs.run(run2)?.state).toBe("ended");
      expect(bodies(runs).at(-1)).toEqual({
        type: "run-end",
        runId: run2,
        operations: [],
        withdrawn: ["b", "c"],
        outcome: { status: "unanswered", reason: RUN_ABORTED }
      });
    });
  });
});

describe("an operation aborted before it arrives", () => {
  it("is refused when it does, and one already received is the abort's to stop", async () => {
    await withRuns((runs) => {
      runs.refuse("late");
      expect(accept(runs, "late")).toBeNull();
      expect(runs.busy()).toBeNull();
      expect(runs.events(0, 100)).toEqual([]);

      const run1 = accept(runs, "a")!;
      runs.refuse("a");
      expect(runs.op("a")?.runId).toBe(run1);
      expect(runs.isRunning(run1)).toBe(true);
    });
  });
});

describe("a run", () => {
  it("is stalled while input waits and no turn is open, until a turn takes it", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      expect(runs.stalled()).toEqual([run1]);
      runs.takeTurn(run1);
      accept(runs, "b");
      expect(runs.stalled()).toEqual([]);
      expect(runs.endTurn(run1, 1, "first")).toBe("next");
      // Cut here, the next turn is owed and nothing else would take it.
      expect(runs.stalled()).toEqual([run1]);
      runs.takeTurn(run1);
      expect(runs.stalled()).toEqual([]);
    });
  });

  it("is named afresh after the sweep, never by a swept run's id", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      expect(runs.endTurn(run1, 1, "done")).toBe("done");
      runs.markSent(runs.unsent(100).map((o) => o.event.seq));
      runs.sweep(Date.now() + TASK_RETENTION_MS);
      expect(runs.run(run1)).toBeNull();
      expect(accept(runs, "b")).not.toBe(run1);
    });
  });

  it("ends done only on a turn that leaves no input and no detached run", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      runs.addWork({
        workId: "detached:w1",
        runId: run1,
        taskId: "a",
        kind: "detached",
        name: "C"
      });
      expect(runs.endTurn(run1, 1, "started it")).toBe("wait");
      // A status heard twice changes nothing.
      expect(runs.endTurn(run1, 1, "started it")).toBeNull();
      expect(runs.isRunning(run1)).toBe(true);

      expect(
        runs.landResult("detached:w1", { id: "finish:w1", text: "result" })
      ).toBe(true);
      expect(
        runs.landResult("detached:w1", { id: "finish:w1", text: "result" })
      ).toBe(false);
      expect(runs.op("finish:w1")?.metadata).toEqual({ taskId: "a" });
      const turn = runs.takeTurn(run1);
      expect(turn?.ops.map((o) => o.internal)).toEqual([true]);
      expect(runs.endTurn(run1, 2, "all done")).toBe("done");
      expect(runs.run(run1)?.state).toBe("ended");
      // A detached result is the run's own: never reported as an input.
      expect(bodies(runs)).toEqual([
        { type: "run-start", runId: run1, operations: ["a"] },
        { type: "text", runId: run1, text: "started it" },
        {
          type: "run-end",
          runId: run1,
          operations: ["a"],
          withdrawn: [],
          outcome: { status: "done", text: "all done" }
        }
      ]);
      expect(runs.busy()).toBeNull();
    });
  });

  it("stops once, and ends only when its work has stopped", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      expect(
        runs.beginEnd(run1, { status: "unanswered", reason: RUN_ABORTED })
      ).toBe(true);
      expect(
        runs.beginEnd(run1, { status: "unanswered", reason: "later" })
      ).toBe(false);
      expect(runs.ending()).toEqual([run1]);
      expect(runs.isRunning(run1)).toBe(false);
      // A result landing on a run that is stopping is not taken in.
      runs.addWork({
        workId: "detached:w1",
        runId: run1,
        taskId: "a",
        kind: "detached",
        name: "C"
      });
      expect(
        runs.landResult("detached:w1", { id: "finish:w1", text: "late" })
      ).toBe(false);
      expect(bodies(runs).map((e) => e.type)).toEqual(["run-start"]);

      expect(runs.finishEnd(run1)).toBe(true);
      expect(runs.finishEnd(run1)).toBe(false);
      expect(bodies(runs).at(-1)).toEqual({
        type: "run-end",
        runId: run1,
        operations: ["a"],
        withdrawn: [],
        outcome: { status: "unanswered", reason: RUN_ABORTED }
      });
    });
  });
});

describe("a note", () => {
  it("is recorded once the run has started, and once per key", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      const at = Date.now();
      runs.note(run1, { key: "k0", label: "L", text: "early", at });
      expect(runs.events(0, 100)).toEqual([]);
      runs.takeTurn(run1);
      runs.note(run1, { key: "k1", label: "L", text: "one", at });
      runs.note(run1, { key: "k1", label: "L", text: "one", at });
      expect(bodies(runs)).toEqual([
        { type: "run-start", runId: run1, operations: ["a"] },
        { type: "note", runId: run1, key: "k1", label: "L", text: "one", at }
      ]);
    });
  });
});

const ask = { questions: [{ question: "Which one?" }] };
const other = { questions: [{ question: "And this?" }] };

describe("an ask", () => {
  it("is recorded once, and held below the words its run ends on", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      const before = Date.now();
      expect(runs.ask(run1, "call-1", ask)).toBe(true);
      expect(runs.ask(run1, "call-1", ask)).toBe(false);
      expect(runs.asked("call-1")).toBe(true);
      expect(runs.asked("call-2")).toBe(false);
      expect(runs.ask(run1, "call-2", other)).toBe(true);
      expect(runs.heldUntil()).toBeGreaterThanOrEqual(before + ASK_HOLD_MS);
      runs.releaseDue(Date.now());
      expect(bodies(runs).map((e) => e.type)).toEqual(["run-start"]);

      expect(runs.endTurn(run1, 1, "over to you")).toBe("done");
      expect(bodies(runs).slice(1)).toEqual([
        {
          type: "run-end",
          runId: run1,
          operations: ["a"],
          withdrawn: [],
          outcome: { status: "done", text: "over to you" },
          asks: [
            { askId: "call-1", ask, operationId: "a" },
            { askId: "call-2", ask: other, operationId: "a" }
          ]
        }
      ]);
      // Out, and still what the call that asked did.
      expect(runs.heldUntil()).toBeNull();
      expect(runs.asked("call-1")).toBe(true);
    });
  });

  it("follows the words of a turn that is not its run's last", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      runs.ask(run1, "call-1", ask);
      accept(runs, "b");
      expect(runs.endTurn(run1, 1, "one thing first")).toBe("next");
      // Nothing said: the question alone, and nothing of it left for the end.
      runs.takeTurn(run1);
      runs.ask(run1, "call-2", other);
      runs.addWork({
        workId: "w1",
        runId: run1,
        taskId: "a",
        kind: "detached",
        name: "Child"
      });
      expect(runs.endTurn(run1, 2, "")).toBe("wait");
      expect(bodies(runs).slice(1)).toEqual([
        { type: "text", runId: run1, text: "one thing first" },
        {
          type: "ask",
          runId: run1,
          askId: "call-1",
          ask,
          operationId: "a"
        },
        { type: "fold", runId: run1, operationId: "b" },
        {
          type: "ask",
          runId: run1,
          askId: "call-2",
          ask: other,
          operationId: "b"
        }
      ]);
      expect(runs.heldUntil()).toBeNull();
    });
  });

  it("goes out once due while its turn goes on, and not again at its end", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      runs.ask(run1, "call-1", ask);
      // Names what the run had taken in by then, not what joined since.
      accept(runs, "b");
      runs.foldIn(run1, "b");
      const due = runs.heldUntil()!;
      runs.releaseDue(due - 1);
      expect(runs.heldUntil()).toBe(due);
      runs.releaseDue(due);
      expect(runs.heldUntil()).toBeNull();
      runs.endTurn(run1, 1, "done");
      expect(bodies(runs).slice(2)).toEqual([
        {
          type: "ask",
          runId: run1,
          askId: "call-1",
          ask,
          operationId: "a"
        },
        expect.not.objectContaining({ asks: expect.anything() })
      ]);
    });
  });

  it("is never asked by a run that did not end well, nor taken from one ending", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      runs.ask(run1, "call-1", ask);
      runs.beginEnd(run1, { status: "unanswered", reason: RUN_ABORTED });
      expect(runs.heldUntil()).toBeNull();
      runs.releaseDue(Date.now() + ASK_HOLD_MS);
      expect(runs.ask(run1, "call-2", other)).toBe(false);
      runs.finishEnd(run1);
      expect(bodies(runs).slice(1)).toEqual([
        {
          type: "run-end",
          runId: run1,
          operations: ["a"],
          withdrawn: [],
          outcome: { status: "unanswered", reason: RUN_ABORTED }
        }
      ]);
      expect(runs.asked("call-1")).toBe(false);
    });
  });
});

describe("events", () => {
  it("are numbered from 1 without gaps, an ask replayed spending none, and each sent once", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      runs.text(run1, "working on it");
      runs.ask(run1, "call-1", ask);
      runs.releaseDue(Date.now() + ASK_HOLD_MS);
      expect(runs.ask(run1, "call-1", ask)).toBe(false);
      runs.releaseDue(Date.now() + 2 * ASK_HOLD_MS);
      runs.text(run1, "still on it");

      const events: HarnessEvent[] = runs.events(0, 100);
      expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
      expect(runs.events(1, 1).map((e) => e.seq)).toEqual([2]);
      expect(runs.unsent(100).map((o) => o.event.seq)).toEqual([1, 2, 3, 4]);
      expect(runs.unsent(100)[0]?.reportTo).toEqual(REPORT_TO);
      runs.markSent([1, 2]);
      expect(runs.unsent(100).map((o) => o.event.seq)).toEqual([3, 4]);
    });
  });

  it("are swept once sent and past the window, with ended runs", async () => {
    await withRuns((runs) => {
      const run1 = accept(runs, "a")!;
      runs.takeTurn(run1);
      runs.endTurn(run1, 1, "done");
      const run2 = accept(runs, "b")!;
      runs.markSent([1]);
      runs.sweep(Date.now() + TASK_RETENTION_MS);
      expect(runs.run(run1)).toBeNull();
      expect(runs.op("a")).toBeNull();
      expect(runs.run(run2)?.state).toBe("running");
      // The run's end is not sent yet, so it stays.
      expect(runs.events(0, 100).map((e) => e.type)).toEqual(["run-end"]);
    });
  });
});

describe("the owner of a session's run tables", () => {
  // A renamed owner starts over at its first step, on tables already changed.
  it("is the name released", async () => {
    const stub = testEnv.SCRIPTED_SESSION.getByName(
      `runs:${crypto.randomUUID()}`
    );
    const owners = await runInDurableObject(stub, (_instance, { storage }) => {
      sessionRunsOn(storage);
      return sqlOf(storage)<{ owner: string }>`
        SELECT owner FROM da_schema`.map((r) => r.owner);
    });
    expect(owners).toEqual(["da_harness_runs"]);
  });
});
