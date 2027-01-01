import {
  DurableObject,
  type WorkflowEvent,
  type WorkflowStep
} from "cloudflare:workers";
import {
  HITL_APPROVE_OPTION_ID,
  HITL_REJECT_OPTION_ID
} from "@dynamicagents/g2a-protocol";
import {
  installLifecycle,
  installScheduler,
  type GuardedLifecycle,
  type LifecycleJobContext
} from "../src/alarm/index.js";
import type { TaskState } from "@a2a-js/sdk";
import { Agent, getAgentByName } from "agents";
import { handleArtifactRoute } from "../src/artifacts/route.js";
import type { AgentManifest } from "../src/a2a/card.js";
import type { ArtifactEntryDetail } from "../src/artifacts/detail.js";
import type { CoreEnv } from "../src/env.js";
import { StepAgent } from "../src/agent/agent.js";
import {
  identityToolsFor,
  type IdentityToolTarget
} from "../src/agent/identity-tools.js";
import {
  RUN_ABORTED,
  type Harness,
  type HarnessAddress,
  type HarnessEvent,
  type HarnessEventSink,
  type HarnessInput,
  type OperationResult,
  type Receipt,
  type SubmitOptions,
  type AskReceipt,
  type HarnessAsk
} from "../src/contract/harness.js";
import type {
  Definition,
  DefinitionDefaults,
  HarnessIdentity,
  HarnessSnapshot
} from "../src/contract/identity.js";
import {
  SESSION_EVENT_PAGE,
  SessionEventOutbox,
  TASK_RETENTION_MS,
  reportToStub,
  sessionRunsOn,
  type SessionOp,
  type SessionRuns
} from "../src/harness/index.js";
import type { Sql } from "../src/storage/index.js";
import { TaskHost, type A2ACopy } from "../src/task/host.js";
import { TaskWorkflow, type TaskStep } from "../src/workflow/workflow.js";
import type {
  JobEvent,
  PipelineResult,
  Reconcile,
  StepJob,
  TaskParams
} from "../src/workflow/types.js";
import { createA2AWorker, defineAgent } from "../src/worker/index.js";
import {
  ASKED,
  UNAPPROVABLE_ARTIFACT,
  askUserInputSchema
} from "../src/agent/tools.js";
import { prettifyError } from "zod";
import { TEST_TENANT } from "../src/testing/auth.js";

/**
 * The Worker under test.
 *
 * `@dynamicagents/agents-core` is a library, not a Worker, and no harness: so
 * this is the minimal host that gives the pool something to bind. A task host,
 * the pipeline it runs, step agents on a scripted harness ({@link
 * ScriptedSession}) and on a fake one ({@link FakeSession}), and core's
 * `Artifacts` object.
 *
 * Deliberately thin. Anything richer belongs in a harness's own package, where
 * its loop is the thing being tested rather than the lifecycle around it.
 */

export interface TestEnv extends CoreEnv {
  TEST_HOST: DurableObjectNamespace<TestHost>;
  TEST_AGENT: DurableObjectNamespace<TestAgent>;
  TEST_STEP_B: DurableObjectNamespace<TestStepB>;
  SCRIPTED_SESSION: DurableObjectNamespace<ScriptedSession>;
  TEST_TASK: Workflow<TaskParams>;
  TEST_BAD_TASK: Workflow<TaskParams>;
  FAKE_HOST: DurableObjectNamespace<FakeHost>;
  FAKE_AGENT: DurableObjectNamespace<FakeAgent>;
  FAKE_SESSION: DurableObjectNamespace<FakeSession>;
  ONE_STEP_HOST: DurableObjectNamespace<OneStepHost>;
  NO_MEMORY_HOST: DurableObjectNamespace<NoMemoryHost>;
  NO_MEMORY_AGENT: DurableObjectNamespace<NoMemoryAgent>;
  ONE_STEP_TASK: Workflow<TaskParams>;
}

/** Every test agent's soul, until a spec deploys others (`debugSetDefaults`). */
export const TEST_SOUL = "You are the test agent.";

export const COPY: A2ACopy = {
  failed: "Something went wrong on my side.",
  emptyReply: "I finished, but had nothing to say."
};

/**
 * Short, so a spec that loses an event sees the pull within a second or two.
 * A deployment's own are minutes: see `Reconcile`.
 */
export const RECONCILE: Reconcile = { afterMs: 1_000, maxMs: 4_000 };

/**
 * Swallow the next send of one numbered event while reporting it sent: what the
 * platform did to the report a task waited a year for. Durable, so a spec sets
 * it before the event exists.
 */
function dropsEvent(
  sql: TestAgent["sql"],
  event: { payload: unknown }
): boolean {
  sql`CREATE TABLE IF NOT EXISTS test_drops (from_ TEXT, seq INTEGER)`;
  const payload = event.payload as Partial<JobEvent> | undefined;
  if (!payload?.from || payload.seq === undefined) return false;
  return (
    sql<{ seq: number }>`DELETE FROM test_drops
      WHERE from_ = ${payload.from} AND seq = ${payload.seq}
      RETURNING seq`.length > 0
  );
}

function after(text: string, prefix: string): string | undefined {
  return text.startsWith(prefix) ? text.slice(prefix.length) : undefined;
}

// --- the scripted harness ----------------------------------------------------

/** The kind the {@link ScriptedSession} harness pins an identity to. */
export const SCRIPTED_HARNESS = "scripted";

/** The memory file a `remember:` writes. */
export const SCRIPTED_MEMORY_FILE = "MEMORY.md";

/** What a `ask:` turn answers once it has asked. */
export const ASKED_REPLY = "asked";

/** The line a background dispatch says before its turn ends. */
export const STARTED_IN_BACKGROUND = "Started in the background.";

/** How a turn of a {@link ScriptedSession} ends. */
type ScriptedStep =
  /** Now, on these words. */
  | { reply: string }
  /** Its run fails with this reason. */
  | { error: string }
  /** Once `ms` have passed, on `reply`: after acting on the world when `mark`. */
  | { waitMs: number; reply: string; mark?: boolean }
  /** Once a spec releases `key` ({@link ScriptedSession.releaseHold}). */
  | { hold: string }
  /** Once the awaited work it started finishes, on that work's result. */
  | { awaiting: string };

/** A due {@link ScriptedSession} job's payload, by its `fn`. */
interface WakePayload {
  runId: string;
  turn: number;
  reply: string;
  mark: boolean;
}

interface LandPayload {
  workId: string;
  task: string;
  /** The turn that awaits the work, or none for work in the background. */
  turn?: number;
}

/** A {@link ScriptedSession}'s lifecycle jobs, by `fn`. Ids add what they are for. */
const SCRIPTED_JOB = {
  push: "scripted:push",
  turn: "scripted:turn",
  wake: "scripted:wake",
  land: "scripted:land"
} as const;

/** What a session reaches its identity as. */
type ScriptedIdentity = HarnessIdentity & IdentityToolTarget;

/**
 * A harness whose loop is a script keyed on each turn's last input, as a
 * scripted model keys a real loop's: what core's lifecycle specs run a step
 * agent on. It reaches the agent through the contract alone, and is built on
 * what `/harness` and `/alarm` give a session hosted outside core: the run
 * ledger, the event outbox and lifecycle jobs on a plain Durable Object. So a
 * spec that passes here passes for any harness that keeps those rules.
 *
 *  - `echo:<text>`, or any text nothing below claims: answers it;
 *  - `retry:<text>`, what a retried job is sent: as `<text>`, but `retry:flaky`
 *    recovers;
 *  - `boom`, `flaky`, `broken`: the run fails;
 *  - `ask:<question>`: asks it, Yes or No, and answers {@link ASKED_REPLY};
 *  - `askhold:<question>`: asks it, then the turn stays open as `hold:` does,
 *    until the question, its key, is released;
 *  - `askboom:<question>`: asks it, then the run fails;
 *  - `form:`: asks three questions in one ask, and answers nothing;
 *  - `approve-artifact:<id>@<version>`: asks for that approval, unless the
 *    identity refuses it, and answers what an `ask_user` call answers;
 *  - `approve-form:<id>@<version>`: a choice beside that approval;
 *  - `wait:<s>`: the turn takes that long, then answers `waited <s>`;
 *  - `closing:<s>`: the same, then acts on the world if its run still runs;
 *  - `hold:<key>`: the turn stays open until the key is released;
 *  - `delegate:<task>`: starts work its turn awaits, and answers its result;
 *  - `bgdelegate:<task>`, `bgdelegate2:<a>|<b>`: starts background work, whose
 *    result is the run's next turn;
 *  - `bgask:<task>`: starts background work, then asks while it works;
 *  - a result `child did: please-ask…`: asks about it;
 *  - `whoami`: the task, job and role its turn is for, as JSON;
 *  - `remember:<text>`: writes it to memory, answering the results as JSON;
 *  - `setsoul:<soul>`: sets the soul through the identity's own tool;
 *  - `skill:<name>`: answers that skill's `SKILL.md`;
 *  - `prompt?`: what it read of its identity, then `---`, then the input.
 *
 * Work takes `sleep:<s>`'s seconds, or none, and answers `child did: <task>`.
 * Each run of it notes, under a label of its own, that it is working on its
 * task, a card, and its result: what a transcript reads.
 */
export class ScriptedSession extends DurableObject<TestEnv> {
  readonly runs: SessionRuns;
  readonly sql: Sql;
  readonly #lifecycle: GuardedLifecycle<TestEnv>;
  readonly #outbox: SessionEventOutbox;

  constructor(ctx: DurableObjectState, env: TestEnv) {
    super(ctx, env);
    this.runs = sessionRunsOn(ctx.storage);
    this.sql = <T>(
      strings: TemplateStringsArray,
      ...values: (string | number | boolean | null)[]
    ) =>
      ctx.storage.sql
        .exec(
          strings.reduce((query, part) => `${query}?${part}`),
          ...values
        )
        .toArray() as unknown as T[];
    this.#lifecycle = installLifecycle<TestEnv>(this);
    this.#outbox = new SessionEventOutbox({
      runs: this.runs,
      env,
      session: () => ctx.id.name,
      jobs: this.#lifecycle.jobs,
      job: SCRIPTED_JOB.push
    });
  }

  // --- the contract ----------------------------------------------------------

  async submit(input: HarnessInput, options: SubmitOptions): Promise<Receipt> {
    const receipt = { operationId: options.operationId, session: this.#name() };
    const runId = this.runs.accept({
      operationId: options.operationId,
      text: input.parts.map((p) => p.text).join(""),
      metadata: input.metadata ?? {},
      reportTo: options.reportTo
    });
    if (runId === null) return { ...receipt, accepted: false };
    await this.#soon();
    return { ...receipt, accepted: true };
  }

  async abort(operationId?: string): Promise<void> {
    if (operationId !== undefined) this.runs.refuse(operationId);
    const runId =
      operationId === undefined
        ? this.runs.busy()?.runId
        : this.runs.op(operationId)?.runId;
    if (runId) await this.#fail(runId, RUN_ABORTED);
    await this.#outbox.owe();
  }

  async ask(askId: string, ask: HarnessAsk): Promise<AskReceipt> {
    const run = this.runs.busy();
    if (run?.state !== "running") {
      return { asked: false, reason: "no run is in progress to ask from" };
    }
    if (this.runs.ask(run.runId, askId, ask)) await this.#outbox.owe();
    return { asked: true };
  }

  async events(query: {
    after: number;
    limit?: number;
  }): Promise<HarnessEvent[]> {
    return this.runs.events(query.after, query.limit ?? SESSION_EVENT_PAGE);
  }

  async compact(): Promise<{ compacted: boolean; reason?: string }> {
    return this.runs.busy()
      ? { compacted: false, reason: "a run is in progress" }
      : { compacted: true };
  }

  /** The lifecycle's: due turns, wakes, results and pushes. */
  async onJob(context: LifecycleJobContext): Promise<void> {
    const { job } = context;
    if (job.fn === SCRIPTED_JOB.push) return this.#outbox.run(context);
    if (job.fn === SCRIPTED_JOB.turn) await this.#takeTurn();
    else if (job.fn === SCRIPTED_JOB.wake) {
      await this.#wake(job.payload as WakePayload);
    } else if (job.fn === SCRIPTED_JOB.land) {
      await this.#land(job.payload as LandPayload);
    }
    await this.#outbox.owe();
  }

  // --- what a spec reads and steers --------------------------------------------

  /** Free a parked `hold:`, or, with `latch`, the next turn that parks on it. */
  async releaseHold(key: string, latch: boolean): Promise<boolean> {
    this.#holdTables();
    const held = this.sql<{ run_id: string; turn: number }>`
      DELETE FROM scripted_holds WHERE key = ${key} RETURNING run_id, turn`[0];
    if (!held) {
      if (latch)
        this.sql`INSERT OR IGNORE INTO scripted_latched VALUES (${key})`;
      return false;
    }
    await this.#endTurn(held.run_id, held.turn, `held ${key}`);
    await this.#outbox.owe();
    return true;
  }

  /** As if the time an ask is held had passed: it is due, and so is its job. */
  async passAskHold(): Promise<void> {
    const now = Date.now();
    this.sql`UPDATE da_harness_asks SET due_at = ${now}`;
    await this.#lifecycle.jobs.push({
      id: `${SCRIPTED_JOB.push}:held`,
      fn: SCRIPTED_JOB.push,
      time: now
    });
  }

  /** Take what waits into the turn that is open, as a CLI steered with it does. */
  async foldWaiting(): Promise<void> {
    const run = this.runs.busy();
    if (!run) return;
    for (const op of this.runs.queued(run.runId)) {
      this.runs.foldIn(run.runId, op.operationId);
    }
    await this.#outbox.owe();
  }

  /** The keys parked in `hold:` right now. */
  async debugHolding(): Promise<string[]> {
    this.#holdTables();
    return this.sql<{ key: string }>`SELECT key FROM scripted_holds`.map(
      (r) => r.key
    );
  }

  /** A task's work in this session, and how often a turn acted. As JSON. */
  async debugWork(taskId: string): Promise<string> {
    // Any read of the ledger makes its tables, which a fresh session has not.
    this.runs.busy();
    const work = this.sql<{ run_id: string }>`
      SELECT run_id FROM da_harness_runs`
      .flatMap((r) => this.runs.workRows(r.run_id))
      .filter((w) => w.taskId === taskId);
    this.sql`CREATE TABLE IF NOT EXISTS scripted_marks (at INTEGER)`;
    const debug: SessionDebug = {
      work: work.map((w) => ({
        workId: w.workId,
        kind: w.kind,
        name: w.name,
        open: w.open,
        settled: w.settled
      })),
      marks:
        this.sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM scripted_marks`[0]?.n ?? 0
    };
    return JSON.stringify(debug);
  }

  /** What each turn took in and said, oldest first, as JSON. */
  async debugMessages(): Promise<string> {
    this.#transcriptTable();
    return JSON.stringify(
      this.sql<{ role: string; text: string }>`
        SELECT role, text FROM scripted_messages ORDER BY rowid`
    );
  }

  // --- the loop --------------------------------------------------------------

  /** Take the next turn from the lifecycle, never inside the call that asked. */
  #soon(): Promise<unknown> {
    return this.#lifecycle.jobs.push({
      id: SCRIPTED_JOB.turn,
      fn: SCRIPTED_JOB.turn,
      time: Date.now()
    });
  }

  async #takeTurn(): Promise<void> {
    const run = this.runs.busy();
    if (run?.state !== "running") return;
    // One input a turn, in arrival order: each is answered on its own, the
    // rest waiting for the turns after it.
    const next = this.runs.queued(run.runId)[0];
    const taken = next && this.runs.takeTurn(run.runId, [next.operationId]);
    if (!taken) return;
    for (const op of taken.ops) this.#said("user", op.text);
    const step = await this.#step(run.runId, taken.turn, taken.ops[0]!).catch(
      (err: unknown): ScriptedStep => ({ error: String(err) })
    );
    if ("error" in step) {
      await this.#fail(run.runId, step.error);
    } else if ("waitMs" in step) {
      const payload: WakePayload = {
        runId: run.runId,
        turn: taken.turn,
        reply: step.reply,
        mark: step.mark ?? false
      };
      await this.#lifecycle.jobs.push({
        id: `${SCRIPTED_JOB.wake}:${run.runId}:${taken.turn}`,
        fn: SCRIPTED_JOB.wake,
        time: Date.now() + step.waitMs,
        payload
      });
    } else if ("awaiting" in step) {
      // The turn stays open: the work's end is what ends it.
    } else if ("hold" in step) {
      this.#holdTables();
      if (
        this.sql`DELETE FROM scripted_latched WHERE key = ${step.hold}
          RETURNING key`.length > 0
      ) {
        await this.#endTurn(run.runId, taken.turn, `held ${step.hold}`);
      } else {
        this.sql`INSERT INTO scripted_holds
          VALUES (${step.hold}, ${run.runId}, ${taken.turn})`;
      }
    } else {
      await this.#endTurn(run.runId, taken.turn, step.reply);
    }
  }

  /** What the turn that took `op` in does, ending as it says. */
  async #step(
    runId: string,
    turn: number,
    op: SessionOp
  ): Promise<ScriptedStep> {
    if (op.text === "retry:flaky") return { reply: "recovered" };
    const text = after(op.text, "retry:") ?? op.text;
    if (["boom", "flaky", "broken"].includes(text)) {
      return { error: "told to fail" };
    }
    const askId = `${op.operationId}:ask`;

    const ask = after(text, "ask:");
    if (ask !== undefined) {
      this.runs.ask(runId, askId, yesOrNo(ask));
      return { reply: ASKED_REPLY };
    }
    const askhold = after(text, "askhold:");
    if (askhold !== undefined) {
      this.runs.ask(runId, askId, yesOrNo(askhold));
      return { hold: askhold };
    }
    const askboom = after(text, "askboom:");
    if (askboom !== undefined) {
      this.runs.ask(runId, askId, yesOrNo(askboom));
      return { error: "told to fail" };
    }
    if (text === "form:") {
      this.runs.ask(runId, askId, {
        prompt: "Before I start:",
        questions: [
          {
            question: "Which database?",
            header: "Database",
            options: [
              { label: "Postgres", description: "The one in production." },
              { label: "SQLite" }
            ]
          },
          {
            question: "Which checks must pass?",
            options: [{ label: "lint" }, { label: "test" }],
            multiple: true
          },
          { question: "What should it be called?" }
        ]
      });
      return { reply: "" };
    }
    const approval = after(text, "approve-artifact:");
    const beside = after(text, "approve-form:");
    if (approval !== undefined || beside !== undefined) {
      const [artifact, version] = (approval ?? beside)!.split("@");
      const approve = { question: "Approve this?", artifact, version };
      const refused = await this.#ask(runId, askId, {
        questions:
          beside === undefined
            ? [approve]
            : [
                {
                  question: "Which merge?",
                  options: [{ label: "Squash" }, { label: "Rebase" }]
                },
                approve
              ]
      });
      return { reply: refused ?? ASKED };
    }

    const wait = after(text, "wait:");
    if (wait !== undefined) {
      return { waitMs: Number(wait) * 1000, reply: `waited ${wait}` };
    }
    const closing = after(text, "closing:");
    if (closing !== undefined) {
      return { waitMs: Number(closing) * 1000, reply: "marked", mark: true };
    }
    const hold = after(text, "hold:");
    if (hold !== undefined) return { hold };

    const delegate = after(text, "delegate:");
    if (delegate !== undefined) {
      return { awaiting: await this.#delegate(runId, op, delegate, turn) };
    }
    const bg2 = after(text, "bgdelegate2:");
    if (bg2 !== undefined) {
      for (const task of bg2.split("|")) await this.#delegate(runId, op, task);
      this.runs.text(runId, "Started two in the background.");
      return { reply: "" };
    }
    const bg = after(text, "bgdelegate:");
    if (bg !== undefined) {
      await this.#delegate(runId, op, bg);
      this.runs.text(runId, STARTED_IN_BACKGROUND);
      return { reply: "" };
    }
    const bgask = after(text, "bgask:");
    if (bgask !== undefined) {
      await this.#delegate(runId, op, bgask);
      this.runs.text(runId, STARTED_IN_BACKGROUND);
      this.runs.ask(runId, askId, yesOrNo("Carry on?"));
      return { reply: "" };
    }
    // A background result that needs the person: asked about by its own words.
    const result = /child did: (please-ask\S*)/.exec(text)?.[1];
    if (result !== undefined) {
      this.runs.ask(runId, askId, yesOrNo(`About ${result}?`));
      return { reply: ASKED };
    }

    if (text === "whoami") {
      return {
        reply: JSON.stringify({
          taskId: op.metadata.taskId ?? null,
          stepJobId: op.metadata.stepJobId ?? null,
          role: op.metadata.role ?? null
        })
      };
    }
    const remember = after(text, "remember:");
    if (remember !== undefined) {
      const identity = await this.#identity(runId);
      const results = await identity.memoryCommit(this.#name(), [
        {
          path: SCRIPTED_MEMORY_FILE,
          content: remember,
          writtenAt: Date.now()
        }
      ]);
      return { reply: JSON.stringify(results) };
    }
    const soul = after(text, "setsoul:");
    if (soul !== undefined) {
      const tool = identityToolsFor().find(
        (t) => t.name === "definition_set_soul"
      )!;
      return {
        reply: await tool.run(await this.#identity(runId), this.#name(), {
          soul
        })
      };
    }
    const skill = after(text, "skill:");
    if (skill !== undefined) {
      const { definition } = await this.#snapshot(runId);
      const file = definition.skills
        .find((s) => s.name === skill)
        ?.files.find((f) => f.path === "SKILL.md");
      return { reply: file?.content ?? `No skill is named "${skill}".` };
    }
    if (text.startsWith("prompt?")) {
      return { reply: `${await this.#prompt(runId)}\n---\n${text}` };
    }
    return { reply: after(text, "echo:") ?? text };
  }

  async #endTurn(runId: string, turn: number, reply: string): Promise<void> {
    const next = this.runs.endTurn(runId, turn, reply);
    if (next === null) return;
    this.#said("assistant", reply);
    if (next === "next") await this.#soon();
    else if (next === "done") await this.#ended();
  }

  /** End `runId` unanswered, stopping its work first, as an abort or an error does. */
  async #fail(runId: string, reason: string): Promise<void> {
    if (!this.runs.beginEnd(runId, { status: "unanswered", reason })) return;
    for (const work of this.runs.openWorkRows(runId)) {
      this.runs.closeWork(work.workId);
    }
    this.#holdTables();
    this.sql`DELETE FROM scripted_holds WHERE run_id = ${runId}`;
    this.runs.finishEnd(runId);
    await this.#ended();
  }

  /** A run ended: start the one that queued behind it. */
  async #ended(): Promise<void> {
    this.runs.sweep(Date.now() - TASK_RETENTION_MS);
    if (this.runs.startQueued() !== null) await this.#soon();
  }

  /**
   * Ask the person, checked as an `ask_user` call is: against its schema, and
   * any approval against what the identity lets the model put to the person.
   * Answers the refusal, or `null` once asked.
   */
  async #ask(
    runId: string,
    askId: string,
    input: unknown
  ): Promise<string | null> {
    const parsed = askUserInputSchema.safeParse(input);
    if (!parsed.success) return prettifyError(parsed.error);
    const approvals = parsed.data.questions.flatMap((q) =>
      q.artifact !== undefined
        ? [{ artifact: q.artifact, version: q.version ?? "" }]
        : []
    );
    if (approvals.length > 0) {
      const identity = await this.#identity(runId);
      if ((await identity.harnessMayAskApproval(approvals)).length > 0) {
        return UNAPPROVABLE_ARTIFACT;
      }
    }
    this.runs.ask(runId, askId, parsed.data);
    return null;
  }

  /** A waited turn's time is up: it ends, unless its run did first. */
  async #wake(payload: WakePayload): Promise<void> {
    const run = this.runs.run(payload.runId);
    if (
      run?.state !== "running" ||
      !run.turnOpen ||
      run.turns !== payload.turn
    ) {
      return;
    }
    if (payload.mark) {
      this.sql`CREATE TABLE IF NOT EXISTS scripted_marks (at INTEGER)`;
      this.sql`INSERT INTO scripted_marks VALUES (${Date.now()})`;
    }
    await this.#endTurn(payload.runId, payload.turn, payload.reply);
  }

  /**
   * Work for `op`'s run, recorded before it starts: awaited by `turn`, or in
   * the background. Answers its id.
   */
  async #delegate(
    runId: string,
    op: SessionOp,
    task: string,
    turn?: number
  ): Promise<string> {
    const workId = `work:${crypto.randomUUID()}`;
    this.runs.addWork({
      workId,
      runId,
      taskId: String(op.metadata.taskId ?? ""),
      kind: turn === undefined ? "detached" : "awaited",
      name: turn === undefined ? "background" : "awaited",
      runtime: { task }
    });
    this.#note(runId, workId, "start", `working on ${task}`);
    const payload: LandPayload = {
      workId,
      task,
      ...(turn !== undefined ? { turn } : {})
    };
    await this.#lifecycle.jobs.push({
      id: `${SCRIPTED_JOB.land}:${workId}`,
      fn: SCRIPTED_JOB.land,
      time: Date.now() + Number(after(task, "sleep:") ?? 0) * 1000,
      payload
    });
    return workId;
  }

  /**
   * Work finished, once: an awaited run's turn ends on its result, and a
   * background one's result is its run's next input. Work its run's end
   * stopped lands nothing.
   */
  async #land(payload: LandPayload): Promise<void> {
    const work = this.runs.work(payload.workId);
    if (!work?.open || !this.runs.isRunning(work.runId)) return;
    const result = `child did: ${payload.task}`;
    this.#note(work.runId, work.workId, "card", `ran ${payload.task}`, {
      title: "work"
    });
    this.#note(work.runId, work.workId, "end", result);
    if (payload.turn !== undefined) {
      if (!this.runs.closeWork(work.workId)) return;
      this.runs.claimSettle(work.workId);
      await this.#endTurn(work.runId, payload.turn, result);
      return;
    }
    const landed = this.runs.landResult(work.workId, {
      id: `result:${work.workId}`,
      text: result
    });
    if (!landed) return;
    this.runs.claimSettle(work.workId);
    await this.#soon();
  }

  /** A note for the run's transcript, under its work's own label and key. */
  #note(
    runId: string,
    workId: string,
    key: string,
    text: string,
    detail?: ArtifactEntryDetail
  ): void {
    this.runs.note(runId, {
      key: `${workId}:${key}`,
      label: `work ${workId.slice("work:".length, "work:".length + 8)}`,
      text,
      ...(detail ? { detail } : {}),
      at: Date.now()
    });
  }

  // --- the identity ----------------------------------------------------------

  #identity(runId: string): Promise<ScriptedIdentity> {
    const run = this.runs.run(runId);
    if (!run) throw new Error(`no run ${runId}`);
    return reportToStub<ScriptedIdentity>(this.env, run.reportTo);
  }

  /**
   * The identity's snapshot, its Definition kept by version as a harness keeps
   * it: a read that holds the version current is answered without it.
   */
  async #snapshot(
    runId: string
  ): Promise<{ definition: Definition; memory: HarnessSnapshot["memory"] }> {
    const kept = this.ctx.storage.kv.get<{
      version: string;
      definition: Definition;
    }>("scripted:definition");
    const snapshot = await (
      await this.#identity(runId)
    ).harnessSnapshot(kept?.version);
    const definition = snapshot.definition ?? kept?.definition;
    if (!definition) throw new Error("no Definition came with the snapshot");
    if (snapshot.definition) {
      this.ctx.storage.kv.put("scripted:definition", {
        version: snapshot.version,
        definition
      });
    }
    return { definition, memory: snapshot.memory };
  }

  /** The soul, the skills, and memory where the identity keeps it. */
  async #prompt(runId: string): Promise<string> {
    const { definition, memory } = await this.#snapshot(runId);
    const skills = definition.skills.map((s) => s.name).join(", ");
    const lines = [definition.soul, `SKILLS: ${skills || "none"}`];
    if (memory !== null) {
      lines.push("MEMORY", ...memory.map((f) => `${f.path}: ${f.content}`));
    }
    return lines.join("\n");
  }

  // --- storage ---------------------------------------------------------------

  #name(): string {
    const name = this.ctx.id.name;
    if (name === undefined) throw new Error("a session is reached by name");
    return name;
  }

  #said(role: "user" | "assistant", text: string): void {
    this.#transcriptTable();
    this.sql`INSERT INTO scripted_messages VALUES (${role}, ${text})`;
  }

  #transcriptTable(): void {
    this.sql`CREATE TABLE IF NOT EXISTS scripted_messages (
      role TEXT NOT NULL, text TEXT NOT NULL)`;
  }

  #holdTables(): void {
    this.sql`CREATE TABLE IF NOT EXISTS scripted_holds (
      key TEXT PRIMARY KEY, run_id TEXT NOT NULL, turn INTEGER NOT NULL)`;
    this
      .sql`CREATE TABLE IF NOT EXISTS scripted_latched (key TEXT PRIMARY KEY)`;
  }
}

/** One question, answered Yes or No. */
function yesOrNo(question: string): HarnessAsk {
  return {
    questions: [{ question, options: [{ label: "Yes" }, { label: "No" }] }]
  };
}

/** Where a step agent runs a context on the {@link ScriptedSession} harness. */
export function scriptedSessionName(owner: string, contextId: string): string {
  return `${owner}:${contextId}`;
}

/** The {@link ScriptedSession} harness, for the step agent named `owner`. */
function scriptedHarness(env: TestEnv, owner: string): Harness {
  return {
    kind: SCRIPTED_HARNESS,
    session: async (contextId) => {
      const name = scriptedSessionName(owner, contextId);
      const stub = env.SCRIPTED_SESSION.getByName(name);
      return {
        name,
        submit: (input, options) =>
          stub.submit(input, options) as Promise<Receipt>,
        abort: (operationId) => stub.abort(operationId),
        ask: (askId, ask) => stub.ask(askId, ask) as Promise<AskReceipt>,
        events: (query) => stub.events(query) as Promise<HarnessEvent[]>,
        compact: () => stub.compact()
      };
    }
  };
}

/** One report a job owes or sent. */
export interface StepReportDebug {
  stepJobId: string;
  n: number;
  report: {
    kind: string;
    reply?: string;
    error?: string;
    open?: string[];
    request?: { requestId: string };
  };
  sent: boolean;
}

/** One job's ledger and its session's work, as JSON: what a report cannot carry. */
export interface JobDebug {
  /** The job's state, and the requests it still waits on. */
  row: { state: string; open: string[] } | null;
  /** The job's operations, oldest first. */
  ops: { operationId: string; state: string; runId: string | null }[];
  work: {
    workId: string;
    kind: string;
    name: string;
    open: boolean;
    settled: boolean;
  }[];
  reports: StepReportDebug[];
  /** How often a `closing:` turn acted, in the job's session. */
  marks: number;
}

/** What a session reports of a task's work, as {@link JobDebug} carries it. */
type SessionDebug = Pick<JobDebug, "work" | "marks">;

export class TestAgent extends StepAgent<TestEnv> {
  protected readonly memory: boolean = true;

  /** {@link TEST_SOUL}, or what a spec deployed. */
  protected definitionDefaults(): DefinitionDefaults {
    this.sql`CREATE TABLE IF NOT EXISTS test_defaults (json TEXT NOT NULL)`;
    const json = this.sql<{ json: string }>`SELECT json FROM test_defaults`[0]
      ?.json;
    return json
      ? (JSON.parse(json) as DefinitionDefaults)
      : { soul: TEST_SOUL };
  }

  #snapshotHold:
    | { held: Promise<void>; release: () => void; afterRead: boolean }
    | undefined;

  /**
   * Counted, so a spec sees how often a run's session read its identity, and
   * held while a spec says so, so it can overlap two reads, or land a write
   * between a read and the run that uses it.
   */
  override async harnessSnapshot(known?: string): Promise<HarnessSnapshot> {
    this.sql`CREATE TABLE IF NOT EXISTS test_snapshots (known TEXT)`;
    const hold = this.#snapshotHold;
    if (hold?.afterRead) {
      const snapshot = await super.harnessSnapshot(known);
      this.sql`INSERT INTO test_snapshots VALUES (${known ?? null})`;
      await hold.held;
      return snapshot;
    }
    this.sql`INSERT INTO test_snapshots VALUES (${known ?? null})`;
    await hold?.held;
    return super.harnessSnapshot(known);
  }

  /**
   * Hold every snapshot read until {@link debugReleaseSnapshots}: before it
   * reads, or with `afterRead`, once it has read and been counted.
   */
  async debugHoldSnapshots(afterRead = false): Promise<void> {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    this.#snapshotHold = { held, release, afterRead };
  }

  async debugReleaseSnapshots(): Promise<void> {
    this.#snapshotHold?.release();
    this.#snapshotHold = undefined;
  }

  /** Every note pushed here, kept as it arrived. */
  override async harnessEvents(
    session: string,
    events: HarnessEvent[]
  ): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS test_pushed_notes (event_json TEXT)`;
    for (const event of events) {
      if (event.type !== "note") continue;
      this.sql`INSERT INTO test_pushed_notes VALUES (${JSON.stringify(event)})`;
    }
    return super.harnessEvents(session, events);
  }

  async debugPushedNotes(): Promise<Extract<HarnessEvent, { type: "note" }>[]> {
    this.sql`CREATE TABLE IF NOT EXISTS test_pushed_notes (event_json TEXT)`;
    return this.sql<{ event_json: string }>`
      SELECT event_json FROM test_pushed_notes ORDER BY rowid`.map(
      (row) =>
        JSON.parse(row.event_json) as Extract<HarnessEvent, { type: "note" }>
    );
  }

  /** Sweep the artifacts as `retainJobs` would at `now`. */
  async debugSweepArtifacts(now: number): Promise<void> {
    await this.artifactStore.sweep(now, now);
  }

  /** The version each snapshot read was told it already held, in order. */
  async debugSnapshots(): Promise<(string | null)[]> {
    this.sql`CREATE TABLE IF NOT EXISTS test_snapshots (known TEXT)`;
    return this.sql<{ known: string | null }>`
      SELECT known FROM test_snapshots ORDER BY rowid`.map((r) => r.known);
  }

  /** Deploy other defaults, as a new version of the tenant's code would. */
  async debugSetDefaults(defaults: DefinitionDefaults): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS test_defaults (json TEXT NOT NULL)`;
    this.sql`DELETE FROM test_defaults`;
    this.sql`INSERT INTO test_defaults VALUES (${JSON.stringify(defaults)})`;
  }

  protected harness(): Harness {
    return scriptedHarness(this.env, this.#owner());
  }

  /** Unique across the step agent classes that share one session namespace. */
  #owner(): string {
    return `${this.constructor.name}:${this.name}`;
  }

  /** A context's session, for what a spec reads of it. */
  #session(contextId: string): DurableObjectStub<ScriptedSession> {
    return this.env.SCRIPTED_SESSION.getByName(
      scriptedSessionName(this.#owner(), contextId)
    );
  }

  /** Every context this agent has handed an input. */
  #contexts(): string[] {
    this.ledger.cursor("");
    return this.sql<{ context_id: string }>`
      SELECT context_id FROM da_step_contexts`.map((r) => r.context_id);
  }

  /** Lose report `seq` of any job on this object: see {@link dropsEvent}. */
  async dropReport(seq: number): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS test_drops (from_ TEXT, seq INTEGER)`;
    this.sql`INSERT INTO test_drops VALUES ('agent', ${seq})`;
  }

  override async sendWorkflowEvent(
    ...args: Parameters<StepAgent<TestEnv>["sendWorkflowEvent"]>
  ): Promise<void> {
    if (dropsEvent(this.sql.bind(this), args[2])) return;
    await super.sendWorkflowEvent(...args);
  }

  /** The keys parked in `hold:` right now, in any of this agent's sessions. */
  async debugHolding(): Promise<string[]> {
    const keys: string[] = [];
    for (const contextId of this.#contexts()) {
      keys.push(...(await this.#session(contextId).debugHolding()));
    }
    return keys;
  }

  /** Free a parked `hold:`, or the next turn that parks on that key. */
  async releaseHold(key: string): Promise<void> {
    const contexts = this.#contexts();
    for (const contextId of contexts) {
      if (await this.#session(contextId).releaseHold(key, false)) return;
    }
    for (const contextId of contexts) {
      await this.#session(contextId).releaseHold(key, true);
    }
  }

  /** A retry is told so: the scripted session keys on the `retry:` prefix. */
  protected override formatStepJobInput(job: StepJob): string {
    return job.attempt > 1 ? `retry:${job.input}` : job.input;
  }

  /** Durable, so a spec reads what fired however the object was woken. */
  protected override async onTaskSettled(
    taskId: string,
    state: TaskState
  ): Promise<void> {
    this
      .sql`CREATE TABLE IF NOT EXISTS test_settled (task_id TEXT, state INTEGER)`;
    this.sql`INSERT INTO test_settled VALUES (${taskId}, ${state})`;
  }

  /** JSON, not the shape: RPC type mapping over an agent class is too deep. */
  async debugJob(stepJobId: string): Promise<string> {
    const row = this.ledger.row(stepJobId);
    const session: SessionDebug = row
      ? (JSON.parse(
          await this.#session(row.contextId).debugWork(row.taskId)
        ) as SessionDebug)
      : { work: [], marks: 0 };
    const debug: JobDebug = {
      row: row
        ? { state: row.state, open: this.ledger.openRequests(stepJobId) }
        : null,
      ops: this.sql<{
        operation_id: string;
        state: string;
        run_id: string | null;
      }>`SELECT operation_id, state, run_id FROM da_step_job_ops
        WHERE step_job_id = ${stepJobId} ORDER BY created_at`.map((r) => ({
        operationId: r.operation_id,
        state: r.state,
        runId: r.run_id
      })),
      ...session,
      reports: this.#reports().filter((r) => r.stepJobId === stepJobId)
    };
    return JSON.stringify(debug);
  }

  /** {@link ScriptedSession.passAskHold}, in a job's session. */
  async passAskHold(stepJobId: string): Promise<void> {
    const row = this.ledger.row(stepJobId);
    if (row) await this.#session(row.contextId).passAskHold();
  }

  /** {@link ScriptedSession.foldWaiting}, in a job's session. */
  async foldWaiting(stepJobId: string): Promise<void> {
    const row = this.ledger.row(stepJobId);
    if (row) await this.#session(row.contextId).foldWaiting();
  }

  /** What a job's session took in and said, as JSON. */
  async debugMessages(stepJobId: string): Promise<string> {
    const row = this.ledger.row(stepJobId);
    if (!row) return "[]";
    return this.#session(row.contextId).debugMessages();
  }

  /** Every step job report this object owes or sent, as JSON. */
  async debugStepJobs(): Promise<string> {
    return JSON.stringify(this.#reports());
  }

  /** Every state `onTaskSettled` fired with for a task, as JSON. */
  async debugSettled(taskId: string): Promise<string> {
    this
      .sql`CREATE TABLE IF NOT EXISTS test_settled (task_id TEXT, state INTEGER)`;
    return JSON.stringify(
      this.sql<{ state: number }>`
        SELECT state FROM test_settled WHERE task_id = ${taskId}`.map(
        (r) => r.state
      )
    );
  }

  #reports(): StepReportDebug[] {
    // Any read makes the ledger's tables, which a fresh object has not.
    this.ledger.numbers("");
    return this.sql<{
      step_job_id: string;
      n: number;
      report_json: string;
      sent: number;
    }>`
      SELECT step_job_id, n, report_json, sent FROM da_step_job_reports
      ORDER BY step_job_id, n`.map((r) => ({
      stepJobId: r.step_job_id,
      n: r.n,
      report: JSON.parse(r.report_json) as StepReportDebug["report"],
      sent: r.sent === 1
    }));
  }
}

/** A second step agent class, so a pipeline can span two namespaces. */
export class TestStepB extends TestAgent {}

/** An identity keeping no memory. */
export class NoMemoryAgent extends TestAgent {
  protected override readonly memory = false;
}

/** One task on the host, as JSON. */
export interface TaskDebug {
  row: {
    state: string;
    deliveryKey: string | null;
    hooksPending: boolean;
    stopPending: boolean;
  } | null;
  /** Every state the host's `onTaskSettled` fired with, for this task. */
  settledHooks: number[];
}

/**
 * The task host. Its pipeline is {@link TestTask}; the step agents it runs are
 * {@link TestAgent} and its siblings.
 */
export class TestHost extends TaskHost<TestEnv> {
  protected readonly copy = COPY;
  protected readonly workflowBinding = "TEST_TASK";
  protected readonly hostBinding = "TEST_HOST";
  protected readonly stepAgentBinding = "TEST_AGENT";
  protected readonly reconcile = RECONCILE;

  /** A reply starting `lost:` is a completion report that never arrived. */
  override async onWorkflowComplete(
    workflowName: string,
    workflowId: string,
    result?: unknown
  ): Promise<void> {
    if (
      (result as { reply?: string } | undefined)?.reply?.startsWith("lost:")
    ) {
      return;
    }
    await super.onWorkflowComplete(workflowName, workflowId, result);
  }

  protected override async onTaskSettled(
    taskId: string,
    state: TaskState
  ): Promise<void> {
    this
      .sql`CREATE TABLE IF NOT EXISTS test_settled (task_id TEXT, state INTEGER)`;
    this.sql`INSERT INTO test_settled VALUES (${taskId}, ${state})`;
  }

  /** Lose input `seq` of any job on this host: see {@link dropsEvent}. */
  async dropInput(seq: number): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS test_drops (from_ TEXT, seq INTEGER)`;
    this.sql`INSERT INTO test_drops VALUES ('host', ${seq})`;
  }

  override async sendWorkflowEvent(
    ...args: Parameters<TaskHost<TestEnv>["sendWorkflowEvent"]>
  ): Promise<void> {
    if (dropsEvent(this.sql.bind(this) as TestAgent["sql"], args[2])) return;
    await super.sendWorkflowEvent(...args);
  }

  async debugTask(taskId: string): Promise<string> {
    const row = this.ledger.row(taskId);
    this
      .sql`CREATE TABLE IF NOT EXISTS test_settled (task_id TEXT, state INTEGER)`;
    const debug: TaskDebug = {
      row: row
        ? {
            state: row.state,
            deliveryKey: row.deliveryKey,
            hooksPending: row.hooksPending,
            stopPending: row.stopPending
          }
        : null,
      settledHooks: this.sql<{ state: number }>`
        SELECT state FROM test_settled WHERE task_id = ${taskId}`.map(
        (r) => r.state
      )
    };
    return JSON.stringify(debug);
  }
}

/**
 * The test pipeline, keyed on the task's text like the scripted models:
 *
 *  - `two:<text>` — a step on each of two agents, the second fed the first's reply;
 *  - `approve:<text>` — plan, ask for approval, plan again on a rejection's
 *    feedback, and act once approved;
 *  - `role:<role>:<text>` — one step, with a role;
 *  - `say:<text>` — a progress line, then the one step;
 *  - `orphan:<text>` — the one step, beside a branch that throws while it works;
 *  - `twice:` — one label run twice;
 *  - `asks:`: two questions at once, both answered;
 *  - `retry-named:` — a step named as a retry;
 *  - `throw` — the pipeline throws;
 *  - anything else: one step on {@link TestAgent}, fed the text, taking the
 *    messages that join the task.
 */
export class TestTask extends TaskWorkflow<TestEnv> {
  override run(event: WorkflowEvent<TaskParams>, step: WorkflowStep) {
    return super.run(event, step);
  }

  protected async pipeline(
    event: WorkflowEvent<TaskParams>,
    step: TaskStep
  ): Promise<PipelineResult> {
    const text = event.payload.text;
    if (text === "throw") throw new Error("the pipeline threw");

    const two = after(text, "two:");
    if (two !== undefined) {
      const first = await step.agent("first", {
        agent: "TEST_AGENT",
        input: two,
        reconcile: RECONCILE
      });
      const second = await step.agent("second", {
        agent: "TEST_STEP_B",
        input: `echo:B saw ${first}`,
        reconcile: RECONCILE
      });
      return { reply: second };
    }

    // One words question under a caller-chosen id; the reply is the answer.
    const askId = after(text, "ask-id:");
    if (askId !== undefined) {
      const { answers } = await step.ask(
        "ask-id",
        {
          questions: [{ kind: "text", id: askId, prompt: `Asked as ${askId}` }]
        },
        { reconcile: RECONCILE }
      );
      return { reply: answers[askId]?.text ?? "" };
    }

    const approve = after(text, "approve:");
    if (approve !== undefined) {
      let feedback = "";
      for (let n = 0; ; n++) {
        const plan = await step.agent("plan", {
          agent: "TEST_AGENT",
          input: `echo:plan ${n} for ${approve}${feedback}`,
          role: "plan",
          key: String(n),
          reconcile: RECONCILE
        });
        const { answers } = await step.ask(
          `approve:${n}`,
          {
            questions: [
              {
                kind: "choice",
                id: "plan",
                prompt: plan,
                options: [
                  { id: HITL_APPROVE_OPTION_ID, label: "Approve" },
                  { id: HITL_REJECT_OPTION_ID, label: "Reject" }
                ]
              }
            ]
          },
          { reconcile: RECONCILE }
        );
        if (answers.plan?.optionIds?.[0] === HITL_APPROVE_OPTION_ID) {
          const done = await step.agent("code", {
            agent: "TEST_AGENT",
            input: `echo:did ${plan}`,
            role: "code",
            reconcile: RECONCILE
          });
          return { reply: done };
        }
        feedback = ` (${answers.plan?.text ?? "rejected"})`;
        await step.say("Replanning.");
      }
    }

    const role = after(text, "role:");
    if (role !== undefined) {
      const [name, ...rest] = role.split(":");
      return {
        reply: await step.agent("main", {
          agent: "TEST_AGENT",
          input: rest.join(":"),
          role: name,
          reconcile: RECONCILE
        })
      };
    }

    const orphan = after(text, "orphan:");
    if (orphan !== undefined) {
      const [reply] = await Promise.all([
        step.agent("main", {
          agent: "TEST_AGENT",
          input: orphan,
          reconcile: RECONCILE
        }),
        (async () => {
          await step.sleep("orphan:pause", "1 second");
          throw new Error("the pipeline threw beside a working step");
        })()
      ]);
      return { reply };
    }

    if (text === "twice:") {
      await step.agent("main", {
        agent: "TEST_AGENT",
        input: "echo:once",
        reconcile: RECONCILE
      });
      await step.agent("main", {
        agent: "TEST_AGENT",
        input: "echo:twice",
        reconcile: RECONCILE
      });
      return { reply: "never" };
    }

    if (text === "asks:") {
      const answers = await Promise.all(
        ["one", "two"].map((name) =>
          step.ask(
            name,
            { questions: [{ kind: "text", id: "q1", prompt: name }] },
            { reconcile: RECONCILE }
          )
        )
      );
      return { reply: answers.map((a) => a.answers.q1?.text).join(" and ") };
    }

    // A job that asks beside one that works: the task waits on the person only
    // once the worker is done.
    const parallel = after(text, "parallel:");
    if (parallel !== undefined) {
      const [asked] = await Promise.all([
        step.agent("asker", {
          agent: "TEST_AGENT",
          input: `ask:${parallel}`,
          reconcile: RECONCILE
        }),
        step.agent("worker", {
          agent: "TEST_STEP_B",
          input: "bgdelegate:sleep:3",
          reconcile: RECONCILE
        })
      ]);
      return { reply: asked };
    }

    if (text === "retry-named:") {
      await step.agent("main:retry", {
        agent: "TEST_AGENT",
        input: "echo:x",
        reconcile: RECONCILE
      });
      return { reply: "never" };
    }

    const said = after(text, "say:");
    if (said !== undefined) await step.say(said);
    return {
      reply: await step.agent("main", {
        agent: "TEST_AGENT",
        input: said ?? text,
        reconcile: RECONCILE
      })
    };
  }
}

// --- the fake harness --------------------------------------------------------

/** One numbered event, with whether it went out. */
interface FakeEventRow {
  seq: number;
  event_json: string;
  sent: number;
}

/**
 * A harness scripted by its inputs' text, for what a step agent does with a
 * run whatever loop runs it (`src/agent/harness.spec.ts`), with a ledger of its
 * own rather than the one {@link ScriptedSession} is built on:
 *
 *  - `hold:<k>`: the run stays busy until {@link FakeSession.release}`(k)`;
 *  - `ask:<question>`: the run asks it, and stays busy until the next input;
 *  - `note:<a>|<b>`: the run notes each, keyed by its text, then as below;
 *  - anything else: taken in, answering every question the run asked.
 *
 * An input to a busy session folds into its run at once. A run ends once it
 * holds nothing and asks nothing, `done` with the texts it took in, one per
 * line. Its events are pushed through the `agents` queue.
 */
export class FakeSession extends Agent<TestEnv> {
  #ensure(): void {
    this.sql`CREATE TABLE IF NOT EXISTS fake_ops (
      operation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, text TEXT NOT NULL,
      at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS fake_runs (
      run_id TEXT PRIMARY KEY, running INTEGER NOT NULL,
      holds_json TEXT NOT NULL, asks INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS fake_events (
      seq INTEGER PRIMARY KEY, event_json TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0)`;
    this.sql`CREATE TABLE IF NOT EXISTS fake_meta (
      k TEXT PRIMARY KEY, v TEXT NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS fake_drops (seq INTEGER PRIMARY KEY)`;
    this.sql`CREATE TABLE IF NOT EXISTS fake_refused (
      operation_id TEXT PRIMARY KEY)`;
    this.sql`CREATE TABLE IF NOT EXISTS fake_asks (ask_id TEXT PRIMARY KEY)`;
  }

  /** An ask from outside the run's loop: it keeps the run busy, as `ask:` does. */
  async ask(askId: string, ask: HarnessAsk): Promise<AskReceipt> {
    this.#ensure();
    const runId = this.#running();
    if (runId === null) {
      return { asked: false, reason: "no run is in progress to ask from" };
    }
    const fresh = this.ctx.storage.transactionSync(() => {
      if (this.sql`SELECT 1 FROM fake_asks WHERE ask_id = ${askId}`.length) {
        return false;
      }
      this.sql`INSERT INTO fake_asks VALUES (${askId})`;
      this.sql`UPDATE fake_runs SET asks = asks + 1 WHERE run_id = ${runId}`;
      this.#event({ type: "ask", runId, askId, ask });
      return true;
    });
    if (fresh) await this.#queuePush();
    return { asked: true };
  }

  async submit(input: HarnessInput, options: SubmitOptions): Promise<Receipt> {
    this.#ensure();
    const { operationId } = options;
    const receipt = { operationId, session: this.name };
    const seen = this.sql`
      SELECT 1 FROM fake_ops WHERE operation_id = ${operationId}
      UNION SELECT 1 FROM fake_refused WHERE operation_id = ${operationId}`;
    if (seen.length > 0) return { ...receipt, accepted: false };
    const text = input.parts.map((p) => p.text).join("");
    this.ctx.storage.transactionSync(() => {
      this.sql`INSERT OR REPLACE INTO fake_meta VALUES
        ('report_to', ${JSON.stringify(options.reportTo)})`;
      let runId = this.#running();
      if (runId === null) {
        runId = crypto.randomUUID();
        this.sql`INSERT INTO fake_runs VALUES (${runId}, 1, '[]', 0)`;
        this.#event({ type: "run-start", runId, operations: [operationId] });
      } else {
        this.#event({ type: "fold", runId, operationId });
      }
      this.sql`INSERT INTO fake_ops VALUES
        (${operationId}, ${runId}, ${text}, ${Date.now()})`;
      const hold = after(text, "hold:");
      const ask = after(text, "ask:");
      for (const note of after(text, "note:")?.split("|") ?? []) {
        this.#event({
          type: "note",
          runId,
          key: note,
          label: "Fake",
          text: note,
          at: Date.now()
        });
      }
      if (hold !== undefined) {
        this.#setHolds(runId, [...this.#holds(runId), hold]);
      } else if (ask !== undefined) {
        this.sql`UPDATE fake_runs SET asks = asks + 1 WHERE run_id = ${runId}`;
        this.#event({
          type: "ask",
          runId,
          askId: operationId,
          ask: { questions: [{ question: ask }] }
        });
      } else {
        this.sql`UPDATE fake_runs SET asks = 0 WHERE run_id = ${runId}`;
      }
      this.#endIfDone(runId);
    });
    await this.#queuePush();
    return { ...receipt, accepted: true };
  }

  async abort(operationId?: string): Promise<void> {
    this.#ensure();
    this.ctx.storage.transactionSync(() => {
      const runId = operationId
        ? (this.sql<{ run_id: string }>`
            SELECT run_id FROM fake_ops
            WHERE operation_id = ${operationId}`[0]?.run_id ?? null)
        : this.#running();
      if (operationId && runId === null) {
        this.sql`INSERT OR IGNORE INTO fake_refused VALUES (${operationId})`;
      }
      if (runId === null || runId !== this.#running()) return;
      this.#end(runId, { status: "unanswered", reason: RUN_ABORTED });
    });
    await this.#queuePush();
  }

  async events(query: {
    after: number;
    limit?: number;
  }): Promise<HarnessEvent[]> {
    this.#ensure();
    return this.sql<FakeEventRow>`
      SELECT * FROM fake_events WHERE seq > ${query.after}
      ORDER BY seq LIMIT ${query.limit ?? 100}`.map(
      (r) => JSON.parse(r.event_json) as HarnessEvent
    );
  }

  async compact(): Promise<{ compacted: boolean; reason?: string }> {
    this.#ensure();
    return this.#running() === null
      ? { compacted: true }
      : { compacted: false, reason: "a run is in progress" };
  }

  /** Let go of `hold:<key>`: the run ends if nothing else keeps it. */
  async release(key: string): Promise<void> {
    this.#ensure();
    this.ctx.storage.transactionSync(() => {
      const runId = this.#running();
      if (runId === null) return;
      this.#setHolds(
        runId,
        this.#holds(runId).filter((k) => k !== key)
      );
      this.#endIfDone(runId);
    });
    await this.#queuePush();
  }

  /** Report event `seq` sent without sending it. Durable: set it first. */
  async drop(seq: number): Promise<void> {
    this.#ensure();
    this.sql`INSERT OR IGNORE INTO fake_drops VALUES (${seq})`;
  }

  /** Delete the events before `seq`, as a sweep of ended runs would. */
  async debugSweepBefore(seq: number): Promise<void> {
    this.#ensure();
    this.sql`DELETE FROM fake_events WHERE seq < ${seq}`;
  }

  /** Every event, and which went out. */
  async debugEvents(): Promise<string> {
    this.#ensure();
    return JSON.stringify(
      this.sql<FakeEventRow>`SELECT * FROM fake_events ORDER BY seq`.map(
        (r) => ({ ...(JSON.parse(r.event_json) as object), sent: r.sent })
      )
    );
  }

  async pushFakeEvents(): Promise<void> {
    this.#ensure();
    const owed = this.sql<FakeEventRow>`
      SELECT * FROM fake_events WHERE sent = 0 ORDER BY seq`;
    if (owed.length === 0) return;
    const dropped = new Set(
      this.sql<{ seq: number }>`SELECT seq FROM fake_drops`.map((r) => r.seq)
    );
    const sending = owed.filter((r) => !dropped.has(r.seq));
    if (sending.length > 0) {
      const to = JSON.parse(
        this.sql<{ v: string }>`
          SELECT v FROM fake_meta WHERE k = 'report_to'`[0]!.v
      ) as HarnessAddress;
      const sink = (await getAgentByName(
        (this.env as unknown as Record<string, DurableObjectNamespace<Agent>>)[
          to.binding
        ]!,
        to.name
      )) as unknown as HarnessEventSink;
      await sink.harnessEvents(
        this.name,
        sending.map((r) => JSON.parse(r.event_json) as HarnessEvent)
      );
    }
    for (const r of owed) {
      this.sql`UPDATE fake_events SET sent = 1 WHERE seq = ${r.seq}`;
    }
  }

  async #queuePush(): Promise<void> {
    await this.queue("pushFakeEvents", {}, { id: "fake-events" });
  }

  #running(): string | null {
    return (
      this.sql<{ run_id: string }>`
        SELECT run_id FROM fake_runs WHERE running = 1`[0]?.run_id ?? null
    );
  }

  #holds(runId: string): string[] {
    return JSON.parse(
      this.sql<{ holds_json: string }>`
        SELECT holds_json FROM fake_runs WHERE run_id = ${runId}`[0]!.holds_json
    ) as string[];
  }

  #setHolds(runId: string, holds: string[]): void {
    this.sql`UPDATE fake_runs SET holds_json = ${JSON.stringify(holds)}
      WHERE run_id = ${runId}`;
  }

  #endIfDone(runId: string): void {
    const asks = this.sql<{ asks: number }>`
      SELECT asks FROM fake_runs WHERE run_id = ${runId}`[0]!.asks;
    if (asks > 0 || this.#holds(runId).length > 0) return;
    const text = this.sql<{ text: string }>`
      SELECT text FROM fake_ops WHERE run_id = ${runId} ORDER BY at, rowid`
      .map((r) => r.text)
      .join("\n");
    this.#end(runId, { status: "done", text });
  }

  #end(runId: string, outcome: OperationResult): void {
    this.sql`UPDATE fake_runs SET running = 0 WHERE run_id = ${runId}`;
    const operations = this.sql<{ operation_id: string }>`
      SELECT operation_id FROM fake_ops WHERE run_id = ${runId}
      ORDER BY at, rowid`.map((r) => r.operation_id);
    this.#event({
      type: "run-end",
      runId,
      operations,
      withdrawn: [],
      outcome
    });
  }

  #event(event: DistributiveOmit<HarnessEvent, "seq">): void {
    const seq =
      (this.sql<{ n: number | null }>`
        SELECT MAX(seq) AS n FROM fake_events`[0]?.n ?? 0) + 1;
    this.sql`INSERT INTO fake_events (seq, event_json)
      VALUES (${seq}, ${JSON.stringify({ seq, ...event })})`;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** A step agent on the fake harness: a context's session is a top-level one. */
export class FakeAgent extends StepAgent<TestEnv> {
  protected readonly memory = true;

  protected definitionDefaults(): DefinitionDefaults {
    return { soul: TEST_SOUL };
  }

  /** Deploy the fake harness under another kind, as a tenant's code could. */
  async debugSetHarnessKind(kind: string): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS test_harness_kind (kind TEXT NOT NULL)`;
    this.sql`DELETE FROM test_harness_kind`;
    this.sql`INSERT INTO test_harness_kind VALUES (${kind})`;
  }

  /** The harness kind this identity is pinned to. */
  async debugPinned(): Promise<string | null> {
    return this.harnessPin.kind();
  }

  /** Every context the fake harness was asked to open, in order. */
  async debugOpened(): Promise<string[]> {
    this.sql`CREATE TABLE IF NOT EXISTS test_opened (context_id TEXT NOT NULL)`;
    return this.sql<{ context_id: string }>`
      SELECT context_id FROM test_opened ORDER BY rowid`.map(
      (r) => r.context_id
    );
  }

  protected harness(): Harness {
    this.sql`CREATE TABLE IF NOT EXISTS test_harness_kind (kind TEXT NOT NULL)`;
    const kind =
      this.sql<{ kind: string }>`SELECT kind FROM test_harness_kind`[0]?.kind ??
      "fake";
    return {
      kind,
      session: async (contextId) => {
        this
          .sql`CREATE TABLE IF NOT EXISTS test_opened (context_id TEXT NOT NULL)`;
        this.sql`INSERT INTO test_opened VALUES (${contextId})`;
        const name = fakeSessionName(this.name, contextId);
        const stub = () => getAgentByName(this.env.FAKE_SESSION, name);
        return {
          name,
          submit: async (input, options) =>
            (await stub()).submit(input, options),
          abort: async (operationId) => (await stub()).abort(operationId),
          events: async (query) => (await stub()).events(query),
          compact: async () => (await stub()).compact(),
          ask: async (askId, ask) => (await stub()).ask(askId, ask)
        };
      }
    };
  }
}

/** Where a {@link FakeAgent} runs a context: what a spec reaches it by. */
export function fakeSessionName(callerKey: string, contextId: string): string {
  return `${callerKey}:${contextId}`;
}

/** A tenant on the default workflow and the fake harness. */
export class FakeHost extends TaskHost<TestEnv> {
  protected readonly copy = COPY;
  protected readonly workflowBinding = "ONE_STEP_TASK";
  protected readonly hostBinding = "FAKE_HOST";
  protected readonly stepAgentBinding = "FAKE_AGENT";
  protected readonly reconcile = RECONCILE;
}

/** A tenant on the default workflow and the scripted harness. */
export class OneStepHost extends TaskHost<TestEnv> {
  protected readonly copy = COPY;
  protected readonly workflowBinding = "ONE_STEP_TASK";
  protected readonly hostBinding = "ONE_STEP_HOST";
  protected readonly stepAgentBinding = "TEST_AGENT";
  protected readonly reconcile = RECONCILE;
}

/** A tenant on the default workflow whose identity keeps no memory. */
export class NoMemoryHost extends TaskHost<TestEnv> {
  protected readonly copy = COPY;
  protected readonly workflowBinding = "ONE_STEP_TASK";
  protected readonly hostBinding = "NO_MEMORY_HOST";
  protected readonly stepAgentBinding = "NO_MEMORY_AGENT";
  protected readonly reconcile = RECONCILE;
}

/** The default workflow, bound once for every tenant that runs on it. */
export { OneStepWorkflow } from "../src/workflow/one-step.js";

/** A pipeline that inherits `run()`: the constructor refuses it. */
export class NoRunTask extends TaskWorkflow<TestEnv> {
  protected async pipeline(): Promise<PipelineResult> {
    return { reply: "never" };
  }
}

const manifest: AgentManifest = {
  name: "da-core-test",
  description: "core's lifecycle test agent",
  version: "0.1.0",
  capabilities: { streaming: false, pushNotifications: true, extensions: [] },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: []
};

export const testHost = defineAgent({
  tenant: TEST_TENANT,
  manifest,
  agent: (env: TestEnv) => env.TEST_HOST
});

/** The tenant on {@link FakeHost}. */
export const FAKE_TENANT = "fake";
/** The tenant on {@link OneStepHost}. */
export const ONE_STEP_TENANT = "one-step";
/** The tenant on {@link NoMemoryHost}. */
export const NO_MEMORY_TENANT = "no-memory";

const a2a = createA2AWorker<TestEnv>({
  manifest,
  agents: [
    testHost,
    defineAgent({
      tenant: FAKE_TENANT,
      manifest,
      agent: (env: TestEnv) => env.FAKE_HOST
    }),
    defineAgent({
      tenant: ONE_STEP_TENANT,
      manifest,
      agent: (env: TestEnv) => env.ONE_STEP_HOST
    }),
    defineAgent({
      tenant: NO_MEMORY_TENANT,
      manifest,
      agent: (env: TestEnv) => env.NO_MEMORY_HOST
    })
  ]
});

/**
 * {@link PlainScheduled} and {@link DelegatingScheduled}, plain Durable Objects
 * for the `/alarm` specs — and the difference between them is the test.
 *
 * A lifecycle installs its runtime handlers only where the host does not
 * already have one, silently — so "the host defines its own `alarm()`" and "the
 * host does not" are two different installations of the same code, and only one
 * of them can be checked by reading it. {@link PlainScheduled} is the first,
 * {@link DelegatingScheduled} the second.
 *
 * Both take host jobs as well as schedules, through the same `marks`: a job
 * carries its mark as the payload.
 */
export class PlainScheduled extends DurableObject<Cloudflare.Env> {
  /** In-memory, so a spec can see *that* a callback ran, not only its effect. */
  readonly marks: string[] = [];

  readonly wake = installScheduler(this, {
    callbacks: {
      mark: (payload: { at: string }) => {
        this.marks.push(payload.at);
      }
    }
  });

  onJob({ job }: LifecycleJobContext): void {
    this.marks.push((job.payload as { at: string }).at);
  }
}

/** The shape the workspace object has: its own `alarm()`, delegating. */
export class DelegatingScheduled extends DurableObject<Cloudflare.Env> {
  readonly marks: string[] = [];
  /** Proves the host's own handler still runs after the lifecycle takes over. */
  ownAlarms = 0;

  readonly wake = installScheduler(this, {
    callbacks: {
      mark: (payload: { at: string }) => {
        this.marks.push(payload.at);
      }
    },
    hostOwns: ["alarm"]
  });

  onJob({ job }: LifecycleJobContext): void {
    this.marks.push((job.payload as { at: string }).at);
  }

  override async alarm(): Promise<void> {
    this.ownAlarms += 1;
    await this.wake.alarm();
  }
}

export default {
  async fetch(request: Request, env: TestEnv): Promise<Response> {
    return (await handleArtifactRoute(request, env)) ?? a2a(request, env);
  }
} satisfies ExportedHandler<TestEnv>;
