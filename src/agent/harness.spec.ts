import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { HitlRequestData } from "@dynamicagents/g2a-protocol";
import {
  createAgentHarness,
  type AgentHarness,
  type CapturedCallback
} from "../testing/harness.js";
import { verifyLink } from "../artifacts/link.js";
import { RUN_ABORTED, type HarnessEvent } from "../contract/harness.js";
import { harnessChanged } from "./harness-pin.js";
import { UNAPPROVABLE_ARTIFACT } from "./tools.js";
import worker, {
  FAKE_TENANT,
  ONE_STEP_TENANT,
  fakeSessionName,
  type TestEnv
} from "../../test/worker.js";

/**
 * What a step agent does with a run, whatever loop runs it: through the A2A
 * edge, on the default workflow and a fake harness scripted by each input's
 * text (`FakeSession` in `test/worker.ts`). What a harness does inside a run
 * is its own package's to test, agents-harnesses for every harness there.
 */

const testEnv = env as unknown as TestEnv;

function tenant(name = FAKE_TENANT) {
  const harness = createAgentHarness({
    worker,
    env: testEnv,
    tenant: name,
    identity: {
      key: `harness:${crypto.randomUUID()}`,
      name: "Spec Caller",
      kind: "custom"
    }
  });
  const scope = harness.callerScope;
  const session = (contextId: string) =>
    getAgentByName(testEnv.FAKE_SESSION, fakeSessionName(scope, contextId));
  const events = async (contextId: string) =>
    JSON.parse(
      await (await session(contextId)).debugEvents()
    ) as (HarnessEvent & {
      sent: number;
    })[];
  return { harness, scope, session, events };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(
  what: string,
  read: () => Promise<T> | T,
  ok: (value: T) => boolean,
  timeoutMs = 30_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${what}: ${JSON.stringify(value)}`
      );
    }
    await pause(50);
  }
}

/** A gate's cancel: the task as it answers, with no callback after it. */
async function cancel(harness: AgentHarness, taskId: string): Promise<string> {
  const res = await harness.rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "CancelTask",
    params: { tenant: FAKE_TENANT, id: taskId }
  });
  const body = await res.json<{
    result?: { status?: { state?: string } };
    error?: { message: string };
  }>();
  if (body.error) throw new Error(body.error.message);
  return body.result?.status?.state ?? "";
}

function questionIn(callback: CapturedCallback): HitlRequestData | null {
  const body = callback.body as {
    task?: { status?: { message?: { parts?: { data?: unknown }[] } } };
  };
  for (const part of body.task?.status?.message?.parts ?? []) {
    const data = part.data as HitlRequestData | undefined;
    if (data?.requestId) return data;
  }
  return null;
}

const types = (events: HarnessEvent[]) => events.map((e) => e.type);

describe("a step agent's contexts", () => {
  it("runs two contexts apart, each in a session of its own", async () => {
    const { harness, session, events } = tenant();
    using _ = harness.interceptGate();
    const [one, two] = [crypto.randomUUID(), crypto.randomUUID()];

    // The step agent holds neither for the other. The fake's sessions are
    // objects of their own; `think` sessions take turns (`thinkHarness`).
    const held = await harness.send("hold:a", { contextId: one });
    const plain = await harness.send("plain", { contextId: two });
    expect((await harness.waitForTerminal(plain.id)).text).toBe("plain");
    expect(types(await events(one))).toEqual(["run-start"]);

    await (await session(one)).release("a");
    expect((await harness.waitForTerminal(held.id)).text).toBe("hold:a");
    expect(types(await events(two))).toEqual(["run-start", "run-end"]);
  });

  it("steers a message into its context's running run, and both tasks take its reply", async () => {
    const { harness, session, events } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();

    const first = await harness.send("hold:a", { contextId });
    await until(
      "the run",
      () => events(contextId),
      (e) => types(e).includes("run-start")
    );
    const second = await harness.send("second", { contextId });
    await until(
      "the fold",
      () => events(contextId),
      (e) => types(e).includes("fold")
    );

    await (await session(contextId)).release("a");
    const reply = "hold:a\nsecond";
    expect((await harness.waitForTerminal(first.id)).text).toBe(reply);
    expect((await harness.waitForTerminal(second.id)).text).toBe(reply);
    const log = await events(contextId);
    expect(types(log)).toEqual(["run-start", "fold", "run-end"]);
    expect(log.at(-1)).toEqual(
      expect.objectContaining({
        operations: [`stepjob:${first.id}:main`, `stepjob:${second.id}:main`]
      })
    );
  });

  it("cancels every task of a run stopped on one of them, and takes the next message in the same session", async () => {
    const { harness, events } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();

    const first = await harness.send("hold:a", { contextId });
    await until(
      "the run",
      () => events(contextId),
      (e) => types(e).includes("run-start")
    );
    const second = await harness.send("second", { contextId });
    await until(
      "the fold",
      () => events(contextId),
      (e) => types(e).includes("fold")
    );

    expect(await cancel(harness, first.id)).toBe("TASK_STATE_CANCELED");
    // The gate asked for one cancel, and is told of the other.
    expect((await harness.waitForTerminal(second.id)).state).toBe(
      "TASK_STATE_CANCELED"
    );
    expect((await events(contextId)).at(-1)).toEqual(
      expect.objectContaining({
        type: "run-end",
        outcome: { status: "unanswered", reason: RUN_ABORTED }
      })
    );

    const next = await harness.send("after", { contextId });
    expect((await harness.waitForTerminal(next.id)).text).toBe("after");
    expect(
      harness.callbacks.filter(
        (c) => c.taskId === first.id && c.state === "TASK_STATE_CANCELED"
      )
    ).toEqual([]);
    expect(types(await events(contextId)).slice(-2)).toEqual([
      "run-start",
      "run-end"
    ]);
  });

  it("steers an answer into the run that asked", async () => {
    const { harness, events } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();

    const task = await harness.send("ask:which colour?", { contextId });
    const parked = await until(
      "the question",
      () =>
        harness.callbacks.find((c) => c.taskId === task.id && questionIn(c)),
      (c) => c !== undefined
    );
    const request = questionIn(parked!)!;
    await harness.answer(task.id, request.requestId, { q1: { text: "blue" } });

    const done = await harness.waitForTerminal(task.id);
    expect(done.state).toBe("TASK_STATE_COMPLETED");
    expect(done.text).toMatch(/^ask:which colour\?\n.*blue/s);
    const log = await events(contextId);
    expect(types(log)).toEqual(["run-start", "ask", "fold", "run-end"]);
    expect(new Set(log.map((e) => (e as { runId: string }).runId)).size).toBe(
      1
    );
  });

  it("takes a run's end it was never sent from the session, once its job is read", async () => {
    const { harness, session, events } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();
    // The run's events are its start, then its end.
    await (await session(contextId)).drop(2);

    const task = await harness.send("plain", { contextId });
    expect((await harness.waitForTerminal(task.id)).text).toBe("plain");
    expect(types(await events(contextId))).toEqual(["run-start", "run-end"]);
  });
});

describe("a run's transcript link", () => {
  /** What a task was told while it worked that links somewhere. */
  const linksTo = (harness: AgentHarness, taskId: string) =>
    harness.callbacks
      .filter(
        (c) =>
          c.taskId === taskId &&
          c.state === "TASK_STATE_WORKING" &&
          c.text?.includes("/a/transcript/")
      )
      .map((c) => c.text!);

  /** The URL a posted link opens, which reads as its kind in the thread. */
  const urlOf = (text: string) =>
    /^\[Transcript\]\((https?:\/\/[^\s)]+)\)$/.exec(text)?.[1];

  it("is posted once, at the run's first note, and opens that run whatever harness ran it", async () => {
    const { harness, scope, session } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();

    const plain = await harness.send("plain", { contextId });
    await harness.waitForTerminal(plain.id);
    const noted = await harness.send("note:one|two", { contextId });
    await harness.waitForTerminal(noted.id);
    expect(linksTo(harness, plain.id)).toEqual([]);
    const links = linksTo(harness, noted.id);
    expect(links).toHaveLength(1);

    const url = urlOf(links[0]!);
    expect(url).toBeDefined();
    const claims = await verifyLink(
      testEnv.A2A_SIGNING_KEY,
      url!.split("/a/transcript/")[1]!
    );
    // Nothing the identity finds itself: the link is posted whole.
    expect(claims).toEqual({
      kind: "transcript",
      agent: { binding: "FAKE_AGENT", name: scope },
      runId: expect.any(String)
    });
    // The first run's start and end, swept: a read from before the run
    // starts at the run, whose events the session still keeps.
    await (await session(contextId)).debugSweepBefore(3);
    const identity = await getAgentByName(testEnv.FAKE_AGENT, scope);
    if (claims?.kind !== "transcript") throw new Error("not a transcript");
    const page = await identity.transcript(claims.runId, 0);
    expect(page).toMatchObject({
      gone: false,
      notes: [{ key: "one" }, { key: "two" }],
      ended: { status: "done" }
    });
  });
});

describe("an ask from a tool the session's loop does not hold", () => {
  it("reaches the gate from the busy run, once, and its answer steers the run", async () => {
    const { harness, scope, session, events } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();
    const task = await harness.send("hold:a", { contextId });
    await until(
      "the run",
      () => events(contextId),
      (e) => types(e).includes("run-start")
    );

    const agent = await getAgentByName(testEnv.FAKE_AGENT, scope);
    const ask = { questions: [{ question: "Which colour?" }] };
    expect(await agent.toolAsk(contextId, "tool-ask", ask)).toEqual({
      asked: true
    });
    expect(await agent.toolAsk(contextId, "tool-ask", ask)).toEqual({
      asked: true
    });
    const parked = await until(
      "the question",
      () =>
        harness.callbacks.find((c) => c.taskId === task.id && questionIn(c)),
      (c) => c !== undefined
    );
    await harness.answer(task.id, questionIn(parked!)!.requestId, {
      q1: { text: "blue" }
    });
    await until(
      "the answer",
      () => events(contextId),
      (e) => types(e).includes("fold")
    );
    await (await session(contextId)).release("a");

    expect((await harness.waitForTerminal(task.id)).text).toMatch(
      /^hold:a\n.*blue/s
    );
    expect(types(await events(contextId))).toEqual([
      "run-start",
      "ask",
      "fold",
      "run-end"
    ]);
  });

  it("is refused, with the reason, where no run could ask it", async () => {
    const { harness, scope } = tenant();
    using _ = harness.interceptGate();
    const agent = await getAgentByName(testEnv.FAKE_AGENT, scope);
    const ask = { questions: [{ question: "Which colour?" }] };
    expect(await agent.toolAsk(crypto.randomUUID(), "a", ask)).toEqual({
      asked: false,
      reason: expect.stringMatching(/no conversation runs/)
    });

    const contextId = crypto.randomUUID();
    const task = await harness.send("plain", { contextId });
    await harness.waitForTerminal(task.id);
    expect(await agent.toolAsk(contextId, "b", ask)).toEqual({
      asked: false,
      reason: expect.stringMatching(/no run is in progress/)
    });
    expect(await agent.toolAsk(contextId, "c", { questions: [] })).toEqual({
      asked: false,
      reason: expect.any(String)
    });
    expect(
      await agent.toolAsk(contextId, "d", {
        questions: [
          {
            question: "Approve?",
            artifact: "no-such-artifact",
            version: "0".repeat(40)
          }
        ]
      })
    ).toEqual({ asked: false, reason: UNAPPROVABLE_ARTIFACT });
    expect(
      await agent.toolAsk(contextId, "e", {
        questions: [{ question: "Approve?", artifact: "no-such-artifact" }]
      })
    ).toEqual({
      asked: false,
      reason: expect.stringMatching(/names its artifact and the version/)
    });
  });
});

describe("the harness an identity runs on", () => {
  /** The lines a task was told while it worked, each once. */
  const said = (harness: AgentHarness, taskId: string) => [
    ...new Set(
      harness.callbacks
        .filter((c) => c.taskId === taskId && c.state === "TASK_STATE_WORKING")
        .map((c) => c.text)
    )
  ];

  const stepAgent = (scope: string) =>
    getAgentByName(testEnv.FAKE_AGENT, scope);

  /**
   * Start the object again, as a deploy does, and what it logged as errors.
   * Spied inside the object, which logs from its own context.
   */
  const restart = (agent: Awaited<ReturnType<typeof stepAgent>>) =>
    runInDurableObject(agent, async (raw) => {
      const errors: string[] = [];
      const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
        errors.push(args.map(String).join(" "));
      });
      try {
        await (raw as unknown as { onStart(): Promise<void> }).onStart();
      } finally {
        spy.mockRestore();
      }
      return errors;
    });

  /** That `taskId` failed, having told the person `why` last. */
  const failed = async (harness: AgentHarness, taskId: string, why: string) => {
    expect((await harness.waitForTerminal(taskId)).state).toBe(
      "TASK_STATE_FAILED"
    );
    expect(said(harness, taskId).at(-1)).toBe(why);
  };

  it("is the first to open a session, and another fails every job with why, opening nothing", async () => {
    const { harness, scope } = tenant();
    using _ = harness.interceptGate();
    const agent = await stepAgent(scope);
    const contextId = crypto.randomUUID();
    const first = await harness.send("plain", { contextId });
    expect((await harness.waitForTerminal(first.id)).text).toBe("plain");

    await agent.debugSetHarnessKind("other");
    const opened = (await agent.debugOpened()).length;
    for (const context of [contextId, crypto.randomUUID()]) {
      const task = await harness.send("plain", { contextId: context });
      await failed(harness, task.id, harnessChanged("fake", "other"));
    }
    // Caught inside the object: a rejection crossing it is reported unhandled.
    const asked = await runInDurableObject(agent, async (raw) =>
      (raw as unknown as typeof agent)
        .toolAsk(contextId, "ask", { questions: [{ question: "Which?" }] })
        .then(
          () => "asked",
          (err: Error) => err.message
        )
    );
    expect(asked).toBe(harnessChanged("fake", "other"));
    expect(await agent.debugOpened()).toHaveLength(opened);

    await agent.debugSetHarnessKind("fake");
    const back = await harness.send("plain", { contextId });
    expect((await harness.waitForTerminal(back.id)).text).toBe("plain");
  });

  it("fails a task waiting on its question once the answer comes on another, though its run never ended", async () => {
    const { harness, scope } = tenant();
    using _ = harness.interceptGate();
    const agent = await stepAgent(scope);
    const task = await harness.send("ask:which colour?");
    const parked = await until(
      "the question",
      () =>
        harness.callbacks.find((c) => c.taskId === task.id && questionIn(c)),
      (c) => c !== undefined
    );

    await agent.debugSetHarnessKind("other");
    await harness.answer(task.id, questionIn(parked!)!.requestId, {
      q1: { text: "blue" }
    });
    await failed(harness, task.id, harnessChanged("fake", "other"));
  });

  it("fails the work in flight when the object starts on another, and says so in an error", async () => {
    const { harness, scope, events } = tenant();
    using _ = harness.interceptGate();
    const agent = await stepAgent(scope);
    expect(await restart(agent)).toEqual([]);
    const contextId = crypto.randomUUID();
    const task = await harness.send("hold:a", { contextId });
    await until(
      "the run",
      () => events(contextId),
      (e) => types(e).includes("run-start")
    );

    await agent.debugSetHarnessKind("other");
    const why = harnessChanged("fake", "other");
    expect(await restart(agent)).toEqual([`[agent] FakeAgent: ${why}`]);
    await failed(harness, task.id, why);
  });

  it("is think for an identity holding conversations from before the pin, from its start", async () => {
    const { harness, scope } = tenant();
    using _ = harness.interceptGate();
    const agent = await stepAgent(scope);
    const contextId = crypto.randomUUID();
    const before = await harness.send("plain", { contextId });
    await harness.waitForTerminal(before.id);
    await agent.debugUnpin();

    const why = harnessChanged("think", "fake");
    expect(await restart(agent)).toEqual([`[agent] FakeAgent: ${why}`]);
    expect(await agent.debugPinned()).toBe("think");
    const after = await harness.send("plain", { contextId });
    await failed(harness, after.id, why);
  });

  it("is the first to open a session of an identity holding none, though it started before", async () => {
    const { harness, scope } = tenant();
    using _ = harness.interceptGate();
    const agent = await stepAgent(scope);
    expect(await restart(agent)).toEqual([]);
    expect(await agent.debugPinned()).toBeNull();

    await agent.debugSetHarnessKind("other");
    const task = await harness.send("plain");
    expect((await harness.waitForTerminal(task.id)).text).toBe("plain");
    expect(await agent.debugPinned()).toBe("other");
  });
});

describe("the default workflow", () => {
  it("runs two tenants' tasks on one binding, each on its own step agent", async () => {
    const ran: string[] = [];
    for (const [name, text, reply] of [
      [FAKE_TENANT, "plain", "plain"],
      [ONE_STEP_TENANT, "echo:thought", "thought"]
    ] as const) {
      const { harness } = tenant(name);
      using _ = harness.interceptGate();
      const task = await harness.send(text);
      expect((await harness.waitForTerminal(task.id)).text).toBe(reply);
      ran.push(task.id);
    }
    for (const id of ran) {
      const instance = await testEnv.ONE_STEP_TASK.get(id);
      expect((await instance.status()).status).toBe("complete");
    }
  });
});
