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
  installScheduler,
  type LifecycleJobContext
} from "../src/alarm/index.js";
import type { TaskState } from "@a2a-js/sdk";
import { Agent, getAgentByName } from "agents";
import type { ThinkModel, ThinkSubmissionInspection } from "@cloudflare/think";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { handleArtifactRoute } from "../src/artifacts/route.js";
import type { AgentManifest } from "../src/a2a/card.js";
import type { CoreEnv } from "../src/env.js";
import { StepAgent } from "../src/agent/agent.js";
import { ThinkSessionAgent } from "../src/agent/session.js";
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
  AuthKind,
  DefinitionDefaults,
  HarnessSnapshot
} from "../src/contract/identity.js";
import { sha256Hex } from "../src/digest.js";
import { TaskHost, type A2ACopy } from "../src/task/host.js";
import { TaskWorkflow, type TaskStep } from "../src/workflow/workflow.js";
import type {
  JobEvent,
  PipelineResult,
  Reconcile,
  StepJob,
  TaskParams
} from "../src/workflow/types.js";
import type { SubAgentSpec } from "../src/contract/subagent.js";
import {
  NOTE_MILESTONE,
  SubAgent,
  type SubAgentClass
} from "../src/subagent/subagent.js";
import { createA2AWorker, defineAgent } from "../src/worker/index.js";
import { ASKED } from "../src/agent/tools.js";
import {
  askApproval,
  askForm,
  askUser,
  call,
  scriptedModel,
  type MockStep,
  type ModelTurnView
} from "../src/testing/mock-model.js";
import { TEST_TENANT } from "../src/testing/auth.js";

/**
 * The Worker under test.
 *
 * `@dynamicagents/agents-core` is a library, not a Worker — but a Think agent only
 * runs inside workerd. So this is the minimal host that gives the pool
 * something to bind: a task host, the pipeline it runs, step agents on a
 * rule-based model, a sub-agent they await, one they detach, and core's
 * `Artifacts` object.
 *
 * Deliberately thin. Anything richer belongs in an app on this package, where a real agent
 * is the thing being tested rather than the lifecycle.
 */

export interface TestEnv extends CoreEnv {
  TEST_HOST: DurableObjectNamespace<TestHost>;
  TEST_AGENT: DurableObjectNamespace<TestAgent>;
  TEST_STEP_B: DurableObjectNamespace<TestStepB>;
  CAPPED_AGENT: DurableObjectNamespace<CappedAgent>;
  NOPROGRESS_AGENT: DurableObjectNamespace<NoProgressAgent>;
  /**
   * Test-only, from `vitest.config.ts`: a session made top-level, for a spec
   * that drives one directly rather than through a step agent.
   */
  TEST_SESSION: DurableObjectNamespace<TestSession>;
  TEST_TASK: Workflow<TaskParams>;
  TEST_BAD_TASK: Workflow<TaskParams>;
  FAKE_HOST: DurableObjectNamespace<FakeHost>;
  FAKE_AGENT: DurableObjectNamespace<FakeAgent>;
  FAKE_SESSION: DurableObjectNamespace<FakeSession>;
  THINK_HOST: DurableObjectNamespace<ThinkHost>;
  SUBSCRIPTION_HOST: DurableObjectNamespace<SubscriptionHost>;
  SUBSCRIPTION_AGENT: DurableObjectNamespace<SubscriptionAgent>;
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

/** The text of the most recent tool result, as the model was shown it. */
/** Each tool's result since the message that started the turn, in order. */
function toolOutputsSinceUser(view: ModelTurnView): string[] {
  const outputs: string[] = [];
  for (let i = view.prompt.length - 1; i >= 0; i--) {
    const message = view.prompt[i];
    if (message.role === "user") break;
    if (message.role !== "tool") continue;
    const part = message.content.find((p) => p.type === "tool-result") as
      { output?: { type: string; value: unknown } } | undefined;
    const value = part?.output?.value;
    outputs.unshift(typeof value === "string" ? value : JSON.stringify(value));
  }
  return outputs;
}

function lastToolOutput(view: ModelTurnView): string {
  for (let i = view.prompt.length - 1; i >= 0; i--) {
    const message = view.prompt[i];
    if (message.role !== "tool") continue;
    const part = message.content.find((p) => p.type === "tool-result") as
      { output?: { type: string; value: unknown } } | undefined;
    const value = part?.output?.value;
    return typeof value === "string" ? value : JSON.stringify(value);
  }
  return "";
}

function after(text: string, prefix: string): string | undefined {
  return text.startsWith(prefix) ? text.slice(prefix.length) : undefined;
}

/** The system prompt the model was shown. */
function systemText(view: ModelTurnView): string {
  return view.prompt
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
}

/**
 * How Think opens the context reminder it sends when a `remind` block changed
 * (the memory, the skill catalog): its own words. Joined to the last user
 * message, or after a tool's result as a message of its own.
 */
const REMINDER =
  "These context blocks changed after the system prompt was written.";

/**
 * The parent's script, keyed on the message that started the turn. Anything it
 * does not claim is echoed — which is how a follow-up turn answers: a finished
 * run arrives as an ordinary user message.
 */
function parentRule(view: ModelTurnView): MockStep {
  // A block changed by the step's own tool: the turn reports that tool's result.
  if (view.lastUserText.startsWith(REMINDER)) {
    return { text: lastToolOutput(view) };
  }
  // What the model was shown: the system prompt, then the message with any
  // reminder Think joined to it.
  if (view.lastUserText.startsWith("prompt?")) {
    return { text: `${systemText(view)}\n---\n${view.lastUserText}` };
  }
  const raw = view.lastUserText.split(REMINDER)[0]!.trim();
  // A retry is told so; only `flaky` behaves differently for it.
  if (raw === "retry:flaky") return { text: "recovered" };
  const text = after(raw, "retry:") ?? raw;
  if (["boom", "flaky", "broken"].includes(text)) {
    return { error: "told to fail" };
  }

  const answered = view.answered;
  const remember = after(text, "remember:");
  if (remember !== undefined) {
    return answered
      ? { text: lastToolOutput(view) }
      : call("set_context", { label: "memory", content: remember });
  }
  // A write, then an append, whatever the first answered: both results.
  const twice = after(text, "remember-then-append:");
  if (twice !== undefined) {
    const [first, more] = twice.split("|");
    const outputs = toolOutputsSinceUser(view);
    if (outputs.length === 0) {
      return call("set_context", { label: "memory", content: first });
    }
    if (outputs.length === 1) {
      return call("set_context", {
        label: "memory",
        content: more,
        action: "append"
      });
    }
    return { text: outputs.join("\n---\n") };
  }
  const soul = after(text, "setsoul:");
  if (soul !== undefined) {
    return answered
      ? { text: lastToolOutput(view) }
      : call("definition_set_soul", { soul });
  }
  const skill = after(text, "skill:");
  if (skill !== undefined) {
    return answered
      ? { text: lastToolOutput(view) }
      : call("activate_skill", { name: skill });
  }
  const reason = after(text, "reason:");
  if (reason !== undefined) {
    return { reasoning: "weighing it up", text: reason };
  }
  const ask = after(text, "ask:");
  if (ask !== undefined) {
    return answered ? { text: "asked" } : askUser(ask, ["Yes", "No"]);
  }
  // `<artifact>@<version>`, as artifact_create answers them.
  const artifact = after(text, "approve-artifact:");
  if (artifact !== undefined) {
    const [id, version] = artifact.split("@") as [string, string];
    return answered
      ? { text: lastToolOutput(view) }
      : askApproval("Approve this?", id, version);
  }
  // Several questions in one call: a choice explained, a choice of many, and
  // words. The answers come back as one message, which is echoed.
  if (text === "form:") {
    if (answered) return {};
    return askForm({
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
  }
  // A choice beside an approval, in one call.
  const approveForm = after(text, "approve-form:");
  if (approveForm !== undefined) {
    return answered
      ? { text: lastToolOutput(view) }
      : askForm({
          questions: [
            {
              question: "Which merge?",
              options: [{ label: "Squash" }, { label: "Rebase" }]
            },
            {
              question: "Approve this?",
              artifact: approveForm.split("@")[0],
              version: approveForm.split("@")[1]
            }
          ]
        });
  }
  const wait = after(text, "wait:");
  if (wait !== undefined) {
    return answered
      ? { text: `waited ${wait}` }
      : call("test_wait", { seconds: Number(wait) });
  }
  const closing = after(text, "closing:");
  if (closing !== undefined) {
    // A step that waits, then one that would act — if the turn went on.
    if (!answered) return call("test_wait", { seconds: Number(closing) });
    return lastToolOutput(view).includes("waited")
      ? call("test_mark", {})
      : { text: "went on" };
  }
  const delegate = after(text, "delegate:");
  if (delegate !== undefined) {
    return answered
      ? { text: lastToolOutput(view) }
      : call("test_child", { task: delegate }, "Delegating.");
  }
  // Start a run in the background, then ask the person something while it
  // works: the result lands on a job that is waiting on an answer.
  const bgask = after(text, "bgask:");
  if (bgask !== undefined) {
    if (lastToolOutput(view) === ASKED) return {};
    return answered
      ? askUser("Carry on?", ["Yes", "No"])
      : call("test_background", { task: bgask }, "Started in the background.");
  }
  // A background result that needs the person: its follow-up turn asks about
  // it, by the child's own words.
  const result = /child did: (please-ask\S*)/.exec(text)?.[1];
  if (result !== undefined) {
    return answered
      ? { text: lastToolOutput(view) }
      : askUser(`About ${result}?`, ["Yes", "No"]);
  }
  const bg2 = after(text, "bgdelegate2:");
  if (bg2 !== undefined) {
    if (answered) return {};
    const [first, second] = bg2.split("|");
    return {
      text: "Started two in the background.",
      calls: [
        { toolName: "test_background", input: { task: first } },
        { toolName: "test_background", input: { task: second } }
      ]
    };
  }
  const bg = after(text, "bgdelegate:");
  if (bg !== undefined) {
    return answered
      ? { text: lastToolOutput(view) }
      : call("test_background", { task: bg }, "Started in the background.");
  }
  if (text === "whoami") {
    return answered ? { text: lastToolOutput(view) } : call("test_whoami", {});
  }
  // Two steps, each saying something before its tool call, and the first
  // sentence in several deltas: what the pre-call flush is read through. The
  // first call parks in `test_hold`, so the spec reads that sentence with the
  // step provably still open.
  const narrate = after(text, "narrate:");
  if (narrate !== undefined) {
    const out = lastToolOutput(view);
    if (out === "marked") return { text: "narrated" };
    if (out.includes("held")) return call("test_mark", {}, "Then marking.");
    return call("test_hold", { key: narrate }, ["  First, ", "waiting.\n"]);
  }
  // One step, two calls, a sentence before each: only the first is flushed. The
  // last call parks, so the step stays open while the spec reads what arrived.
  const twocalls = after(text, "twocalls:");
  if (twocalls !== undefined) {
    return answered
      ? { text: "both ran" }
      : {
          text: "Before the first.",
          calls: [
            { toolName: "test_mark", input: {} },
            {
              toolName: "test_hold",
              input: { key: twocalls },
              text: "Before the second."
            }
          ]
        };
  }
  return { text: after(text, "echo:") ?? text };
}

/**
 * A sub-agent's script: `sleep:N` sleeps in a tool, narrating first. `cut:N`
 * says `step k.` and parks in `child_park`, N times, then answers: a spec
 * evicts the object at each park.
 */
function childRule(view: ModelTurnView): MockStep {
  const text = view.lastUserText;
  if (text === "fail") return { error: "child told to fail" };
  if (text === "note-at") {
    return view.answered
      ? { text: "child did: note-at" }
      : call("child_note_at", {}, "noting");
  }
  const sleep = after(text, "sleep:");
  if (sleep !== undefined) {
    return view.answered
      ? { text: `child did: sleep:${sleep}` }
      : call("child_sleep", { seconds: Number(sleep) }, `working on ${text}`);
  }
  // Read off the run's own message: a recovery asks with a prompt of its own.
  const cut = userTexts(view)
    .map((said) => after(said, "cut:"))
    .find((n) => n !== undefined);
  if (cut !== undefined) {
    const said = stepsSaid(view);
    return said < Number(cut)
      ? call("child_park", {}, `step ${said + 1}.`)
      : { text: "the answer." };
  }
  return { text: `child did: ${text}` };
}

function userTexts(view: ModelTurnView): string[] {
  return view.prompt
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content)
    .flatMap((part) => (part.type === "text" ? [part.text.trim()] : []));
}

/**
 * How many `step k.` the assistant has said. Counted from its text, not its
 * tool results: a cut can lose the call that followed one.
 */
function stepsSaid(view: ModelTurnView): number {
  return view.prompt
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.content)
    .filter((part) => part.type === "text" && /^step \d+\.$/.test(part.text))
    .length;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true }
    );
  });
}

const waitTool = tool({
  description: "Wait in this turn.",
  inputSchema: z.object({ seconds: z.number().min(0) }),
  execute: async ({ seconds }, { abortSignal }) => {
    await sleep(seconds * 1000, abortSignal);
    return { waited: seconds };
  }
});

const taskInput = z.object({ task: z.string() });

const CHILD_SPEC: SubAgentSpec<{ task: string }, TestEnv> = {
  name: "test_child",
  description: "Hand a task to the test sub-agent and wait for it.",
  inputSchema: taskInput,
  soul: "You are the test sub-agent.",
  formatInput: (input) => input.task,
  prepare: async ({ runId, input }) => {
    // Long enough for a spec to cancel the task while it prepares.
    if (input.task === "slowprep") await sleep(2_000);
    return { lease: `lease:${runId}` };
  },
  /** Durable, like `onTaskSettled`: a spec reads every release. */
  settle: async ({ runId, result, parent }) => {
    parent.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS test_released (run_id TEXT, status TEXT)"
    );
    parent.storage.sql.exec(
      "INSERT INTO test_released VALUES (?, ?)",
      runId,
      result.status
    );
  }
};

const BACKGROUND_SPEC: SubAgentSpec<{ task: string }, TestEnv> = {
  ...CHILD_SPEC,
  name: "test_background",
  description: "Hand a long task to the background sub-agent.",
  detached: true
};

/** When `child_note_at`'s note says it happened. */
export const EARLIER_NOTE_AT = 1_700_000_000_000;

abstract class TestSubAgentBase extends SubAgent<TestEnv> {
  getModel(): ThinkModel {
    return scriptedModel(childRule);
  }

  override getTools(): ToolSet {
    return {
      ...super.getTools(),
      child_sleep: tool({
        description: "Do a piece of long work.",
        inputSchema: z.object({ seconds: z.number().min(0) }),
        execute: async ({ seconds }, { abortSignal }) => {
          await sleep(seconds * 1000, abortSignal);
          return { slept: seconds };
        }
      }),
      child_note_at: tool({
        description: "File a note that happened before it is filed.",
        inputSchema: z.object({}),
        execute: async () => {
          await this.note(
            "child:at",
            "an earlier note",
            undefined,
            EARLIER_NOTE_AT
          );
          return { noted: true };
        }
      }),
      child_park: tool({
        description: "Work until the object is evicted.",
        inputSchema: z.object({}),
        execute: async (_input, { abortSignal }) => {
          this.sql`CREATE TABLE IF NOT EXISTS test_parks (at INTEGER)`;
          this.sql`INSERT INTO test_parks VALUES (${Date.now()})`;
          await sleep(60_000, abortSignal);
          return { parked: true };
        }
      })
    };
  }

  /**
   * Age this run's turn by `ms`, as the runtime's ceiling ages one it cuts:
   * Think reads a turn's age from its chat fiber, its task run and its stream.
   */
  async debugAge(ms: number): Promise<number> {
    let aged = 0;
    for (const table of [
      "cf_agents_runs",
      "cf_agents_task_runs",
      "cf_agents_streams"
    ]) {
      aged += this.ctx.storage.sql.exec(
        `UPDATE ${table} SET created_at = created_at - ?`,
        ms
      ).rowsWritten;
    }
    return aged;
  }

  /** How often this run parked in `child_park`, and the messages it wrote. */
  async debugRun(): Promise<{ parks: number; assistantMessages: number }> {
    this.sql`CREATE TABLE IF NOT EXISTS test_parks (at INTEGER)`;
    return {
      parks:
        this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM test_parks`[0]?.n ??
        0,
      assistantMessages: (await this.getMessages()).filter(
        (m) => m.role === "assistant"
      ).length
    };
  }
}

export class TestChild extends TestSubAgentBase {
  static override spec = CHILD_SPEC as SubAgentSpec<never, never>;
}

export class TestBackground extends TestSubAgentBase {
  static override spec = BACKGROUND_SPEC as SubAgentSpec<never, never>;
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
  runs: {
    runId: string;
    status: string;
    parks: number;
    assistantMessages: number;
  }[];
  reports: StepReportDebug[];
  /** Every run a spec's `settle` released, in the job's session. */
  released: { runId: string; status: string }[];
  /** How many `test_mark` calls ran, in the job's session. */
  marks: number;
}

/** What a session reports of a task's work, as {@link JobDebug} carries it. */
type SessionDebug = Pick<JobDebug, "work" | "runs" | "released" | "marks">;

/**
 * The test session: the scripted model, the sub-agents, and the tools a spec
 * steers a turn with. Every test agent's contexts run in one of these.
 */
export class TestSession extends ThinkSessionAgent<TestEnv> {
  protected readonly compactAfterTokens = 100_000;
  protected readonly keepRecentTokens = 20_000;

  /** A parked `test_hold`, by key, with the resolve that frees it. */
  readonly #holding = new Map<string, () => void>();
  /**
   * Keys released before any turn parked on them. Without this latch a release
   * that wins the race against the tool call is simply lost, and the turn it
   * was meant to free parks until the object dies — a hang where the hold is
   * there to buy certainty.
   */
  readonly #releasedHolds = new Set<string>();

  /**
   * An input submitted as a turn settles: after its last step has run, before
   * the session reads what the turn means for its run. Set in the object.
   */
  lateInput?: { input: HarnessInput; options: SubmitOptions };

  /** The declared scheduled tasks this session armed, by id. */
  async debugScheduledTasks(): Promise<string[]> {
    try {
      return this.sql<{ task_id: string }>`
        SELECT task_id FROM cf_think_scheduled_tasks
        WHERE schedule_id IS NOT NULL`.map((r) => r.task_id);
    } catch {
      return [];
    }
  }

  getModel(): ThinkModel {
    return scriptedModel(parentRule);
  }

  protected override async onSubmissionStatus(
    submission: ThinkSubmissionInspection
  ): Promise<void> {
    const late = this.lateInput;
    if (late && submission.status === "completed") {
      this.lateInput = undefined;
      await this.submit(late.input, late.options);
    }
    await super.onSubmissionStatus(submission);
  }

  override getSubAgents(): SubAgentClass[] {
    return [TestChild, TestBackground];
  }

  override getTools(): ToolSet {
    return {
      ...super.getTools(),
      test_wait: waitTool,
      test_whoami: tool({
        description: "Say which task, job and role this turn is for.",
        inputSchema: z.object({}),
        execute: async () => {
          const metadata = this.turnMetadata();
          return JSON.stringify({
            taskId: this.turnTaskId() ?? null,
            stepJobId: metadata?.stepJobId ?? null,
            role: metadata?.role ?? null
          });
        }
      }),
      test_mark: tool({
        description: "Act on the world.",
        inputSchema: z.object({}),
        execute: async () => {
          this.sql`CREATE TABLE IF NOT EXISTS test_marks (at INTEGER)`;
          this.sql`INSERT INTO test_marks VALUES (${Date.now()})`;
          return "marked";
        }
      }),
      test_hold: tool({
        description: "Wait in this turn until the caller releases it.",
        inputSchema: z.object({ key: z.string() }),
        execute: ({ key }, { abortSignal }) => this.#hold(key, abortSignal)
      })
    };
  }

  /**
   * Park the turn until {@link releaseHold}, so a spec holds a step open for as
   * long as it needs rather than racing a sleep. Abort-aware like
   * {@link waitTool}, so a canceled turn does not stay parked.
   */
  #hold(key: string, signal?: AbortSignal): Promise<{ held: string }> {
    if (this.#releasedHolds.delete(key)) return Promise.resolve({ held: key });
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("aborted"));
      const onAbort = () => {
        this.#holding.delete(key);
        reject(new Error("aborted"));
      };
      this.#holding.set(key, () => {
        signal?.removeEventListener("abort", onAbort);
        resolve({ held: key });
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * The MCP servers this session was told to connect and drop, recorded
   * rather than reached: the pool blocks every outbound fetch. As the SDK
   * does, a server is registered before it connects, and stays registered when
   * it fails, so an id still registered refuses a second add. A URL on
   * `fail.test` fails to connect, and one on `auth.test` asks for OAuth.
   * `never`, because no one result type satisfies both of the SDK's overloads.
   */
  override async addMcpServer(
    name: string,
    url: string | DurableObjectNamespace,
    options?: unknown
  ): Promise<never> {
    if (typeof url !== "string") throw new Error("by URL only, here");
    const id = (options as { id?: string } | undefined)?.id ?? `own-${name}`;
    this.#mcpTables();
    this.sql`INSERT INTO test_mcp VALUES ('add', ${id}, ${url})`;
    if (this.sql`SELECT id FROM test_mcp_registered WHERE id = ${id}`.length) {
      throw new Error(`MCP server id "${id}" is already in use`);
    }
    this.sql`INSERT INTO test_mcp_registered VALUES (${id}, ${url})`;
    const host = new URL(url).hostname;
    if (host === "fail.test") {
      throw new Error(`Failed to connect to MCP server at ${url}`);
    }
    const result =
      host === "auth.test"
        ? { id, state: "authenticating", authUrl: "https://auth.test/go" }
        : { id, state: "ready" };
    return result as never;
  }

  /** Recorded, then refused for an id a spec marked stuck. */
  override async removeMcpServer(id: string): Promise<void> {
    this.#mcpTables();
    this.sql`INSERT INTO test_mcp VALUES ('remove', ${id}, '')`;
    if (this.sql`SELECT id FROM test_mcp_stuck WHERE id = ${id}`.length > 0) {
      throw new Error("could not remove");
    }
    this.sql`DELETE FROM test_mcp_registered WHERE id = ${id}`;
  }

  #mcpTables(): void {
    this
      .sql`CREATE TABLE IF NOT EXISTS test_mcp (call TEXT, id TEXT, url TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS test_mcp_stuck (id TEXT PRIMARY KEY)`;
    this.sql`CREATE TABLE IF NOT EXISTS test_mcp_registered (
      id TEXT PRIMARY KEY, url TEXT)`;
  }

  /** The ids registered with the SDK now, connected or not. */
  async debugMcpRegistered(): Promise<string[]> {
    this.#mcpTables();
    return this.sql<{ id: string }>`
      SELECT id FROM test_mcp_registered ORDER BY id`.map((r) => r.id);
  }

  /** Make removing `id` fail, or work again. */
  async debugMcpStuck(id: string, stuck: boolean): Promise<void> {
    this.sql`CREATE TABLE IF NOT EXISTS test_mcp_stuck (id TEXT PRIMARY KEY)`;
    if (stuck) this.sql`INSERT OR IGNORE INTO test_mcp_stuck VALUES (${id})`;
    else this.sql`DELETE FROM test_mcp_stuck WHERE id = ${id}`;
  }

  /** Submit every open turn again, as a retry or a recovery would. */
  async debugResumeOpenTurns(): Promise<void> {
    await Promise.all(this.runs.openTurns().map((t) => this.resumeTurn(t)));
  }

  /** Connect a server of the deployment's own, not the Definition's. */
  async debugAddOwnMcp(name: string, url: string, id: string): Promise<void> {
    await this.addMcpServer(name, url, { id });
  }

  /** Every MCP call this session made, in order. */
  async debugMcp(): Promise<{ call: string; id: string; url: string }[]> {
    this
      .sql`CREATE TABLE IF NOT EXISTS test_mcp (call TEXT, id TEXT, url TEXT)`;
    return this.sql<{ call: string; id: string; url: string }>`
      SELECT call, id, url FROM test_mcp ORDER BY rowid`;
  }

  /** A session a spec makes top-level has no parent: its own name stands in. */
  override callerKey(): string {
    return this.parentPath.length > 0 ? super.callerKey() : this.name;
  }

  /** The keys parked in `test_hold` right now. */
  async debugHolding(): Promise<string[]> {
    return [...this.#holding.keys()];
  }

  /**
   * End the busy run without stopping its turn, as a run whose stop has not
   * reached a recovered continuation is.
   */
  async debugEndRun(): Promise<void> {
    const run = this.runs.busy();
    if (run) {
      this.runs.beginEnd(run.runId, { status: "unanswered", reason: "test" });
    }
  }

  /** Free a parked `test_hold`, or, with `latch`, the next turn that parks on it. */
  async releaseHold(key: string, latch: boolean): Promise<boolean> {
    const free = this.#holding.get(key);
    if (!free) {
      if (latch) this.#releasedHolds.add(key);
      return false;
    }
    this.#holding.delete(key);
    free();
    return true;
  }

  /** A task's work in this session, and what its runs did. As JSON. */
  async debugWork(taskId: string): Promise<string> {
    const rows = this.sql<{ run_id: string }>`
      SELECT run_id FROM da_harness_runs`.flatMap((r) =>
      this.runs.workRows(r.run_id)
    );
    const mine = rows.filter((w) => w.taskId === taskId);
    const runs: SessionDebug["runs"] = [];
    for (const work of mine) {
      const Cls = work.name === "TestBackground" ? TestBackground : TestChild;
      const child = await this.dynamicAgents.get(Cls, work.workId);
      const inspection = await child.inspectAgentToolRun(work.workId);
      runs.push({
        runId: work.workId,
        status: inspection?.status ?? "unknown",
        ...(await child.debugRun())
      });
    }
    this
      .sql`CREATE TABLE IF NOT EXISTS test_released (run_id TEXT, status TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS test_marks (at INTEGER)`;
    const debug: SessionDebug = {
      work: mine.map((w) => ({
        workId: w.workId,
        kind: w.kind,
        name: w.name,
        open: w.open,
        settled: w.settled
      })),
      runs,
      released: this.sql<{ run_id: string; status: string }>`
        SELECT run_id, status FROM test_released`.map((r) => ({
        runId: r.run_id,
        status: r.status
      })),
      marks:
        this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM test_marks`[0]?.n ?? 0
    };
    return JSON.stringify(debug);
  }

  /** The stored transcript, as JSON. */
  async debugMessages(): Promise<string> {
    return JSON.stringify(await this.getMessages());
  }

  /** Every submission's status, sorted. */
  async debugSubmissions(): Promise<string[]> {
    return (await this.listSubmissions()).map((s) => s.status).sort();
  }

  /**
   * Age the running turn by `ms`, as the runtime's ceiling ages one it cuts:
   * Think reads a turn's age from its chat fiber, its task run and its stream.
   */
  async debugAge(ms: number): Promise<number> {
    let aged = 0;
    for (const table of [
      "cf_agents_runs",
      "cf_agents_task_runs",
      "cf_agents_streams"
    ]) {
      aged += this.ctx.storage.sql.exec(
        `UPDATE ${table} SET created_at = created_at - ?`,
        ms
      ).rowsWritten;
    }
    return aged;
  }

  /** Age a sub-agent run's turn: see {@link TestSubAgentBase.debugAge}. */
  async debugAgeRun(runId: string, ms: number): Promise<number> {
    const work = this.runs.work(runId);
    const Cls = work?.name === "TestBackground" ? TestBackground : TestChild;
    return (await this.dynamicAgents.get(Cls, runId)).debugAge(ms);
  }
}

/** Rejects every detached dispatch synchronously: its cap is zero. */
export class CappedSession extends TestSession {
  override maxConcurrentAgentTools = 0;
}

/**
 * Drops a child's live notes, so a spec can prove the finish replay delivers
 * them. Selected by class and not by the object's name: a name is a routing
 * value, so a fixture reading one is a fixture that stops suppressing the day
 * routing changes what it composes, and the spec goes quietly vacuous.
 *
 * It records what it dropped, because the transcript alone cannot show the
 * replay did the work: the replay dedupes on the note's key, so a run whose
 * live notes all landed ends with the same entries as one whose notes only the
 * replay filed.
 */
export class NoProgressSession extends TestSession {
  override async onProgress(
    ...args: Parameters<TestSession["onProgress"]>
  ): Promise<void> {
    const [run, progress] = args;
    if (progress.milestone !== NOTE_MILESTONE) {
      await super.onProgress(...args);
      return;
    }
    this.sql`CREATE TABLE IF NOT EXISTS test_dropped_notes (run_id TEXT)`;
    this.sql`INSERT INTO test_dropped_notes VALUES (${run.runId})`;
  }

  /** The runs whose live notes this object dropped, one row per note. */
  async debugDroppedNotes(): Promise<string[]> {
    this.sql`CREATE TABLE IF NOT EXISTS test_dropped_notes (run_id TEXT)`;
    return this.sql<{
      run_id: string;
    }>`SELECT run_id FROM test_dropped_notes`.map((r) => r.run_id);
  }
}

export class TestAgent extends StepAgent<TestEnv> {
  /** The session class this agent's contexts run in. */
  protected readonly sessionClass: typeof TestSession = TestSession;
  protected readonly memory: boolean = true;
  protected readonly auth: AuthKind = "api";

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
    return this.thinkHarness(this.sessionClass);
  }

  /** A context's session, for what a spec reads of it. */
  async #session(contextId: string) {
    return this.dynamicAgents.get(
      this.sessionClass,
      await sha256Hex(contextId)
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

  /** The keys parked in `test_hold` right now, in any of this agent's sessions. */
  async debugHolding(): Promise<string[]> {
    const keys: string[] = [];
    for (const contextId of this.#contexts()) {
      keys.push(...(await (await this.#session(contextId)).debugHolding()));
    }
    return keys;
  }

  /** Free a parked `test_hold`, or the next turn that parks on that key. */
  async releaseHold(key: string): Promise<void> {
    const contexts = this.#contexts();
    for (const contextId of contexts) {
      if (await (await this.#session(contextId)).releaseHold(key, false)) {
        return;
      }
    }
    for (const contextId of contexts) {
      await (await this.#session(contextId)).releaseHold(key, true);
    }
  }

  /** A retry is told so: the scripted model keys on the `retry:` prefix. */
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
          await (await this.#session(row.contextId)).debugWork(row.taskId)
        ) as SessionDebug)
      : { work: [], runs: [], released: [], marks: 0 };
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

  /** The stored transcript of a job's session, as JSON. */
  async debugMessages(stepJobId: string): Promise<string> {
    const row = this.ledger.row(stepJobId);
    if (!row) return "[]";
    return (await this.#session(row.contextId)).debugMessages();
  }

  /** The MCP calls a context's session made: see {@link TestSession.debugMcp}. */
  async debugMcp(
    contextId: string
  ): Promise<{ call: string; id: string; url: string }[]> {
    return (await this.#session(contextId)).debugMcp();
  }

  /** See {@link TestSession.debugMcpRegistered}. */
  async debugMcpRegistered(contextId: string): Promise<string[]> {
    return (await this.#session(contextId)).debugMcpRegistered();
  }

  /** See {@link TestSession.debugMcpStuck}. */
  async debugMcpStuck(
    contextId: string,
    id: string,
    stuck: boolean
  ): Promise<void> {
    await (await this.#session(contextId)).debugMcpStuck(id, stuck);
  }

  /** See {@link TestSession.debugResumeOpenTurns}. */
  async debugResumeOpenTurns(contextId: string): Promise<void> {
    await (await this.#session(contextId)).debugResumeOpenTurns();
  }

  /** Connect a server in a context's session, as a deployment's own code would. */
  async debugAddOwnMcp(
    contextId: string,
    name: string,
    url: string,
    id: string
  ): Promise<void> {
    await (await this.#session(contextId)).debugAddOwnMcp(name, url, id);
  }

  /** A job's session, for a spec that reads or ages its turn. */
  async debugSession(stepJobId: string) {
    const row = this.ledger.row(stepJobId);
    if (!row) throw new Error(`no job ${stepJobId}`);
    return this.#session(row.contextId);
  }

  /**
   * Evict a job's session, as the runtime cuts a turn: the facet stops at
   * once, keeps its storage, and starts again on the next call that reaches it.
   */
  async debugEvictSession(stepJobId: string): Promise<void> {
    const row = this.ledger.row(stepJobId);
    if (!row) throw new Error(`no job ${stepJobId}`);
    this.dynamicAgents.abort(
      this.sessionClass,
      await sha256Hex(row.contextId),
      new Error("cut")
    );
  }

  async debugEndRun(stepJobId: string): Promise<void> {
    await (await this.debugSession(stepJobId)).debugEndRun();
  }

  async debugSubmissions(stepJobId: string): Promise<string[]> {
    return (await this.debugSession(stepJobId)).debugSubmissions();
  }

  async debugScheduledTasks(stepJobId: string): Promise<string[]> {
    return (await this.debugSession(stepJobId)).debugScheduledTasks();
  }

  async debugAge(stepJobId: string, ms: number): Promise<number> {
    return (await this.debugSession(stepJobId)).debugAge(ms);
  }

  async debugAgeRun(
    stepJobId: string,
    runId: string,
    ms: number
  ): Promise<number> {
    return (await this.debugSession(stepJobId)).debugAgeRun(runId, ms);
  }

  /** The runs whose live notes a job's session dropped. */
  async debugDroppedNotes(stepJobId: string): Promise<string[]> {
    const row = this.ledger.row(stepJobId);
    if (!row) return [];
    const session = (await this.#session(row.contextId)) as unknown as {
      debugDroppedNotes(): Promise<string[]>;
    };
    return session.debugDroppedNotes();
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

/** Its sessions reject every detached dispatch synchronously. */
export class CappedAgent extends TestAgent {
  protected override readonly sessionClass = CappedSession;
}

/** A second step agent class, so a pipeline can span two namespaces. */
export class TestStepB extends TestAgent {}

/** Its sessions drop a child's live notes. */
export class NoProgressAgent extends TestAgent {
  protected override readonly sessionClass = NoProgressSession;
}

/** An identity on subscriptions, keeping no memory. */
export class SubscriptionAgent extends TestAgent {
  protected override readonly memory = false;
  protected override readonly auth = "subscription";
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
 *  - `capped:<text>` — the one step, on {@link CappedAgent};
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

    for (const [prefix, agent] of [
      ["capped:", "CAPPED_AGENT"],
      ["noprogress:", "NOPROGRESS_AGENT"]
    ] as const) {
      const input = after(text, prefix);
      if (input !== undefined) {
        return {
          reply: await step.agent("main", {
            agent,
            input,
            reconcile: RECONCILE
          })
        };
      }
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
 * run whatever loop runs it (`src/agent/harness.spec.ts`):
 *
 *  - `hold:<k>`: the run stays busy until {@link FakeSession.release}`(k)`;
 *  - `ask:<question>`: the run asks it, and stays busy until the next input;
 *  - `note:<a>|<b>`: the run notes each, keyed by its text, then as below;
 *  - anything else: taken in, answering every question the run asked.
 *
 * An input to a busy session folds into its run at once. A run ends once it
 * holds nothing and asks nothing, `done` with the texts it took in, one per
 * line. Its events are pushed through a queue, as the `think` session's are.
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
  protected readonly auth = "api";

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

  /** Forget the pin, as an identity from before there was one has none. */
  async debugUnpin(): Promise<void> {
    this.harnessPin.kind();
    this.sql`DELETE FROM da_harness_pin`;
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

/** A tenant on the default workflow and the `think` harness. */
export class ThinkHost extends TaskHost<TestEnv> {
  protected readonly copy = COPY;
  protected readonly workflowBinding = "ONE_STEP_TASK";
  protected readonly hostBinding = "THINK_HOST";
  protected readonly stepAgentBinding = "TEST_AGENT";
  protected readonly reconcile = RECONCILE;
}

/** A tenant on the default workflow whose identity holds subscriptions. */
export class SubscriptionHost extends TaskHost<TestEnv> {
  protected readonly copy = COPY;
  protected readonly workflowBinding = "ONE_STEP_TASK";
  protected readonly hostBinding = "SUBSCRIPTION_HOST";
  protected readonly stepAgentBinding = "SUBSCRIPTION_AGENT";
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
/** The tenant on {@link ThinkHost}. */
export const THINK_TENANT = "think";
/** The tenant on {@link SubscriptionHost}. */
export const SUBSCRIPTION_TENANT = "subscription";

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
      tenant: THINK_TENANT,
      manifest,
      agent: (env: TestEnv) => env.THINK_HOST
    }),
    defineAgent({
      tenant: SUBSCRIPTION_TENANT,
      manifest,
      agent: (env: TestEnv) => env.SUBSCRIPTION_HOST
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
