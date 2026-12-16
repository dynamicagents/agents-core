import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  HITL_REQUEST_TYPE,
  type HitlRequestData
} from "@dynamicagents/g2a-protocol";
import type { TestEnv } from "../../test/worker.js";
import { TASK_RETENTION_MS } from "../ledger.js";
import type { StepJob } from "../workflow/types.js";
import { StepJobs } from "./step-jobs.js";

/**
 * The job ledger's guarded writes, one invariant each. Every one is a race that
 * reaches the workflow as a wrong or a missing report if it regresses.
 */

const testEnv = env as unknown as TestEnv;

/** A ledger over a fresh object's SQLite. */
async function withLedger<R>(fn: (ledger: StepJobs) => R): Promise<R> {
  const stub = testEnv.TEST_AGENT.get(
    testEnv.TEST_AGENT.idFromName(`jobs:${crypto.randomUUID()}`)
  );
  return runInDurableObject(stub, (instance, state) => {
    const agent = instance as unknown as {
      sql: ConstructorParameters<typeof StepJobs>[0];
    };
    return fn(
      new StepJobs(
        (s, ...v) => agent.sql(s, ...v),
        (run) => state.storage.transactionSync(run)
      )
    );
  });
}

function job(stepJobId = "t1:main", taskId = "t1"): StepJob {
  return {
    stepJobId,
    taskId,
    contextId: "c1",
    input: "go",
    attempt: 1,
    caller: "caller",
    identity: { key: "k" },
    jku: "https://agent.test/.well-known/jwks.json",
    workflow: { name: "TEST_TASK", id: taskId },
    host: { binding: "TEST_HOST", name: "k" },
    agent: { binding: "TEST_AGENT", name: "k" }
  };
}

/** A job whose start already ran its course: nothing of it is live. */
function started(ledger: StepJobs, started: StepJob = job()): StepJob {
  ledger.accept(started, started.input);
  ledger.endOp(`stepjob:${started.stepJobId}`, "run:0");
  return started;
}

/** An input of a job, written. */
function input(ledger: StepJobs, operationId: string, stepJobId = "t1:main") {
  ledger.addOp({
    operationId,
    stepJobId,
    contextId: "c1",
    kind: "join",
    text: operationId
  });
}

const request: HitlRequestData = {
  type: HITL_REQUEST_TYPE,
  requestId: "t1:main:call-1",
  questions: [{ kind: "text", id: "q1", prompt: "Which one?" }]
};
const second: HitlRequestData = { ...request, requestId: "t1:main:call-2" };

function reports(ledger: StepJobs, stepJobId = "t1:main") {
  return ledger
    .numbers(stepJobId)
    .map((n) => ledger.report(stepJobId, n)!.report.kind);
}

describe("a job", () => {
  it("is recorded once, with its first input, whatever starts it again", async () => {
    await withLedger((ledger) => {
      const first = ledger.accept(job(), "go");
      const again = ledger.accept({ ...job(), input: "other" }, "other");
      expect(again.job?.input).toBe(first.job?.input);
      expect(first).toEqual(
        expect.objectContaining({ state: "submitted", taskId: "t1" })
      );
      expect(ledger.owedOps()).toEqual([
        expect.objectContaining({
          operationId: "stepjob:t1:main",
          kind: "start",
          text: "go",
          state: "owed"
        })
      ]);
    });
  });

  it("stays canceled when a cancel reached it before its start", async () => {
    await withLedger((ledger) => {
      ledger.tombstone("t1:main");
      ledger.accept(job(), "go");
      expect(ledger.row("t1:main")?.state).toBe("canceled");
      expect(ledger.row("t1:main")?.job).toBeNull();
      expect(ledger.closed("t1:main")).toBe(true);
      expect(ledger.op("stepjob:t1:main")).toBeNull();
    });
  });

  it("says when a run took in an input of a job that has ended", async () => {
    await withLedger((ledger) => {
      started(ledger);
      expect(ledger.markWorking("t1:main")).toEqual({
        closed: false,
        report: null
      });
      expect(ledger.row("t1:main")?.state).toBe("working");
      ledger.fail("t1:main", "cut");
      expect(ledger.markWorking("t1:main").closed).toBe(true);
      expect(ledger.closed("unknown")).toBe(true);
    });
  });
});

describe("reports", () => {
  it("fails once, owing its report in the same write", async () => {
    await withLedger((ledger) => {
      started(ledger);
      ledger.markWorking("t1:main");
      expect(ledger.fail("t1:main", "cut")).toBe(0);
      expect(ledger.fail("t1:main", "late")).toBeNull();
      expect(reports(ledger)).toEqual(["failed"]);
      expect(ledger.unsent()).toEqual([{ stepJobId: "t1:main", n: 0 }]);
      ledger.sent("t1:main", 0);
      expect(ledger.unsent()).toEqual([]);
    });
  });

  it("goes idle with what it would end on, and finishes only on its workflow's word", async () => {
    await withLedger((ledger) => {
      started(ledger);
      ledger.markWorking("t1:main");
      expect(ledger.idle("t1:main", "done")).toBe(0);
      // Only a working job goes idle.
      expect(ledger.idle("t1:main", "again")).toBeNull();
      expect(ledger.report("t1:main", 0)?.report).toEqual({
        kind: "idle",
        open: [],
        reply: "done"
      });
      // Anything that wakes it is a report of its own.
      expect(ledger.markWorking("t1:main")).toEqual({
        closed: false,
        report: 1
      });
      expect(ledger.complete("t1:main")).toEqual({ done: false });
      expect(ledger.idle("t1:main", "done now")).toBe(2);
      expect(ledger.complete("t1:main")).toEqual({
        done: true,
        reply: "done now"
      });
      expect(ledger.row("t1:main")?.state).toBe("completed");
      expect(reports(ledger)).toEqual(["idle", "working", "idle"]);
    });
  });

  it("asks as often as it needs, and holds the job open until each request closes", async () => {
    await withLedger((ledger) => {
      started(ledger);
      ledger.markWorking("t1:main");
      expect(ledger.ask("t1:main", request)).toBe(0);
      // An event read again finds the request recorded and owes nothing twice.
      expect(ledger.ask("t1:main", request)).toBeNull();
      expect(ledger.ask("t1:main", second)).toBe(1);
      expect(ledger.idle("t1:main", "")).toBe(2);
      expect(ledger.report("t1:main", 2)?.report).toEqual({
        kind: "idle",
        open: [request.requestId, second.requestId],
        reply: ""
      });
      expect(ledger.complete("t1:main")).toEqual({ done: false });

      expect(
        ledger.closeRequest("t1:main", request.requestId, "answered")?.requestId
      ).toBe(request.requestId);
      // An answer relayed again finds it closed.
      expect(
        ledger.closeRequest("t1:main", request.requestId, "answered")
      ).toBeNull();
      expect(ledger.request("t1:main", request.requestId)?.state).toBe(
        "answered"
      );
      ledger.markWorking("t1:main");
      ledger.closeRequest("t1:main", second.requestId, "expired");
      expect(ledger.openRequests("t1:main")).toEqual([]);
      ledger.idle("t1:main", "done");
      expect(ledger.complete("t1:main")).toEqual({ done: true, reply: "done" });
      expect(reports(ledger)).toEqual([
        "asked",
        "asked",
        "idle",
        "working",
        "idle"
      ]);
    });
  });

  it("finishes no job with an input still live", async () => {
    await withLedger((ledger) => {
      started(ledger);
      ledger.markWorking("t1:main");
      input(ledger, "join:t1:main:m1");
      ledger.idle("t1:main", "started it");
      expect(ledger.complete("t1:main")).toEqual({ done: false });
      ledger.endOp("join:t1:main:m1", "run:1");
      expect(ledger.complete("t1:main")).toEqual({
        done: true,
        reply: "started it"
      });
    });
  });

  it("holds a closed job's reports back while an input of it is live", async () => {
    await withLedger((ledger) => {
      started(ledger);
      ledger.markWorking("t1:main");
      input(ledger, "join:t1:main:m1");
      ledger.foldOp("join:t1:main:m1", "run:1");
      // An open job's question goes out whatever runs beside it.
      ledger.ask("t1:main", request);
      expect(ledger.unsent()).toEqual([{ stepJobId: "t1:main", n: 0 }]);
      ledger.sent("t1:main", 0);

      ledger.fail("t1:main", "cut");
      expect(ledger.unsent()).toEqual([]);
      expect(ledger.held("t1:main")).toBe(true);
      expect(ledger.unsentOf("t1:main")).toEqual([1]);
      expect(ledger.resendable("t1:main")).toEqual([0]);

      ledger.endOp("join:t1:main:m1", "run:1");
      expect(ledger.held("t1:main")).toBe(false);
      expect(ledger.unsent()).toEqual([{ stepJobId: "t1:main", n: 1 }]);
      expect(ledger.resendable("t1:main")).toEqual([0, 1]);
    });
  });

  it("owes nothing once canceled, and drops what was not yet sent", async () => {
    await withLedger((ledger) => {
      started(ledger);
      ledger.markWorking("t1:main");
      ledger.ask("t1:main", request);
      expect(ledger.cancel("t1:main")).toBe(true);
      expect(ledger.cancel("t1:main")).toBe(false);
      expect(ledger.unsent()).toEqual([]);
      expect(ledger.fail("t1:main", "late")).toBeNull();
      expect(ledger.ask("t1:main", second)).toBeNull();
    });
  });
});

describe("the jobs of a task", () => {
  it("lists those still open", async () => {
    await withLedger((ledger) => {
      started(ledger, job("t1:plan"));
      started(ledger, job("t1:code"));
      started(ledger, job("t2:main", "t2"));
      ledger.markWorking("t1:plan");
      ledger.idle("t1:plan", "plan");
      ledger.complete("t1:plan");
      expect(ledger.openJobsOf("t1")).toEqual(["t1:code"]);
      expect(
        ledger
          .openJobs()
          .map((j) => j.stepJobId)
          .sort()
      ).toEqual(["t1:code", "t2:main"]);
    });
  });
});

describe("the jobs of a task still in a run", () => {
  it("are listed open or not, and the closed ones as still to stop", async () => {
    await withLedger((ledger) => {
      started(ledger, job("t1:plan"));
      started(ledger, job("t1:code"));
      input(ledger, "join:t1:plan:m1", "t1:plan");
      input(ledger, "join:t1:code:m1", "t1:code");
      expect(ledger.liveJobsOf("t1").sort()).toEqual(["t1:code", "t1:plan"]);
      expect(ledger.unstopped()).toEqual([]);

      // Closed, and cut before its run was stopped.
      ledger.cancel("t1:plan");
      expect(ledger.liveJobsOf("t1").sort()).toEqual(["t1:code", "t1:plan"]);
      expect(ledger.unstopped()).toEqual(["t1:plan"]);

      ledger.endOp("join:t1:plan:m1", "run:1");
      expect(ledger.liveJobsOf("t1")).toEqual(["t1:code"]);
      expect(ledger.unstopped()).toEqual([]);
    });
  });
});

describe("an input", () => {
  it("is written once, taken into one run, and ended once", async () => {
    await withLedger((ledger) => {
      started(ledger);
      expect(
        ledger.addOp({
          operationId: "join:t1:main:m1",
          stepJobId: "t1:main",
          contextId: "c1",
          kind: "join",
          text: "more"
        })
      ).toBe(true);
      expect(
        ledger.addOp({
          operationId: "join:t1:main:m1",
          stepJobId: "t1:main",
          contextId: "c1",
          kind: "join",
          text: "again"
        })
      ).toBe(false);
      expect(ledger.owedOps().map((o) => o.operationId)).toEqual([
        "join:t1:main:m1"
      ]);
      ledger.acceptedOp("join:t1:main:m1");
      expect(ledger.owedOps()).toEqual([]);
      expect(ledger.liveContexts()).toEqual(["c1"]);

      expect(ledger.foldOp("join:t1:main:m1", "run:1")).toEqual(
        expect.objectContaining({ state: "folded", runId: "run:1" })
      );
      expect(ledger.foldOp("join:t1:main:m1", "run:2")).toBeNull();
      expect(ledger.endOp("join:t1:main:m1", "run:1")?.text).toBe("more");
      expect(ledger.endOp("join:t1:main:m1", "run:1")).toBeNull();
      expect(ledger.liveOps("t1:main")).toEqual([]);
      expect(ledger.liveContexts()).toEqual([]);
    });
  });

  it("names a run's current task: the open job it took in last", async () => {
    await withLedger((ledger) => {
      started(ledger, job("t1:main"));
      started(ledger, job("t2:main", "t2"));
      input(ledger, "join:t1:main:m1", "t1:main");
      input(ledger, "join:t2:main:m1", "t2:main");
      ledger.foldOp("join:t1:main:m1", "run:1");
      ledger.foldOp("join:t2:main:m1", "run:1");
      expect(ledger.currentOp("c1", "run:1")?.stepJobId).toBe("t2:main");
      ledger.cancel("t2:main");
      expect(ledger.currentOp("c1", "run:1")?.stepJobId).toBe("t1:main");
      expect(ledger.currentOp("c1", "run:2")).toBeNull();
    });
  });

  it("says whether its run serves another open job", async () => {
    await withLedger((ledger) => {
      started(ledger, job("t1:main"));
      started(ledger, job("t2:main", "t2"));
      input(ledger, "join:t1:main:m1", "t1:main");
      expect(ledger.sharesContext("c1", "t1:main")).toBe(false);
      input(ledger, "join:t2:main:m1", "t2:main");
      expect(ledger.sharesContext("c1", "t1:main")).toBe(true);
      ledger.cancel("t2:main");
      expect(ledger.sharesContext("c1", "t1:main")).toBe(false);
    });
  });
});

describe("a context", () => {
  it("is bound to its session once, and reads its events forward only", async () => {
    await withLedger((ledger) => {
      ledger.bindContext("c1", "s1");
      ledger.bindContext("c1", "s2");
      expect(ledger.contextOf("s1")).toEqual({ contextId: "c1", cursor: 0 });
      expect(ledger.contextOf("s2")).toBeNull();
      ledger.advance("c1", 3);
      ledger.advance("c1", 2);
      expect(ledger.cursor("c1")).toBe(3);
      expect(ledger.cursor("unknown")).toBe(0);
    });
  });
});

describe("a run's transcript link", () => {
  it("is claimed once per run of a context, from the run's start", async () => {
    await withLedger((ledger) => {
      ledger.runStarted("c1", "run:1", 4);
      ledger.runStarted("c2", "run:1", 9);
      expect(ledger.claimLink("c1", "run:1", 6)).toMatchObject({
        startSeq: 4
      });
      expect(ledger.claimLink("c1", "run:1", 7)).toBeNull();
      // Another context's run of the same id is its own.
      expect(ledger.claimLink("c2", "run:1", 11)).toMatchObject({
        startSeq: 9
      });
    });
  });

  it("finds a run from its id alone, which its link names", async () => {
    await withLedger((ledger) => {
      ledger.runStarted("c1", "run:a", 4);
      ledger.runStarted("c2", "run:b", 9);
      expect(ledger.runOf("run:b")).toEqual({ contextId: "c2", startSeq: 9 });
      expect(ledger.runOf("run:never")).toBeNull();
      ledger.sweep(Date.now() + 1);
      expect(ledger.runOf("run:a")).toBeNull();
    });
  });

  /** A harness that reuses run ids breaks the contract; its links fail closed. */
  it("finds no run whose id two contexts share", async () => {
    await withLedger((ledger) => {
      ledger.runStarted("c1", "run:1", 4);
      expect(ledger.runOf("run:1")).toEqual({ contextId: "c1", startSeq: 4 });
      ledger.runStarted("c2", "run:1", 9);
      expect(ledger.runOf("run:1")).toBeNull();
    });
  });

  it("starts at its first note for a run whose start was never read", async () => {
    await withLedger((ledger) => {
      expect(ledger.claimLink("c1", "run:2", 5)).toMatchObject({
        startSeq: 5
      });
      expect(ledger.claimLink("c1", "run:2", 6)).toBeNull();
    });
  });
});

describe("a cancel owed to the host", () => {
  it("is owed once until it held", async () => {
    await withLedger((ledger) => {
      ledger.oweCancel("t1:main");
      ledger.oweCancel("t1:main");
      expect(ledger.owedCancels()).toEqual(["t1:main"]);
      ledger.cancelHeld("t1:main");
      expect(ledger.owedCancels()).toEqual([]);
    });
  });
});

describe("the end of a task", () => {
  it("owes its settle hook until none of its jobs has an input live", async () => {
    await withLedger((ledger) => {
      started(ledger, job("t1:main"));
      started(ledger, job("t2:main", "t2"));
      input(ledger, "join:t1:main:m1", "t1:main");
      ledger.cancel("t1:main");
      ledger.oweTaskHook("t1", 4);
      ledger.oweTaskHook("t1", 5);
      ledger.oweTaskHook("t2", 4);
      // Another task's live input holds nothing of this one's.
      expect(ledger.dueTaskHooks()).toEqual([{ taskId: "t2", state: 4 }]);

      ledger.endOp("join:t1:main:m1", null);
      expect(ledger.dueTaskHooks()).toEqual([
        { taskId: "t1", state: 4 },
        { taskId: "t2", state: 4 }
      ]);
      ledger.taskHookRan("t1");
      expect(ledger.dueTaskHooks()).toEqual([{ taskId: "t2", state: 4 }]);
    });
  });
});

describe("retention", () => {
  it("sweeps settled jobs past the window, with what they owned, and never an open one", async () => {
    await withLedger((ledger) => {
      started(ledger, job("t1:main"));
      ledger.ask("t1:main", request);
      ledger.fail("t1:main", "cut");
      ledger.oweCancel("t1:main");
      started(ledger, job("t2:main", "t2"));
      ledger.sweep(Date.now() + TASK_RETENTION_MS);
      expect(ledger.row("t1:main")).toBeNull();
      expect(ledger.numbers("t1:main")).toEqual([]);
      expect(ledger.request("t1:main", request.requestId)).toBeNull();
      expect(ledger.op("stepjob:t1:main")).toBeNull();
      expect(ledger.owedCancels()).toEqual([]);
      expect(ledger.row("t2:main")).not.toBeNull();
      expect(ledger.op("stepjob:t2:main")).not.toBeNull();
    });
  });
});
