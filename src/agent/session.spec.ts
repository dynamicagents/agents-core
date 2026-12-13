import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type {
  ToolCallContext,
  ToolCallDecision,
  TurnConfig,
  TurnContext
} from "@cloudflare/think";
import type { UIMessage } from "ai";
import { RUN_ABORTED, type HarnessEvent } from "../contract/harness.js";
import type { TestEnv, TestSession } from "../../test/worker.js";

/**
 * The `think` session's own guards, on a session made top-level through the
 * pool's test binding: what no step agent can reach in a facet. End to end, a
 * session is driven through its step agent in `./agent.spec.ts`.
 */

const testEnv = env as unknown as TestEnv;

function session() {
  const ns = testEnv.TEST_SESSION;
  return ns.get(ns.idFromName(`session:${crypto.randomUUID()}`));
}

/** Where a top-level session's events go: an agent no context runs in. */
const REPORT_TO = { binding: "TEST_AGENT", name: "nobody" };

/** The protected hooks a spec calls directly, with the turn's run stubbed. */
interface TurnHooks {
  turnRunId(): string | undefined;
  beforeTurn(ctx: TurnContext): TurnConfig | void | Promise<TurnConfig | void>;
  beforeToolCall(
    ctx: ToolCallContext
  ): ToolCallDecision | void | Promise<ToolCallDecision | void>;
  onChatRecovery(ctx: {
    messages: UIMessage[];
  }): Promise<{ continue: boolean } | void>;
  cancelAgentTool(runId: string): Promise<void>;
  onSubAgentFinish(
    run: { runId: string; agentType: string },
    result: unknown
  ): Promise<void>;
}

/** A run with one input waiting, as `submit` leaves it before its turn. */
function started(instance: TestSession, operationId = "op-1"): string {
  return instance.runs.accept({
    operationId,
    text: "go",
    metadata: {},
    reportTo: REPORT_TO
  })!;
}

function stamped(runId: string): UIMessage {
  return {
    id: "op-1",
    role: "user",
    parts: [{ type: "text", text: "go" }],
    metadata: { turnMetadata: { runId, turn: 1 } }
  };
}

describe("a turn of a run that has ended", () => {
  it("is not continued after an interruption", async () => {
    await runInDurableObject(session(), async (instance: TestSession) => {
      const hooks = instance as unknown as TurnHooks;
      const runId = started(instance);
      expect(
        await hooks.onChatRecovery({ messages: [stamped(runId)] })
      ).toBeUndefined();

      instance.runs.beginEnd(runId, {
        status: "unanswered",
        reason: RUN_ABORTED
      });
      expect(
        await hooks.onChatRecovery({ messages: [stamped(runId)] })
      ).toEqual({ continue: false });
    });
  });

  it("is not continued when it names no run", async () => {
    await runInDurableObject(session(), async (instance: TestSession) => {
      const hooks = instance as unknown as TurnHooks;
      const message: UIMessage = {
        id: "m1",
        role: "user",
        parts: [{ type: "text", text: "go on" }],
        metadata: { turnMetadata: { taskId: "t1" } }
      };
      expect(await hooks.onChatRecovery({ messages: [message] })).toEqual({
        continue: false
      });
    });
  });

  it("is offered no tools, and every call it makes is refused", async () => {
    await runInDurableObject(session(), async (instance: TestSession) => {
      const hooks = instance as unknown as TurnHooks;
      const runId = started(instance);
      hooks.turnRunId = () => runId;
      const call = { toolName: "test_mark" } as unknown as ToolCallContext;

      expect(
        (await hooks.beforeTurn({} as TurnContext))?.activeTools
      ).toBeUndefined();
      expect(await hooks.beforeToolCall(call)).toBeUndefined();

      instance.runs.beginEnd(runId, {
        status: "unanswered",
        reason: "the turn failed"
      });
      expect((await hooks.beforeTurn({} as TurnContext))?.activeTools).toEqual(
        []
      );
      expect(await hooks.beforeToolCall(call)).toEqual({
        action: "block",
        reason: "the run has ended"
      });
    });
  });
});

describe("a run's work", () => {
  it("ends the run only once it has stopped, keeping the end's event until then", async () => {
    await runInDurableObject(session(), async (instance: TestSession) => {
      const hooks = instance as unknown as TurnHooks;
      const runId = started(instance);
      instance.runs.takeTurn(runId);
      instance.runs.addWork({
        workId: "detached:w1",
        runId,
        taskId: "t1",
        kind: "detached",
        name: "TestBackground"
      });
      hooks.cancelAgentTool = async () => {
        throw new Error("the child is away");
      };

      await instance.abort("op-1");
      expect(instance.runs.run(runId)?.state).toBe("ending");
      const ends = async () =>
        (await instance.events({ after: 0 })).filter(
          (e) => e.type === "run-end"
        );
      expect(await ends()).toEqual([]);
      await expect(instance.finishStop({ runId })).rejects.toThrow(
        "not stopped yet"
      );
      expect(instance.runs.openWorkRows(runId)).toHaveLength(1);

      hooks.cancelAgentTool = async () => {};
      await instance.finishStop({ runId });
      expect(instance.runs.run(runId)?.state).toBe("ended");
      expect(await ends()).toEqual([
        expect.objectContaining({
          operations: ["op-1"],
          outcome: { status: "unanswered", reason: RUN_ABORTED }
        })
      ]);
      // Sent here, so no push is still queued when the pool closes.
      await instance.pushHarnessEvents();
      expect(instance.runs.unsent(10)).toEqual([]);
    });
  });

  it("takes a detached result in once, after a soft interruption and a redelivery", async () => {
    await runInDurableObject(session(), async (instance: TestSession) => {
      const hooks = instance as unknown as TurnHooks;
      const runId = started(instance);
      instance.runs.takeTurn(runId);
      instance.runs.addWork({
        workId: "detached:soft",
        runId,
        taskId: "t1",
        kind: "detached",
        name: "TestBackground"
      });
      // The turn that dispatched it ended, and the run waits on its result.
      expect(instance.runs.endTurn(runId, 1, "")).toBe("wait");
      const run = { runId: "detached:soft", agentType: "TestBackground" };

      await hooks.onSubAgentFinish(run, {
        status: "interrupted",
        childStillRunning: true
      });
      expect(instance.runs.openDetached(runId)).toBe(1);

      const result = { status: "completed", summary: "late but real" };
      await hooks.onSubAgentFinish(run, result);
      await hooks.onSubAgentFinish(run, result);
      expect(instance.runs.openDetached(runId)).toBe(0);
      expect(instance.runs.op("finish:detached:soft")).toEqual(
        expect.objectContaining({ internal: true })
      );
      expect(
        instance.sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM da_harness_ops WHERE internal = 1`[0]?.n
      ).toBe(1);
    });
  });
});

/** An input of one text part. */
const text = (t: string) => ({ parts: [{ type: "text" as const, text: t }] });

/**
 * Read the session's events until `runs` runs have ended, then send them, so
 * no push is still queued when the pool closes.
 */
async function ranToEnd(
  stub: DurableObjectStub<TestSession>,
  runs = 1
): Promise<HarnessEvent[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const events = await runInDurableObject(stub, (instance: TestSession) =>
      instance.events({ after: 0 })
    );
    if (events.filter((e) => e.type === "run-end").length >= runs) {
      await runInDurableObject(stub, (instance: TestSession) =>
        instance.pushHarnessEvents()
      );
      return events;
    }
    if (Date.now() > deadline) {
      throw new Error(`no run ended: ${JSON.stringify(events)}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("an input", () => {
  it("submitted again under its id is accepted once", async () => {
    const stub = session();
    const receipts = await runInDurableObject(
      stub,
      async (instance: TestSession) => [
        await instance.submit(text("echo:once"), {
          operationId: "op-1",
          reportTo: REPORT_TO
        }),
        await instance.submit(text("echo:once"), {
          operationId: "op-1",
          reportTo: REPORT_TO
        })
      ]
    );
    expect(receipts.map((r) => r.accepted)).toEqual([true, false]);

    const events = await ranToEnd(stub);
    expect(events.filter((e) => e.type === "run-start")).toEqual([
      expect.objectContaining({ operations: ["op-1"] })
    ]);
    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        operations: ["op-1"],
        outcome: { status: "done", text: "once" }
      })
    );
  });

  it("that lands after a turn's last step is the run's next turn, not a run of its own", async () => {
    const stub = session();
    await runInDurableObject(stub, async (instance: TestSession) => {
      instance.lateInput = {
        input: text("echo:two"),
        options: { operationId: "op-2", reportTo: REPORT_TO }
      };
      await instance.submit(text("echo:one"), {
        operationId: "op-1",
        reportTo: REPORT_TO
      });
    });

    const events = await ranToEnd(stub);
    expect(events.filter((e) => e.type === "run-start")).toHaveLength(1);
    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        type: "run-end",
        operations: ["op-1", "op-2"],
        outcome: { status: "done", text: "two" }
      })
    );
  });
});

describe("an operation aborted before its submit lands", () => {
  it("is refused, and starts nothing", async () => {
    await runInDurableObject(session(), async (instance: TestSession) => {
      await instance.abort("op-1");
      const receipt = await instance.submit(text("echo:late"), {
        operationId: "op-1",
        reportTo: REPORT_TO
      });
      expect(receipt.accepted).toBe(false);
      expect(instance.runs.busy()).toBeNull();
      expect(await instance.events({ after: 0 })).toEqual([]);
    });
  });
});

describe("a session cut before a run's next turn", () => {
  /**
   * Evict the object, and answer a fresh stub: an abort breaks the one it was
   * made through. The RPC that wakes it again runs its sweep.
   */
  async function evict(
    stub: DurableObjectStub<TestSession>
  ): Promise<DurableObjectStub<TestSession>> {
    await runInDurableObject(stub, (_instance, state) => {
      state.abort("cut");
    }).catch(() => {});
    const ns = testEnv.TEST_SESSION;
    const fresh = ns.get(stub.id);
    await fresh.events({ after: 0 });
    return fresh;
  }

  it("takes the turn a running run's waiting input is owed", async () => {
    const stub = session();
    // Accepted, and cut before its turn was taken.
    await runInDurableObject(stub, (instance: TestSession) => {
      instance.runs.accept({
        operationId: "op-1",
        text: "echo:one",
        metadata: {},
        reportTo: REPORT_TO
      });
    });
    const woken = await evict(stub);

    expect((await ranToEnd(woken)).at(-1)).toEqual(
      expect.objectContaining({
        type: "run-end",
        operations: ["op-1"],
        outcome: { status: "done", text: "one" }
      })
    );
  });

  it("starts the run queued behind one that has since ended", async () => {
    const stub = session();
    await runInDurableObject(stub, (instance: TestSession) => {
      const first = started(instance);
      instance.runs.beginEnd(first, {
        status: "unanswered",
        reason: RUN_ABORTED
      });
      instance.runs.accept({
        operationId: "op-2",
        text: "echo:two",
        metadata: {},
        reportTo: REPORT_TO
      });
      // Its end written, and cut before the queued run was started.
      instance.runs.finishEnd(first);
    });
    const woken = await evict(stub);

    expect((await ranToEnd(woken, 2)).at(-1)).toEqual(
      expect.objectContaining({
        type: "run-end",
        operations: ["op-2"],
        outcome: { status: "done", text: "two" }
      })
    );
  });
});

/**
 * The link to a run's transcript is the step agent's to post, on the run's
 * first note (`./harness.spec.ts`), so the session writes the note alone.
 */
describe("a sub-agent's note", () => {
  it("is the run's note and nothing else", async () => {
    await runInDurableObject(session(), async (instance: TestSession) => {
      const runId = started(instance);
      // A sub-agent is dispatched from a turn.
      instance.runs.takeTurn(runId);
      instance.runs.addWork({
        workId: "child-1",
        runId,
        taskId: "task-1",
        kind: "awaited",
        name: "child"
      });
      const child = {
        runId: "child-1",
        agentType: "child",
        displayOrder: 0
      } as unknown as Parameters<TestSession["onProgress"]>[0];
      const note = (data: object) =>
        instance.onProgress(child, {
          milestone: "note",
          data
        } as unknown as Parameters<TestSession["onProgress"]>[1]);
      await note({ key: "k1", text: "plain note" });
      await note({
        key: "k2",
        text: "Bash",
        detail: { title: "Bash", status: "running" }
      });

      const events = await instance.events({ after: 0 });
      expect(
        events.flatMap((event) => (event.type === "note" ? [event.key] : []))
      ).toEqual([expect.stringContaining("k1"), expect.stringContaining("k2")]);
      expect(events.filter((event) => event.type === "text")).toEqual([]);
      // Their push, which outlives the spec otherwise.
      await vi.waitFor(() => expect(instance.runs.unsent(100)).toEqual([]));
    });
  });
});
