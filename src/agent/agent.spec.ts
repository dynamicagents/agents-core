import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { TaskState } from "@a2a-js/sdk";
import {
  HITL_REQUEST_TYPE,
  type HitlAnswer,
  type HitlChoiceQuestion,
  type HitlRequestData
} from "@dynamicagents/g2a-protocol";
import {
  createAgentHarness,
  TERMINAL_CALLBACK_STATES,
  type AgentHarness,
  type CapturedCallback
} from "../testing/harness.js";
import { TEST_TENANT } from "../testing/auth.js";
import type { ArtifactEntry } from "../artifacts/events.js";
import { decodeJwt } from "jose";
import { handleArtifactRoute } from "../artifacts/route.js";
import { signLink, type LinkClaims } from "../artifacts/link.js";
import { artifactViewerUrl } from "../artifacts/path.js";
import type { ArtifactsEnv } from "../env.js";
import { askedVersion } from "./artifacts.js";
import { UNAPPROVABLE_ARTIFACT } from "./tools.js";
import { RUN_ABORTED } from "../contract/harness.js";
import type { StepJob, TaskParams } from "../workflow/types.js";
import worker, {
  ASKED_REPLY,
  COPY,
  SCRIPTED_HARNESS,
  type JobDebug,
  type TestAgent,
  type TestEnv
} from "../../test/worker.js";

/**
 * The step agent, driven end to end through core's real edge: every scenario
 * goes in as a gate-signed `SendMessage` to the host, runs as a one-step
 * pipeline's job on a test agent, and comes out as push callbacks. The agent is
 * read only for what a callback cannot carry: the job's ledger, its reports,
 * and whether its work actually stopped. The agent runs on the scripted harness
 * in `test/worker.ts`, so what it does with a run holds for any harness.
 *
 * **One caller per spec.** An object runs its turns one at a time, so two specs
 * sharing one would serialize and see each other's callbacks.
 */

const testEnv = env as unknown as TestEnv;

function harnessFor(label: string) {
  const key = `${label}:${crypto.randomUUID()}`;
  const harness = createAgentHarness({
    worker,
    env: testEnv,
    identity: { key, name: "Spec Caller", kind: "custom" }
  });
  const ns = testEnv.TEST_AGENT;
  /** A stub an abort broke stays broken, so the reads take a fresh one. */
  // Named by the caller's **scope**, which is the identity key bound to the
  // gate origin that signed for it: the edge routes a turn there, so a
  // spec reading a job's ledger has to look there too.
  const scope = harness.callerScope;
  const stub = () => ns.get(ns.idFromName(scope));
  const agent = stub();
  const host = testEnv.TEST_HOST.get(testEnv.TEST_HOST.idFromName(scope));
  /** The job a one-step pipeline runs for the task. */
  const debug = async (taskId: string): Promise<JobDebug> =>
    JSON.parse(await stub().debugJob(`${taskId}:main`)) as JobDebug;
  const jobDebug = async (stepJobId: string): Promise<JobDebug> =>
    JSON.parse(await stub().debugJob(stepJobId)) as JobDebug;
  const settled = async (taskId: string): Promise<number[]> =>
    JSON.parse(await stub().debugSettled(taskId)) as number[];
  /** The keys the agent has parked in `hold:`, and the release for one. */
  const holding = (): Promise<string[]> => stub().debugHolding();
  const release = (key: string): Promise<void> => stub().releaseHold(key);
  /** What the session a one-step task's job ran in took in and said. */
  const messages = async (
    taskId: string
  ): Promise<{ role: string; text: string }[]> =>
    JSON.parse(await stub().debugMessages(`${taskId}:main`)) as {
      role: string;
      text: string;
    }[];
  return {
    harness,
    /**
     * The name the agent's object is keyed by, and so what an artifact of its
     * own is owned by. See `StepAgent.callerKey`.
     */
    scope,
    agent,
    stub,
    host,
    debug,
    jobDebug,
    settled,
    holding,
    release,
    messages
  };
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
    if (Date.now() > deadline)
      throw new Error(
        `timed out waiting for ${what}: ${JSON.stringify(value)}`
      );
    await pause(50);
  }
}

function terminals(harness: AgentHarness, taskId: string): CapturedCallback[] {
  return harness.callbacks.filter(
    (c) => c.taskId === taskId && TERMINAL_CALLBACK_STATES.has(c.state)
  );
}

/** What the agent said while it worked: the progress lines, without questions. */
function working(harness: AgentHarness, taskId: string): string[] {
  return harness.callbacks
    .filter(
      (c) =>
        c.taskId === taskId &&
        c.state === "TASK_STATE_WORKING" &&
        !questionIn(c) &&
        c.text
    )
    .map((c) => c.text);
}

/** The one question a request asked, which a spec expects to be a choice. */
function choiceOf(request: HitlRequestData): HitlChoiceQuestion {
  const [question] = request.questions;
  if (question?.kind !== "choice") throw new Error("not a choice");
  return question;
}

/** The answer picking a request's first option, of its first question. */
function firstOption(request: HitlRequestData): Record<string, HitlAnswer> {
  const question = choiceOf(request);
  return { [question.id]: { optionIds: [question.options[0]!.id] } };
}

/** The question a callback carries, on whatever status it rides, or `null`. */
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

function questionOf(callback: CapturedCallback): HitlRequestData {
  const question = questionIn(callback);
  if (!question) throw new Error("the callback carried no question");
  return question;
}

/**
 * Wait for `count` callbacks of a task that carry a question, and return them
 * in the order they went out. A question rides a `working` update, asked
 * whatever else the task is doing.
 */
async function asked(
  harness: AgentHarness,
  taskId: string,
  count = 1
): Promise<CapturedCallback[]> {
  return until(
    `${count} question(s) of task ${taskId}`,
    () => harness.callbacks.filter((c) => c.taskId === taskId && questionIn(c)),
    (found) => found.length >= count
  );
}

/** A `SendMessage` under a chosen `messageId`, as a gate retry sends it. */
async function sendAs(
  harness: AgentHarness,
  messageId: string,
  text: string
): Promise<string> {
  const res = await harness.rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "SendMessage",
    params: {
      tenant: TEST_TENANT,
      message: { messageId, role: "ROLE_USER", parts: [{ text }] },
      configuration: {
        taskPushNotificationConfig: { url: harness.pushUrl, token: "tok" }
      }
    }
  });
  const body = await res.json<{
    result?: { task?: { id: string } };
    error?: { message: string };
  }>();
  if (!body.result?.task?.id) throw new Error(JSON.stringify(body));
  return body.result.task.id;
}

async function cancel(harness: AgentHarness, taskId: string) {
  const res = await harness.rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "CancelTask",
    params: { tenant: TEST_TENANT, id: taskId }
  });
  const body = await res.json<{ error?: { message: string } }>();
  if (body.error) throw new Error(body.error.message);
}

/** The links a task's thread was given to its runs' transcripts. */
function transcriptLinks(harness: AgentHarness, taskId: string): string[] {
  return working(harness, taskId)
    .filter((text) => text.includes("/a/"))
    .map((text) => {
      const url = /^\[Transcript\]\((https?:\/\/[^\s)]+)\)$/.exec(text)?.[1];
      if (!url) throw new Error(`a link posted unlabelled: ${text}`);
      return url;
    });
}

/**
 * A transcript read through its link's stream, as a reader would: its
 * entries, the status it settled in, and each frame's id. Read once the run
 * has ended, so the stream settles rather than waiting out its window.
 */
async function transcriptOf(
  link: string,
  lastEventId?: string
): Promise<{
  status: number | undefined;
  entries: ArtifactEntry[];
  settled: string | null;
  ids: string[];
}> {
  const response = await handleArtifactRoute(
    new Request(`${link}/events`, {
      headers: lastEventId ? { "last-event-id": lastEventId } : {}
    }),
    testEnv as unknown as ArtifactsEnv
  );
  const read = {
    status: response?.status,
    entries: [] as ArtifactEntry[],
    settled: null as string | null,
    ids: [] as string[]
  };
  if (response?.status !== 200) return read;
  for (const frame of (await response.text()).split("\n\n")) {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    const id = /^id: (.+)$/m.exec(frame)?.[1];
    if (id) read.ids.push(id);
    if (event === "entry")
      read.entries.push(JSON.parse(data!) as ArtifactEntry);
    if (event === "settled") {
      read.settled = (JSON.parse(data!) as { status: string }).status;
    }
  }
  return read;
}

/**
 * An instance that has already ended, for a job seeded straight into the
 * ledger: its reports are refused and dropped, as a stopped task's are.
 */
async function endedInstance(): Promise<string> {
  const id = crypto.randomUUID();
  await testEnv.TEST_BAD_TASK.create({ id, params: {} as TaskParams });
  await until(
    "the instance to end",
    async () => (await testEnv.TEST_BAD_TASK.get(id)).status(),
    (s) => s.status === "errored"
  );
  return id;
}

/**
 * A working job, accepted straight into the ledger, whose start already ran:
 * nothing of it is live in a session.
 */
function seedJob(instance: TestAgent, workflowId: string): StepJob {
  const taskId = crypto.randomUUID();
  const job: StepJob = {
    stepJobId: `${taskId}:main`,
    taskId,
    contextId: crypto.randomUUID(),
    input: "seeded",
    attempt: 1,
    caller: "",
    identity: { key: "k" },
    jku: "https://agent.test/.well-known/jwks.json",
    workflow: { name: "TEST_BAD_TASK", id: workflowId },
    host: { binding: "TEST_HOST", name: instance.name },
    agent: { binding: "TEST_AGENT", name: instance.name }
  };
  // As opening its session would have.
  instance.harnessPin.claim(SCRIPTED_HARNESS);
  instance.ledger.accept(job, job.input);
  instance.ledger.endOp(`stepjob:${job.stepJobId}`, null);
  instance.ledger.markWorking(job.stepJobId);
  return job;
}

/**
 * A job started on the agent directly, reporting to `workflowId`: nothing pulls
 * its reports, so what reaches the agent of its session was pushed.
 */
function directJob(scope: string, input: string, workflowId: string): StepJob {
  const taskId = crypto.randomUUID();
  return {
    stepJobId: `${taskId}:main`,
    taskId,
    contextId: crypto.randomUUID(),
    input,
    attempt: 1,
    caller: "",
    identity: { key: scope },
    jku: "https://agent.test/.well-known/jwks.json",
    workflow: { name: "TEST_BAD_TASK", id: workflowId },
    host: { binding: "TEST_HOST", name: scope },
    agent: { binding: "TEST_AGENT", name: scope }
  };
}

function reportsOf(job: JobDebug): string[] {
  return job.reports.map((r) => r.report.kind);
}

describe("a one-step task", () => {
  it("accepts a turn and calls back exactly once", async () => {
    const { harness, debug, settled } = harnessFor("accept");
    using _ = harness.interceptGate();

    const accepted = await harness.send("echo:hello there");
    expect(String(accepted.status.state)).toContain("SUBMITTED");

    const done = await harness.waitForTerminal(accepted.id);
    expect(done.state).toBe("TASK_STATE_COMPLETED");
    expect(done.text).toBe("hello there");
    await pause(300);
    expect(terminals(harness, accepted.id)).toHaveLength(1);
    // Idle with nothing open, and finished on its workflow's word.
    expect(reportsOf(await debug(accepted.id))).toEqual(["idle"]);
    // The host's end-of-task notice reaches the agent that ran the job.
    expect(
      await until(
        "the notice",
        () => settled(accepted.id),
        (states) => states.length > 0
      )
    ).toEqual([TaskState.TASK_STATE_COMPLETED]);
  });

  it("runs one job for a redelivered messageId", async () => {
    const { harness } = harnessFor("redeliver");
    using _ = harness.interceptGate();

    const first = await sendAs(harness, "gk-m1", "echo:said once");
    const second = await sendAs(harness, "gk-m1", "echo:said once");
    expect(second).toBe(first);

    await harness.waitForTerminal(first);
    await pause(500);
    expect(terminals(harness, first)).toHaveLength(1);
  });

  it("fails a task when the turn errors, and its retry errors too", async () => {
    const { harness } = harnessFor("error");
    using _ = harness.interceptGate();

    const accepted = await harness.send("boom");
    const failed = await harness.waitForTerminal(accepted.id);
    expect(failed.state).toBe("TASK_STATE_FAILED");
    expect(failed.text).toBe(COPY.failed);
  });

  it("answers an RPC on a cold host", async () => {
    const { host } = harnessFor("cold");
    await expect(host.getTask("no-such-task")).resolves.toBeNull();
  });

  /** Stored reasoning is counted toward compaction and read by nobody. */
});

describe("cancellation", () => {
  it("cancels a turn that is still running, and never calls back as done", async () => {
    const { harness, debug, host, settled } = harnessFor("cancel");
    using _ = harness.interceptGate();

    const accepted = await harness.send("wait:20");
    await until(
      "the turn to start",
      () => debug(accepted.id),
      (d) => d.row?.state === "working"
    );
    await cancel(harness, accepted.id);
    await until(
      "the job to stop",
      () => debug(accepted.id),
      (d) => d.row?.state === "canceled"
    );
    await until(
      "the notice",
      () => settled(accepted.id),
      (states) => states.length > 0
    );
    expect(await settled(accepted.id)).toEqual([TaskState.TASK_STATE_CANCELED]);
    expect(terminals(harness, accepted.id)).toHaveLength(0);

    // A replayed cancel answers with the task and stops nothing twice.
    expect(await host.cancelTask(accepted.id)).not.toBeNull();
    await pause(500);
    expect(await settled(accepted.id)).toEqual([TaskState.TASK_STATE_CANCELED]);
  });
});

describe("a message to a busy context", () => {
  it("is steered in at the run's next step, and both tasks take the run's reply", async () => {
    const { harness, debug, holding, release, messages } = harnessFor("steer");
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();

    // Its first turn parks until released, and the input that joins it waits
    // for the run's next one.
    const first = await harness.send("hold:s", { contextId });
    await until("the hold", holding, (keys) => keys.includes("s"));
    const second = await harness.send("echo:second", { contextId });
    await until(
      "the steer accepted",
      () => debug(second.id),
      (d) => d.ops.some((o) => o.state === "accepted")
    );

    await release("s");
    expect((await harness.waitForTerminal(first.id)).text).toBe("second");
    expect((await harness.waitForTerminal(second.id)).text).toBe("second");
    const transcript = await messages(first.id);
    expect(
      transcript.filter((m) => m.role === "user").map((m) => m.text)
    ).toEqual(["hold:s", "echo:second"]);
    expect((await debug(first.id)).ops[0]?.runId).toBe(
      (await debug(second.id)).ops[0]?.runId
    );
  });
});

describe("asking the caller", () => {
  it("parks on a question, and completes once it is answered", async () => {
    const { harness } = harnessFor("ask");
    using _ = harness.interceptGate();

    const accepted = await harness.send("ask:which one?");
    const [parked] = await asked(harness, accepted.id);
    const question = questionOf(parked);
    expect(question.requestId.startsWith(`${accepted.id}:main:`)).toBe(true);
    expect(choiceOf(question)).toEqual({
      kind: "choice",
      id: "q1",
      prompt: "which one?",
      options: [
        { id: "q1.o1", label: "Yes" },
        { id: "q1.o2", label: "No" }
      ]
    });
    expect(terminals(harness, accepted.id)).toHaveLength(0);

    await harness.answer(
      accepted.id,
      question.requestId,
      firstOption(question),
      { words: "Yes" }
    );
    const done = await harness.waitForTerminal(accepted.id);
    // The words the gate sent, not the ids the data part carried.
    expect(done.text).toBe("Yes");
    expect(terminals(harness, accepted.id)).toHaveLength(1);
  });

  /**
   * Refused out loud: a gate told nothing would show the question
   * answered while the task waits on, until something cancels it.
   */
  it.each<[string, Record<string, HitlAnswer>, RegExp]>([
    [
      "an option the question never offered",
      { q1: { optionIds: ["q1.o9"] } },
      /offers no option "q1\.o9"/
    ],
    [
      "two options of a question that takes one",
      { q1: { optionIds: ["q1.o1", "q1.o2"] } },
      /takes one option/
    ],
    ["no answer to a question", {}, /"q1" has no answer/],
    [
      "an answer to a question never asked",
      { q1: { text: "yes" }, q9: { text: "?" } },
      /no question "q9"/
    ]
  ])(
    "refuses a reply with %s, and stays parked",
    async (_label, answers, why) => {
      const { harness, debug } = harnessFor("bad-answer");
      using _ = harness.interceptGate();

      const accepted = await harness.send("ask:which one?");
      const [parked] = await asked(harness, accepted.id);
      await expect(
        harness.answer(accepted.id, questionOf(parked).requestId, answers, {
          words: "an answer"
        })
      ).rejects.toThrow(why);
      await pause(500);

      expect((await debug(accepted.id)).row?.open).toHaveLength(1);
      expect(terminals(harness, accepted.id)).toHaveLength(0);
    }
  );

  /** What the thread shows of a task, in the order it was posted. */
  const posted = (harness: AgentHarness, taskId: string) =>
    harness.callbacks
      .filter((c) => c.taskId === taskId)
      .flatMap((c) => {
        const question = questionIn(c);
        if (question) return [`? ${choiceOf(question).prompt}`];
        return c.text || c.state !== "TASK_STATE_WORKING"
          ? [c.text || c.state]
          : [];
      });

  it("puts the question below the words its run ends on, however long they take", async () => {
    const { harness, debug, holding, release } = harnessFor("ask-last");
    using _ = harness.interceptGate();

    // A model writes its closing words after it asked, seconds later: a
    // question sent as it was asked would be in the thread before them.
    const accepted = await harness.send("askhold:which one?");
    await until("the turn past its ask", holding, (keys) => keys.length > 0);
    await pause(500);
    await release("which one?");
    await until(
      "the task waiting on its question",
      () => posted(harness, accepted.id),
      (lines) => lines.includes("TASK_STATE_INPUT_REQUIRED")
    );
    expect(posted(harness, accepted.id)).toEqual([
      "held which one?",
      "? which one?",
      "TASK_STATE_INPUT_REQUIRED"
    ]);
    // In one report, so a pull or a restart between the two cannot part them.
    const { reports } = await debug(accepted.id);
    expect(reports[0]?.report).toMatchObject({
      kind: "asked",
      said: { text: "held which one?" }
    });
  });

  it("asks while the turn goes on, once it was held its time, and steers the answer in", async () => {
    const { harness, stub, debug, holding, release } = harnessFor("ask-work");
    using _ = harness.interceptGate();

    const accepted = await harness.send("askhold:which one?");
    await until("the turn at work", holding, (keys) => keys.length > 0);
    expect(posted(harness, accepted.id)).toEqual([]);
    await stub().passAskHold(`${accepted.id}:main`);
    const [parked] = await asked(harness, accepted.id);
    expect((await debug(accepted.id)).row?.state).toBe("working");
    expect(await holding()).toEqual(["which one?"]);

    const question = questionOf(parked);
    await harness.answer(
      accepted.id,
      question.requestId,
      firstOption(question),
      { words: "Yes" }
    );
    await until(
      "the answer in the run",
      () => debug(accepted.id),
      (d) => d.ops.length === 2 && d.row?.open.length === 0
    );
    await release("which one?");
    expect((await harness.waitForTerminal(accepted.id)).text).toBe("Yes");
    const { ops } = await debug(accepted.id);
    expect(new Set(ops.map((op) => op.runId)).size).toBe(1);
    // Asked once: the turn's end had nothing left to ask.
    expect(
      posted(harness, accepted.id).filter((line) => line.startsWith("?"))
    ).toEqual(["? which one?"]);
  });

  it("parks only the task that asked, of two a run ends", async () => {
    const { harness, debug, holding, release } = harnessFor("ask-shared");
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();

    const first = await harness.send("hold:k", { contextId });
    await until("the run", holding, (keys) => keys.includes("k"));
    const second = await harness.send("ask:which one?", { contextId });
    await until(
      "the second in the run",
      () => debug(second.id),
      (d) => d.ops.length === 1
    );
    await release("k");

    // Each task ends on what the run ended on.
    expect((await harness.waitForTerminal(first.id)).text).toBe(ASKED_REPLY);
    await asked(harness, second.id);
    expect((await debug(second.id)).row?.open).toHaveLength(1);
    expect(posted(harness, first.id).join()).not.toContain("?");
    expect(terminals(harness, second.id)).toHaveLength(0);
  });

  it.each([
    ["at its end", false],
    ["while its turn goes on", true]
  ])(
    "parks the task that asked, and not one that joined the turn since, %s",
    async (_label, due) => {
      const { harness, stub, debug, holding, release } =
        harnessFor("ask-joined");
      using _ = harness.interceptGate();
      const contextId = crypto.randomUUID();

      const first = await harness.send("askhold:which one?", { contextId });
      await until("the turn past its ask", holding, (keys) => keys.length > 0);
      const second = await harness.send("echo:b", { contextId });
      await until(
        "the second accepted",
        () => debug(second.id),
        (d) => d.ops[0]?.state === "accepted"
      );
      await stub().foldWaiting(`${first.id}:main`);
      await until(
        "the second in the turn",
        () => debug(second.id),
        (d) => d.ops[0]?.state === "folded"
      );
      if (due) {
        await stub().passAskHold(`${first.id}:main`);
        await asked(harness, first.id);
      }
      await release("which one?");

      expect((await harness.waitForTerminal(second.id)).text).toBe(
        "held which one?"
      );
      await asked(harness, first.id);
      expect((await debug(first.id)).row?.open).toHaveLength(1);
      expect(posted(harness, second.id).join()).not.toContain("? which");
      expect(terminals(harness, first.id)).toHaveLength(0);
    }
  );

  it("asks nothing for a run that failed first", async () => {
    const { harness } = harnessFor("ask-boom");
    using _ = harness.interceptGate();

    const accepted = await harness.send("askboom:which one?");
    // Its retry asks and fails the same.
    expect((await harness.waitForTerminal(accepted.id)).state).toBe(
      "TASK_STATE_FAILED"
    );
    expect(posted(harness, accepted.id).join()).not.toContain("?");
  });

  it("takes a typed answer in place of an option", async () => {
    const { harness } = harnessFor("typed");
    using _ = harness.interceptGate();

    const accepted = await harness.send("ask:which one?");
    const [parked] = await asked(harness, accepted.id);
    await harness.answer(accepted.id, questionOf(parked).requestId, {
      q1: { text: "neither, the third" }
    });
    expect((await harness.waitForTerminal(accepted.id)).text).toBe(
      "neither, the third"
    );
  });

  /**
   * Anyone the gate lets answer may, so the turn is the gate's words, which say
   * who answered the way every turn it sends does.
   */
  it("reads an answer in the gate's words, which say who gave it", async () => {
    const { harness } = harnessFor("answered-by");
    using _ = harness.interceptGate();

    const accepted = await harness.send("ask:which one?");
    const [parked] = await asked(harness, accepted.id);
    const words = '<turn from="Bob" id="U2">the third</turn>';
    await harness.answer(
      accepted.id,
      questionOf(parked).requestId,
      { q1: { text: "the third" } },
      { answeredBy: "U2", words }
    );
    expect((await harness.waitForTerminal(accepted.id)).text).toBe(words);
  });

  it("asks several questions in one call, and reads every answer in one message", async () => {
    const { harness } = harnessFor("form");
    using _ = harness.interceptGate();

    const accepted = await harness.send("form:");
    const [parked] = await asked(harness, accepted.id);
    const question = questionOf(parked);
    expect(question.prompt).toBe("Before I start:");
    expect(question.questions).toEqual([
      {
        kind: "choice",
        id: "q1",
        prompt: "Which database?",
        header: "Database",
        options: [
          {
            id: "q1.o1",
            label: "Postgres",
            description: "The one in production."
          },
          { id: "q1.o2", label: "SQLite" }
        ]
      },
      {
        kind: "choice",
        id: "q2",
        prompt: "Which checks must pass?",
        multiple: true,
        options: [
          { id: "q2.o1", label: "lint" },
          { id: "q2.o2", label: "test" }
        ]
      },
      { kind: "text", id: "q3", prompt: "What should it be called?" }
    ]);

    const words = [
      "Database\nPostgres",
      "Which checks must pass?\nlint, test\nand typecheck",
      "What should it be called?\nforms"
    ].join("\n\n");
    await harness.answer(
      accepted.id,
      question.requestId,
      {
        q1: { optionIds: ["q1.o1"] },
        q2: { optionIds: ["q2.o1", "q2.o2"], text: "and typecheck" },
        q3: { text: "forms" }
      },
      { words }
    );
    expect((await harness.waitForTerminal(accepted.id)).text).toBe(words);
  });

  it("ignores a reply naming a question this task never asked", async () => {
    const { harness, debug } = harnessFor("foreign");
    using _ = harness.interceptGate();

    const accepted = await harness.send("ask:which one?");
    await asked(harness, accepted.id);
    await harness.answer(accepted.id, "another-question", {
      q1: { optionIds: ["q1.o1"] }
    });
    await pause(500);

    expect((await debug(accepted.id)).row?.open).toHaveLength(1);
    expect(terminals(harness, accepted.id)).toHaveLength(0);
  });

  it("tells the model a question expired, and finishes on what it says", async () => {
    const { harness, debug } = harnessFor("expire");
    using _ = harness.interceptGate();

    const accepted = await harness.send("ask:which one?");
    const [parked] = await asked(harness, accepted.id);
    await harness.timeout(accepted.id, questionOf(parked).requestId);

    const done = await harness.waitForTerminal(accepted.id);
    expect(done.state).toBe("TASK_STATE_COMPLETED");
    expect(done.text).toBe(
      'Nobody answered "which one?" before it expired. Go on without the answer, or ask again.'
    );
    expect((await debug(accepted.id)).row?.open).toEqual([]);
  });
});

describe("asking the caller to approve an artifact", () => {
  type Stub = ReturnType<typeof harnessFor>["stub"];

  /** A plan this identity wrote, and how a script names its first version. */
  async function plan(stub: Stub, content = "the plan") {
    const created = await stub().artifactCreate("spec", {
      title: "Plan",
      content
    });
    if (!created.ok) throw new Error(created.reason);
    return { ...created, ask: `${created.artifact}@${created.version}` };
  }

  async function approvalOf(stub: Stub, artifact: string) {
    const read = await stub().artifactRead("spec", { artifact });
    if (!read.ok) throw new Error(read.reason);
    return read.approved;
  }

  const approvedOf = async (stub: Stub, artifact: string) =>
    (await approvalOf(stub, artifact))?.version ?? null;

  /** The person's words, then what the agent recorded of them. */
  const marked = (words: string, version: string) =>
    `${words}\n\nThe answer to "Approve this?" marked version ${version} approved. An edit after it makes a new version, which needs approving again.`;

  it("parks on an approval naming the version, with its link at that version", async () => {
    const { harness, stub } = harnessFor("approve-park");
    using _ = harness.interceptGate();
    const { artifact, version, ask } = await plan(stub);

    const accepted = await harness.send(`approve-artifact:${ask}`);
    const [parked] = await asked(harness, accepted.id);
    expect(questionOf(parked).questions).toEqual([
      {
        kind: "approval",
        id: "q1",
        prompt: "Approve this?",
        artifact: {
          id: `${artifact}@${version}`,
          url: expect.stringMatching(
            new RegExp(
              `^https?://[^/]+/a/document/[\\w-]+\\.[\\w-]+\\.[\\w-]+\\?version=${version}$`
            )
          )
        }
      }
    ]);
  });

  it("marks the version approved by who answered, and tells the model", async () => {
    const { harness, stub } = harnessFor("approve-yes");
    using _ = harness.interceptGate();
    const { artifact, version, ask } = await plan(stub);

    const accepted = await harness.send(`approve-artifact:${ask}`);
    const [parked] = await asked(harness, accepted.id);
    const before = Date.now();
    await harness.answer(
      accepted.id,
      questionOf(parked).requestId,
      { q1: { optionIds: ["approve"] } },
      { answeredBy: "U04ABC", words: "Approved" }
    );

    expect((await harness.waitForTerminal(accepted.id)).text).toBe(
      marked("Approved", version)
    );
    // A commit's time is to the second.
    const approval = await approvalOf(stub, artifact);
    expect(approval).toEqual({ version, by: "U04ABC", at: expect.any(Number) });
    expect(approval!.at).toBeGreaterThanOrEqual(
      Math.floor(before / 1000) * 1000
    );
  });

  /**
   * The person approves what they were shown. An edit landing while the
   * question is out makes a new live version, and the approval stays on the
   * one asked about.
   */
  it("approves the version it asked about, not one edited in since", async () => {
    const { harness, stub } = harnessFor("approve-version");
    using _ = harness.interceptGate();
    const { artifact, version, ask } = await plan(stub);

    const accepted = await harness.send(`approve-artifact:${ask}`);
    const [parked] = await asked(harness, accepted.id);
    const edited = await stub().artifactEdit("spec", {
      artifact,
      base_version: version,
      edits: [{ old_text: "the plan", new_text: "a later plan" }]
    });
    expect(edited.ok).toBe(true);
    await harness.answer(accepted.id, questionOf(parked).requestId, {
      q1: { optionIds: ["approve"] }
    });
    await harness.waitForTerminal(accepted.id);

    const read = await stub().artifactRead("spec", { artifact });
    expect(read).toMatchObject({
      ok: true,
      approved: { version },
      live: edited.ok ? edited.version : "",
      text: "a later plan"
    });
  });

  /**
   * A workflow relays an answer again after a cut it cannot see past. Once
   * the request is answered, the relay changes nothing, so a later approval
   * keeps the mark.
   */
  it("keeps a later approval when an earlier answer is relayed again", async () => {
    const { harness, stub } = harnessFor("approve-relay");
    using _ = harness.interceptGate();
    const { artifact, version, ask } = await plan(stub);
    const approve: Record<string, HitlAnswer> = {
      q1: { optionIds: ["approve"] }
    };

    const first = await harness.send(`approve-artifact:${ask}`);
    const [parked] = await asked(harness, first.id);
    await harness.answer(first.id, questionOf(parked).requestId, approve);
    await harness.waitForTerminal(first.id);

    const edited = await stub().artifactEdit("spec", {
      artifact,
      base_version: version,
      edits: [{ old_text: "the plan", new_text: "a later plan" }]
    });
    if (!edited.ok) throw new Error(edited.reason);
    const second = await harness.send(
      `approve-artifact:${artifact}@${edited.version}`
    );
    const [again] = await asked(harness, second.id);
    await harness.answer(second.id, questionOf(again).requestId, approve);
    await harness.waitForTerminal(second.id);
    expect(await approvedOf(stub, artifact)).toBe(edited.version);

    await stub().answerStepJob(
      `${first.id}:main`,
      questionOf(parked).requestId,
      approve,
      "Approved"
    );
    expect(await approvedOf(stub, artifact)).toBe(edited.version);
  });

  /**
   * An answer marked, whose input then failed to go in, is relayed while the
   * request is still open: the relay reads the mark it made rather than
   * making it again over an approval that landed in between.
   */
  it("marks an answer once, however often it is relayed", async () => {
    const { agent, stub } = harnessFor("approve-once");
    const { artifact, version } = await plan(stub);
    const edited = await stub().artifactEdit("spec", {
      artifact,
      base_version: version,
      edits: [{ old_text: "the plan", new_text: "a later plan" }]
    });
    if (!edited.ok) throw new Error(edited.reason);

    await runInDurableObject(agent, async (instance: TestAgent) => {
      const store = instance.artifactStore;
      expect(
        await store.approveOnce("job:r1:q1", artifact, version, "U01")
      ).toBe(true);
      expect(
        await store.approveOnce("job:r2:q1", artifact, edited.version, "U01")
      ).toBe(true);
      expect(
        await store.approveOnce("job:r1:q1", artifact, version, "U01")
      ).toBe(true);
    });
    expect(await approvedOf(stub, artifact)).toBe(edited.version);
  });

  /**
   * A first relay that pushed and stopped before recording it, relayed again
   * after a later answer marked the artifact: the later mark stands.
   */
  it("keeps a later approval when an interrupted one is relayed again", async () => {
    const { agent, stub } = harnessFor("approve-interrupted");
    const { artifact, version } = await plan(stub);
    const edited = await stub().artifactEdit("spec", {
      artifact,
      base_version: version,
      edits: [{ old_text: "the plan", new_text: "a later plan" }]
    });
    if (!edited.ok) throw new Error(edited.reason);

    await runInDurableObject(agent, async (instance: TestAgent) => {
      const store = instance.artifactStore;
      expect(
        await store.approveOnce("job:r0:q1", artifact, version, "U01")
      ).toBe(true);
      instance.sql`INSERT INTO da_artifact_approvals (answer, repo, marked, at)
        VALUES ('job:r1:q1', ${artifact}, NULL, ${Date.now()})`;
      expect(
        await store.approveOnce("job:r2:q1", artifact, edited.version, "U01")
      ).toBe(true);
      expect(
        await store.approveOnce("job:r1:q1", artifact, version, "U01")
      ).toBe(false);
    });
    expect(await approvedOf(stub, artifact)).toBe(edited.version);
  });

  it("marks nothing for a rejection or a comment", async () => {
    const { harness, stub } = harnessFor("approve-no");
    using _ = harness.interceptGate();
    const { artifact, ask } = await plan(stub);

    const rejected = await harness.send(`approve-artifact:${ask}`);
    const [first] = await asked(harness, rejected.id);
    await harness.answer(
      rejected.id,
      questionOf(first).requestId,
      { q1: { optionIds: ["reject"] } },
      { words: "Rejected" }
    );
    expect((await harness.waitForTerminal(rejected.id)).text).toBe(
      'Rejected\n\nThe answer to "Approve this?" was a rejection: no version is marked approved by it.'
    );

    const commented = await harness.send(`approve-artifact:${ask}`);
    const [second] = await asked(harness, commented.id);
    await harness.answer(commented.id, questionOf(second).requestId, {
      q1: { text: "leave the tests alone" }
    });
    expect((await harness.waitForTerminal(commented.id)).text).toBe(
      'leave the tests alone\n\nThe answer to "Approve this?" was a comment, neither approving nor rejecting: no version is marked approved by it.'
    );

    expect(await approvedOf(stub, artifact)).toBeNull();
  });

  it("marks only the approval of a form that also asks a choice", async () => {
    const { harness, stub } = harnessFor("approve-form");
    using _ = harness.interceptGate();
    const { artifact, version, ask } = await plan(stub);

    const accepted = await harness.send(`approve-form:${ask}`);
    const [parked] = await asked(harness, accepted.id);
    const question = questionOf(parked);
    expect(question.questions.map((q) => q.kind)).toEqual([
      "choice",
      "approval"
    ]);
    const words = "Which merge?\nRebase\n\nApprove this?\nApproved\nship it";
    await harness.answer(
      accepted.id,
      question.requestId,
      {
        q1: { optionIds: ["q1.o2"] },
        q2: { optionIds: ["approve"], text: "ship it" }
      },
      { words }
    );

    expect((await harness.waitForTerminal(accepted.id)).text).toBe(
      marked(words, version)
    );
    expect(await approvedOf(stub, artifact)).toBe(version);
  });

  /**
   * Nothing is parked, and the turn does not end on the call: the call fails,
   * and the model reads why and carries on in the same turn.
   */
  it.each([
    [
      "one it does not know",
      async () => `a-${"0".repeat(20)}@${"0".repeat(40)}`
    ],
    [
      "a version the artifact does not have",
      async (stub: Stub) => `${(await plan(stub)).artifact}@${"0".repeat(40)}`
    ],
    // A caller holding a link somebody shared with it names that artifact in
    // an approval of its own.
    [
      "one another identity wrote",
      async () => (await plan(harnessFor("approve-elsewhere").stub)).ask
    ]
  ])("tells the model it cannot ask about %s", async (_label, make) => {
    const { harness, stub } = harnessFor("approve-refused");
    using _ = harness.interceptGate();
    const ask = await make(stub);

    const accepted = await harness.send(`approve-artifact:${ask}`);
    const done = await harness.waitForTerminal(accepted.id);

    expect(done.state).toBe("TASK_STATE_COMPLETED");
    expect(done.text).toContain(UNAPPROVABLE_ARTIFACT);
    expect(
      harness.callbacks.some(
        (c) =>
          c.taskId === accepted.id && c.state === "TASK_STATE_INPUT_REQUIRED"
      )
    ).toBe(false);
  });

  it("tells the model an approval names the version it asks about", async () => {
    const { harness, stub } = harnessFor("approve-unversioned");
    using _ = harness.interceptGate();
    const { artifact } = await plan(stub);

    const accepted = await harness.send(`approve-artifact:${artifact}`);
    const done = await harness.waitForTerminal(accepted.id);

    expect(done.text).toMatch(/names its artifact and the version/);
    expect(await approvedOf(stub, artifact)).toBeNull();
  });

  /**
   * The stranger's attempt from the asking end: the owner's artifact is left
   * as it was, with nothing marked approved.
   */
  it("leaves another identity's artifact unmarked when a caller tries to approve it", async () => {
    const owner = harnessFor("approve-owner");
    const stranger = harnessFor("approve-stranger");
    using _ = stranger.harness.interceptGate();
    const { artifact, ask } = await plan(owner.stub);

    const accepted = await stranger.harness.send(`approve-artifact:${ask}`);
    await stranger.harness.waitForTerminal(accepted.id);

    expect(await approvedOf(owner.stub, artifact)).toBeNull();
  });

  /** An approval's id is `<artifact>@<version>`: anything else marks nothing. */
  it("reads no version from an id that names none", () => {
    expect(askedVersion("a-1@abc")).toEqual({
      artifact: "a-1",
      version: "abc"
    });
    expect(askedVersion("plan-1")).toBeNull();
    expect(askedVersion("@abc")).toBeNull();
    expect(askedVersion("a-1@")).toBeNull();
  });
});

describe("background work", () => {
  it("keeps the job working until the run reports, then answers once", async () => {
    const { harness, debug } = harnessFor("bg");
    using _ = harness.interceptGate();

    const accepted = await harness.send("bgdelegate:sleep:1");
    const done = await harness.waitForTerminal(accepted.id);

    // The sentence before the call, pushed through the host as it started.
    expect(working(harness, accepted.id)).toContain(
      "Started in the background."
    );
    expect(done.state).toBe("TASK_STATE_COMPLETED");
    expect(done.text).toContain("child did: sleep:1");
    await pause(300);
    expect(terminals(harness, accepted.id)).toHaveLength(1);

    const state = await debug(accepted.id);
    expect(state.work).toEqual([
      expect.objectContaining({ kind: "detached", open: false, settled: true })
    ]);
    expect(reportsOf(state)).toEqual(["idle"]);
  });

  it("settles only once every run has reported", async () => {
    const { harness } = harnessFor("bg-two");
    using _ = harness.interceptGate();

    const accepted = await harness.send("bgdelegate2:sleep:1|sleep:4");
    await until(
      "the first run to report",
      () => working(harness, accepted.id),
      (texts) => texts.some((t) => t.includes("child did: sleep:1"))
    );
    expect(terminals(harness, accepted.id)).toHaveLength(0);

    const done = await harness.waitForTerminal(accepted.id);
    expect(done.text).toContain("child did: sleep:4");
    expect(terminals(harness, accepted.id)).toHaveLength(1);
  });
});

/**
 * One page per session run: two runs at once never interleave on one, and each
 * puts its own link in the thread, once.
 */
describe("a run's transcript", () => {
  /**
   * One page per run, whichever of its runs of work wrote: the link goes to the
   * thread once, and each writer's notes are told apart by their label.
   */
  it("is the run's, one link for every run of work in it, and settles with the run", async () => {
    const { harness } = harnessFor("pages-two");
    using _ = harness.interceptGate();

    const accepted = await harness.send("bgdelegate2:sleep:1|sleep:2");
    await harness.waitForTerminal(accepted.id);
    const links = transcriptLinks(harness, accepted.id);
    expect(links).toHaveLength(1);
    const read = await transcriptOf(links[0]!);
    expect(read.settled).toBe("completed");
    const labels = new Set(read.entries.map((entry) => entry.label));
    expect(labels.size).toBe(2);
    expect(
      read.entries
        .filter((entry) => entry.text.startsWith("working on"))
        .map((entry) => entry.text)
        .sort()
    ).toEqual(["working on sleep:1", "working on sleep:2"]);
  });

  it("is a new link for each run, reading only its own run's notes", async () => {
    const { harness } = harnessFor("pages-runs");
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();

    const first = await harness.send("delegate:sleep:1", { contextId });
    await harness.waitForTerminal(first.id);
    const second = await harness.send("delegate:sleep:2", { contextId });
    await harness.waitForTerminal(second.id);

    const [one] = transcriptLinks(harness, first.id);
    const [two] = transcriptLinks(harness, second.id);
    expect(one).not.toBe(two);
    // The first run's page reads on through the second's events, and keeps
    // none of them.
    expect(
      (await transcriptOf(one!)).entries.map((entry) => entry.text)
    ).toEqual(["working on sleep:1", "ran sleep:1", "child did: sleep:1"]);
    expect(
      (await transcriptOf(two!)).entries.map((entry) => entry.text)
    ).toEqual(["working on sleep:2", "ran sleep:2", "child did: sleep:2"]);
  });

  it("is the run's notes as markdown to a reader that did not ask for HTML", async () => {
    const { harness } = harnessFor("pages-markdown");
    using _ = harness.interceptGate();

    const accepted = await harness.send("delegate:sleep:1");
    await harness.waitForTerminal(accepted.id);
    const [link] = transcriptLinks(harness, accepted.id);
    const response = await handleArtifactRoute(
      new Request(link!, { headers: { accept: "text/markdown" } }),
      testEnv as unknown as ArtifactsEnv
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toMatch(/^text\/markdown/);
    const text = await response!.text();
    expect(text).toContain("working on sleep:1");
    expect(text).toContain("completed");
  });

  /** A link names its run, which the identity may no longer hold. */
  it("opens nothing for a run its identity does not know", async () => {
    const { harness } = harnessFor("pages-gone");
    using _ = harness.interceptGate();

    const accepted = await harness.send("delegate:sleep:1");
    await harness.waitForTerminal(accepted.id);
    const [link] = transcriptLinks(harness, accepted.id);
    const origin = link!.slice(0, link!.lastIndexOf("/a/"));
    const { exp, ...claims } = decodeJwt(link!.split("/a/transcript/")[1]!);
    const elsewhere = artifactViewerUrl(
      origin,
      "transcript",
      await signLink(
        testEnv.A2A_SIGNING_KEY,
        { ...claims, runId: "run:never-held" } as LinkClaims,
        exp! * 1000
      )
    );

    expect((await transcriptOf(link!)).status).toBe(200);
    expect((await transcriptOf(elsewhere)).status).toBe(404);
    const page = await handleArtifactRoute(
      new Request(elsewhere, { headers: { accept: "text/markdown" } }),
      testEnv as unknown as ArtifactsEnv
    );
    expect(page?.status).toBe(404);
  });

  /**
   * A reader that loses the stream reconnects from the last id it was given.
   * Whichever that was, the reconnect still learns how the run ended.
   */
  it("settles a reader that reconnects from any id it was given", async () => {
    const { harness } = harnessFor("pages-reconnect");
    using _ = harness.interceptGate();

    const accepted = await harness.send("delegate:sleep:3");
    const link = await vi.waitFor(
      () => {
        const [found] = transcriptLinks(harness, accepted.id);
        if (!found) throw new Error("no link yet");
        return found;
      },
      { timeout: 30_000, interval: 50 }
    );
    // Read while the run is live, so ids go out before its end.
    const live = await transcriptOf(link);
    expect(live.settled).toBe("completed");
    expect(live.ids.length).toBeGreaterThan(0);
    for (const id of live.ids) {
      expect((await transcriptOf(link, id)).settled).toBe("completed");
    }
  });

  /** A writer's note key is its own: another's under the same key is another note. */

  it("resumes a reader from the last entry it had", async () => {
    const { harness } = harnessFor("pages-resume");
    using _ = harness.interceptGate();

    const accepted = await harness.send("delegate:sleep:1");
    await harness.waitForTerminal(accepted.id);
    const [link] = transcriptLinks(harness, accepted.id);
    const whole = await transcriptOf(link!);
    const resumed = await transcriptOf(
      link!,
      String(whole.entries[0]!.sequence)
    );
    expect(resumed.entries).toEqual(whole.entries.slice(1));
    expect(resumed.settled).toBe("completed");
  });

  /**
   * A card can be as large as a note's detail allows, and the identity does
   * nothing with one, so a note reaches it without its card. The transcript
   * reads the whole note from the session.
   */
  it("reaches the identity without its card", async () => {
    const { harness, stub } = harnessFor("pages-push");
    using _ = harness.interceptGate();

    const accepted = await harness.send("delegate:sleep:1");
    await harness.waitForTerminal(accepted.id);
    const pushed = await stub().debugPushedNotes();
    expect(pushed.length).toBeGreaterThanOrEqual(3);
    expect(pushed.every((note) => !note.detail)).toBe(true);
    const [link] = transcriptLinks(harness, accepted.id);
    expect(
      (await transcriptOf(link!)).entries.some((entry) => entry.detail)
    ).toBe(true);
  });
});

/**
 * Nothing waits behind a question. A result that lands while the job waits on
 * the person gets its turn in its session's order, and may ask again: a job holds as
 * many questions open as it asks, each answered on its own.
 */
describe("a result that lands while the person is being asked", () => {
  it("runs as a turn of its own, and the question stays open", async () => {
    const { harness, debug } = harnessFor("bg-parked");
    using _ = harness.interceptGate();

    const accepted = await harness.send("bgask:sleep:1");
    const [parked] = await asked(harness, accepted.id);
    // The result's turn ran, and said so, while the question waited.
    await until(
      "the result's turn",
      () => working(harness, accepted.id),
      (lines) => lines.some((l) => l.includes("child did: sleep:1"))
    );
    const waiting = await until(
      "the job idle on its question",
      () => debug(accepted.id),
      (d) => d.row?.state === "idle"
    );
    const question = questionOf(parked);
    expect(waiting.row?.open).toEqual([question.requestId]);
    expect(terminals(harness, accepted.id)).toHaveLength(0);

    await harness.answer(
      accepted.id,
      question.requestId,
      firstOption(question),
      { words: "Yes" }
    );
    const done = await harness.waitForTerminal(accepted.id);
    expect(done.state).toBe("TASK_STATE_COMPLETED");
    expect(done.text).toBe("Yes");
    expect(reportsOf(await debug(accepted.id))).toEqual([
      "asked",
      "idle",
      "working",
      "idle"
    ]);
  });

  it("asks about each result as it lands, both questions open at once", async () => {
    const { harness, debug } = harnessFor("bg-asks");
    using _ = harness.interceptGate();

    const accepted = await harness.send(
      "bgdelegate2:please-ask:1|please-ask:2"
    );
    const both = (await asked(harness, accepted.id, 2)).map(questionOf);
    expect(both.map((q) => choiceOf(q).prompt).sort()).toEqual([
      "About please-ask:1?",
      "About please-ask:2?"
    ]);
    await until(
      "the job idle on both",
      () => debug(accepted.id),
      (d) => d.row?.state === "idle" && d.row.open.length === 2
    );

    // Answered in the other order: each answer reaches its own question.
    await harness.answer(
      accepted.id,
      both[1]!.requestId,
      firstOption(both[1]!)
    );
    await harness.answer(
      accepted.id,
      both[0]!.requestId,
      firstOption(both[0]!)
    );
    expect((await harness.waitForTerminal(accepted.id)).state).toBe(
      "TASK_STATE_COMPLETED"
    );
    expect((await debug(accepted.id)).row?.open).toEqual([]);
  });
});

describe("an answer relayed again", () => {
  it("takes an answer its workflow relays twice as one turn", async () => {
    const { agent, jobDebug } = harnessFor("answer");
    const ended = await endedInstance();

    const job = await runInDurableObject(agent, async (instance: TestAgent) => {
      const job = seedJob(instance, ended);
      const request: HitlRequestData = {
        type: HITL_REQUEST_TYPE,
        requestId: `${job.stepJobId}:call-1`,
        questions: [{ kind: "text", id: "q1", prompt: "Which one?" }]
      };
      instance.ledger.ask(job.stepJobId, request);
      // The workflow's step, run again after a cut it cannot see past.
      for (let n = 0; n < 2; n++) {
        await instance.answerStepJob(
          job.stepJobId,
          request.requestId,
          { q1: { text: "echo:answered" } },
          "echo:answered"
        );
      }
      return job;
    });

    const state = await until(
      "the job's reply",
      () => jobDebug(job.stepJobId),
      (d) => d.reports.length > 1
    );
    expect(reportsOf(state)).toEqual(["asked", "idle"]);
    expect(state.reports[1].report.reply).toBe("answered");
    expect(state.row?.open).toEqual([]);
  });
});

describe("a job whose input is still in a run", () => {
  /** Record each callback the instance queues, and still queue it. */
  function spyQueue(instance: TestAgent): string[] {
    const stub = instance as unknown as {
      queue(callback: string, ...rest: unknown[]): Promise<string>;
    };
    const queued: string[] = [];
    const queue = stub.queue.bind(instance);
    stub.queue = (callback, ...rest) => {
      queued.push(callback);
      return queue(callback, ...rest);
    };
    return queued;
  }

  /** Hand the job an input, as taken by a session named `session`. */
  function taken(instance: TestAgent, job: StepJob, operationId: string) {
    instance.ledger.bindContext(job.contextId, "session-1");
    instance.ledger.addOp({
      operationId,
      stepJobId: job.stepJobId,
      contextId: job.contextId,
      kind: "join",
      text: operationId
    });
    instance.ledger.acceptedOp(operationId);
  }

  it("holds a failed job's report until that run has ended", async () => {
    const { agent } = harnessFor("held-report");
    const ended = await endedInstance();

    await runInDurableObject(agent, async (instance: TestAgent) => {
      const job = seedJob(instance, ended);
      taken(instance, job, `join:${job.stepJobId}:a`);
      taken(instance, job, `join:${job.stepJobId}:b`);
      const queued = spyQueue(instance);

      // The first input's run fails; the second waits in the next run.
      await instance.harnessEvents("session-1", [
        {
          seq: 1,
          type: "run-start",
          runId: "run:1",
          operations: [`join:${job.stepJobId}:a`]
        },
        {
          seq: 2,
          type: "run-end",
          runId: "run:1",
          operations: [`join:${job.stepJobId}:a`],
          withdrawn: [],
          outcome: { status: "unanswered", reason: "the turn failed" }
        }
      ]);
      expect(instance.ledger.row(job.stepJobId)?.state).toBe("failed");
      expect(queued).not.toContain("deliverStepJobReport");
      // A redelivered start sends nothing early either, and a pull finds it
      // not yet there: a retry would start while the run goes on.
      await instance.startStepJob(job);
      expect(queued).not.toContain("deliverStepJobReport");
      expect(await instance.stepJobReports(job.stepJobId, 0)).toEqual([]);
      expect(instance.ledger.unsent()).not.toContainEqual({
        stepJobId: job.stepJobId,
        n: 0
      });

      await instance.harnessEvents("session-1", [
        {
          seq: 3,
          type: "run-start",
          runId: "run:2",
          operations: [`join:${job.stepJobId}:b`]
        },
        {
          seq: 4,
          type: "run-end",
          runId: "run:2",
          operations: [`join:${job.stepJobId}:b`],
          withdrawn: [],
          outcome: { status: "done", text: "too late" }
        }
      ]);
      expect(queued).toContain("deliverStepJobReport");
      expect(
        (await instance.stepJobReports(job.stepJobId, 0)).map(
          (event) => event.report.kind
        )
      ).toEqual(["failed"]);
    });
  });

  it("runs its task's settle hook only once that run has ended", async () => {
    const { agent } = harnessFor("held-hook");
    const ended = await endedInstance();

    await runInDurableObject(agent, async (instance: TestAgent) => {
      const job = seedJob(instance, ended);
      const op = `join:${job.stepJobId}:a`;
      taken(instance, job, op);
      await instance.harnessEvents("session-1", [
        { seq: 1, type: "run-start", runId: "run:1", operations: [op] }
      ]);
      const hooks = async () =>
        JSON.parse(await instance.debugSettled(job.taskId)) as number[];

      // The notice cancels the open job; its run is still stopping.
      await instance.stepTaskSettled(job.taskId, TaskState.TASK_STATE_FAILED);
      expect(instance.ledger.row(job.stepJobId)?.state).toBe("canceled");
      expect(await hooks()).toEqual([]);
      // A notice repeated finds the hook owed, not yet due.
      await instance.stepTaskSettled(job.taskId, TaskState.TASK_STATE_FAILED);
      expect(await hooks()).toEqual([]);

      await instance.harnessEvents("session-1", [
        {
          seq: 2,
          type: "run-end",
          runId: "run:1",
          operations: [op],
          withdrawn: [],
          outcome: { status: "unanswered", reason: RUN_ABORTED }
        }
      ]);
      expect(await hooks()).toEqual([TaskState.TASK_STATE_FAILED]);
      expect(instance.ledger.dueTaskHooks()).toEqual([]);
    });
  });
});

describe("the end of a task", () => {
  it("stops a run that the notice before it left live", async () => {
    const { scope, stub, holding, jobDebug, settled } =
      harnessFor("settle-retry");
    const job = directJob(scope, "hold:unstopped", await endedInstance());
    await stub().startStepJob(job);
    await until("the hold", holding, (keys) => keys.includes("unstopped"));
    // The first notice closed the job, and was cut before stopping its run.
    await runInDurableObject(stub(), (instance: TestAgent) => {
      instance.ledger.cancel(job.stepJobId);
    });

    await stub().stepTaskSettled(job.taskId, TaskState.TASK_STATE_FAILED);
    await until(
      "the run to stop",
      () => jobDebug(job.stepJobId),
      (d) => d.ops.every((o) => o.state === "ended")
    );
    expect(await holding()).not.toContain("unstopped");
    await until(
      "the hook",
      () => settled(job.taskId),
      (states) => states.length > 0
    );
  });
});
