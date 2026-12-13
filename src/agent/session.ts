import {
  Think,
  defaultContextOverflowClassifier,
  type Action,
  type ThinkModel,
  type ThinkScheduledTasks,
  type ThinkSession,
  type ThinkSubmissionInspection,
  type ToolCallContext,
  type ToolCallDecision,
  type TurnConfig,
  type TurnContext
} from "@cloudflare/think";
import {
  getAgentByName,
  type Agent,
  type AgentToolLifecycleResult,
  type AgentToolMilestone,
  type AgentToolProgressSnapshot,
  type AgentToolRunInfo
} from "agents";
import type { ContextConfig } from "agents/context";
import {
  parseSkill,
  parseSkillResourcePath,
  SkillResourceNotFoundError,
  type ListedSkill,
  type SkillResourceInfo,
  type SkillResourceKind,
  type SkillSource
} from "agents/skills";
import {
  tool,
  type LanguageModel,
  type Tool,
  type ToolSet,
  type UIMessage
} from "ai";
import { SelfOrigin } from "../a2a/self-origin.js";
import { assertArtifactsBound } from "../artifacts/binding.js";
import { readEntryDetail } from "../artifacts/detail.js";
import {
  reopenTranscript,
  settleTranscript,
  transcribeNote
} from "../artifacts/transcript.js";
import {
  PluginSetupError,
  assemblePlugins,
  type AssembledPlugins
} from "../contract/assemble.js";
import {
  RUN_ABORTED,
  type AskReceipt,
  type HarnessAddress,
  type HarnessAsk,
  type HarnessEvent,
  type HarnessEventSink,
  type HarnessInput,
  type Receipt,
  type SubmitOptions
} from "../contract/harness.js";
import {
  MEMORY_FILE,
  type HarnessIdentity,
  type McpServerEntry,
  type MemoryWriteResult
} from "../contract/identity.js";
import type { AgentPlugin, PluginContext } from "../contract/plugin.js";
import type {
  SubAgentSettleContext,
  SubAgentSpec
} from "../contract/subagent.js";
import type { CoreEnv } from "../env.js";
import { TASK_RETENTION_MS } from "../ledger.js";
import {
  NOTE_MILESTONE,
  type NoteData,
  type SubAgentClass,
  type SubAgentEnvelope
} from "../subagent/subagent.js";
import { compaction, SEND_REASONING } from "./history.js";
import {
  IDENTITY_TOOLS,
  identityToolsFor,
  type IdentityToolTarget
} from "./identity-tools.js";
import { latestRunId, readTurn } from "./outcome.js";
import { SessionRuns } from "./session-runs.js";
import { SessionSnapshot, type ConnectedServer } from "./session-snapshot.js";
import {
  ASKED,
  ASK_USER_TOOL_NAME,
  askUserToolFor,
  searchHistoryTool,
  SEARCH_HISTORY_TOOL_NAME
} from "./tools.js";

/**
 * What a `think` session reads of an input's metadata, all of it optional. The
 * rest of the metadata rides along untouched, and {@link
 * ThinkSessionAgent.turnMetadata} hands all of it to a subclass.
 */
export interface SessionTurnMetadata {
  /**
   * The A2A task the input is for: what gateway attribution, the transcript
   * and a sub-agent's `prepare` and `settle` name.
   */
  taskId?: string;
  /** The caller block's text. */
  caller?: string;
  /** Where this deployment's own origin is learned from. */
  jku?: string;
}

/** What every message of a turn is stamped with: its input's, and where it ran. */
type TurnStamp = SessionTurnMetadata &
  Record<string, unknown> & { runId: string; turn: number };

/** How a queued job that must land is retried. */
const DELIVERY_RETRY = {
  maxAttempts: 8,
  baseDelayMs: 2_000,
  maxDelayMs: 300_000
};

/** The most events one push or one pull carries. */
const EVENT_PAGE = 100;

/** The context block the identity's shared memory is read and written through. */
const MEMORY_BLOCK = "memory";

/** The skill source the Definition's skills are listed from. */
const DEFINITION_SKILLS = "definition";

/** What the session reaches its identity's RPCs through. */
type IdentityStub = HarnessIdentity &
  IdentityToolTarget & {
    harnessMayAskApproval(ids: string[]): Promise<string[]>;
  };

/** Who wrote a note: the sub-agent class and its per-parent ordinal. */
interface NoteSource {
  type: string;
  ordinal: number;
}

/** What `set_context` tells the model when memory refused its write. */
function memoryRefusal(result: MemoryWriteResult | undefined): string {
  if (!result) return "memory did not answer this write";
  if (result.current === undefined)
    return result.reason ?? "memory refused this write";
  if (result.current === null) {
    return "another conversation removed memory after your copy of it, so this write was not applied. Write it again if your change still holds.";
  }
  return `another conversation changed memory after your copy of it, so this write was not applied. It now reads as below: write it again with your change made to this.\n\n${result.current.content}`;
}

/**
 * An error as a log line, without the server URL it may embed: a URL can
 * carry what its writer should not have put in it.
 */
function redacted(err: unknown, url: string): string {
  return String(err).replaceAll(url, "<url>");
}

/** A note replay the queue retries. */
interface NotesJob {
  runId: string;
  source: NoteSource;
}

/**
 * A `think` harness session: one Think conversation per A2A context, a facet
 * of the identity's step agent, named by the context's hash. It implements
 * {@link file://../contract/harness.ts HarnessSession}, and knows nothing of
 * step jobs: what an input is for rides in its metadata, and what a run did
 * goes back to the operation's `reportTo` as numbered events.
 *
 * These rules hold it, beside the run ledger's own (`./session-runs.ts`):
 *
 *  - **A run outlives its turns.** Its first turn takes the input that started
 *    it, each later one takes the inbox, and a detached sub-agent's result is a
 *    later one's input. The run ends on a turn that leaves nothing behind.
 *  - **`onSubmissionStatus` is not a delivery channel.** It fires inside the
 *    turn slot and its errors are only logged, so it does the guarded write,
 *    which writes the event in the same write, and hands the push to a durable
 *    queue.
 *  - **A turn the runtime cuts is continued while its run is running,** under
 *    its own submission, at the cost of the step in flight.
 *  - **A turn of a run that has ended does nothing.** It is not recovered, its
 *    tools are refused, and it stops at its next step.
 *  - **A run reads its identity as the run began.** Its first turn takes the
 *    Definition, the shared memory and the auth kind from its `reportTo`
 *    ({@link file://../contract/identity.ts HarnessIdentity}); every later
 *    turn of it, a recovered one included, reads that same snapshot. The
 *    Definition's soul is the system prompt, its skills are Think's, and its
 *    MCP servers are connected here.
 *
 * A subclass supplies the model and the compaction values; core ships no
 * prompt copy. A subclass that overrides a Think hook this class implements
 * calls `super`.
 *
 * It must be exported from the Worker under its own class name. A deployment
 * binds no namespace for it: a facet's storage lives under the bound parent.
 */
export abstract class ThinkSessionAgent<
  Env extends Cloudflare.Env & CoreEnv = Cloudflare.Env & CoreEnv
> extends Think<Env> {
  /**
   * A re-attaching parent gives up on a silent awaited child after this. The
   * gate's hour is the only bound wanted: a child quiet for minutes while
   * a tool runs is normal.
   */
  static override options = { agentToolReattachNoProgressTimeoutMs: Infinity };

  /**
   * Whether a turn cut short is continued is the run ledger's to say (a running
   * run's is, and an ended one's is declined in `onChatRecovery`), not the age
   * of its fiber. Think's default errors a running submission whose fiber is
   * older than fifteen minutes, which every turn the runtime cuts at its
   * ceiling is, and then continues the turn without it.
   */
  protected static override submissionRecoveryStaleMs = Infinity;

  override maxSteps = Infinity;
  /**
   * Only the **work** budget is lifted, and the attempt budgets are Think's.
   *
   * Work is flushed stream segments, so a long healthy turn and a runaway loop
   * differ in it only by degree, and a run's turn is as long as its work takes.
   * The attempt budgets measure something this class cannot see from the
   * ledger: `maxAttempts` bounds recovery per incident, and
   * `maxInterruptedAttempts` bounds attempts that died before finishing, which
   * is an isolate condemned on every run rather than a turn making progress.
   */
  override chatRecovery = { maxRecoveryWork: Infinity };
  override contextOverflow = { reactive: true };
  /** A turn's reasoning is not stored — see `./history.ts`. */
  override sendReasoning = SEND_REASONING;

  /** The run ledger. */
  readonly runs = new SessionRuns(
    (strings, ...values) => this.sql(strings, ...values),
    (fn) => this.ctx.storage.transactionSync(fn)
  );

  /** What this session holds of its identity, taken as each run starts. */
  readonly identitySnapshot = new SessionSnapshot(
    (strings, ...values) => this.sql(strings, ...values),
    (fn) => this.ctx.storage.transactionSync(fn)
  );

  abstract override getModel(): ThinkModel;
  /** Compact once the stamped history estimate crosses this. */
  protected abstract readonly compactAfterTokens: number;
  /** The recent tail compaction keeps verbatim. */
  protected abstract readonly keepRecentTokens: number;
  /** Output ceiling per step. Unset, the provider's default applies. */
  protected readonly maxOutputTokens?: number;

  /** This session's plugins. Default: none. */
  getPlugins(): AgentPlugin<Env>[] {
    return [];
  }

  /** The sub-agents this session may dispatch, one tool each. Default: none. */
  getSubAgents(): SubAgentClass[] {
    return [];
  }

  /** Learned from the `jku` each input carries; never configured. */
  readonly #origin = new SelfOrigin();
  /** Each transcript's writes, chained: see {@link ThinkSessionAgent.#note}. */
  readonly #transcribing = new Map<string, Promise<void>>();
  #plugins?: AssembledPlugins<Env>;
  #buffered = "";
  #flushed = false;
  /** Pushes made at once, chained so they land in order. */
  #pushes: Promise<void> = Promise.resolve();

  protected get plugins(): AssembledPlugins<Env> {
    return (this.#plugins ??= assemblePlugins(this.getPlugins(), this.env));
  }

  // --- Think -----------------------------------------------------------------

  override async onStart(): Promise<void> {
    // A wiring fault with a name: every sub-agent note is filed on the task's
    // transcript, so the binding is required, and this is the cheap place to
    // say so. The plugins are checked here for the same reason.
    assertArtifactsBound(this.env);
    this.plugins.check(this.pluginContext(), this.#reservedToolNames());
    await super.onStart();
    // The origin is held in memory, and a detached run's note after an
    // eviction would otherwise carry no link.
    this.#noteOrigin(this.runs.latestMetadata());
    // Every side effect a transition owes is recorded with it, so an object
    // evicted between the two finds the debt here. Queued rather than run:
    // each is retried, and none of them belongs in a start.
    for (const { runId, turn } of this.runs.openTurns()) {
      await this.queue(
        "resumeTurn",
        { runId, turn },
        { id: `turn:${runId}:${turn}`, retry: DELIVERY_RETRY }
      );
    }
    for (const runId of this.runs.ending()) await this.#queueStop(runId);
    // A run left with input and no turn, and one queued behind a run that
    // has since ended: each was owed its next turn when the object was cut.
    for (const runId of this.runs.stalled()) await this.#queueAdvance(runId);
    const queued = this.runs.startQueued();
    if (queued) await this.#queueAdvance(queued);
    if (this.runs.unsent(1).length > 0) await this.#queuePush();
  }

  async #queueAdvance(runId: string): Promise<void> {
    await this.queue(
      "advanceRun",
      { runId },
      { id: `advance:${runId}`, retry: DELIVERY_RETRY }
    );
  }

  /** Take a running run's next turn, if it owes one. Safe to repeat. */
  async advanceRun(payload: { runId: string }): Promise<void> {
    await this.#advance(payload.runId);
  }

  /**
   * **Context overflow and nothing else, and what that means for every other
   * error is terminal.**
   *
   * Think routes a turn's stream error through this hook and reacts to what
   * comes back: `"context_overflow"` runs the compact-and-retry backstop
   * {@link ThinkSessionAgent.contextOverflow} enables, `"transient"` and
   * `"rate_limit"` route the turn into bounded chat recovery with a
   * continuation, and anything else — including the `undefined` this returns
   * for an error the bundled classifier does not match — ends the turn.
   *
   * So a provider that drops a stream mid-answer is **not** continued here. The
   * turn ends, the run ends `unanswered` with it, and what carries the work on
   * is whatever its operations' owner does next, which costs the partial answer
   * the turn had produced.
   *
   * Widening that is the consumer's, and deliberately: the error strings belong
   * to the provider a deployment chose, and a classifier here would be core
   * matching provider text on every tenant's behalf. A subclass that wants a
   * disconnect to continue rather than fail returns `"transient"` for it and
   * delegates the rest:
   *
   * ```ts
   * override classifyChatError(error: unknown) {
   *   return isDisconnect(error) ? "transient" : super.classifyChatError(error);
   * }
   * ```
   *
   * {@link file://../subagent/subagent.ts SubAgent} answers this the same way,
   * for the same reason.
   */
  override classifyChatError(error: unknown) {
    return defaultContextOverflowClassifier(error);
  }

  override configureSession(session: ThinkSession): ThinkSession {
    return session
      .onCompaction(
        compaction(() => this.compactionModel(), this.keepRecentTokens)
      )
      .compactAfter(this.compactAfterTokens);
  }

  /** The model compaction summarizes with. Defaults to the turn's model. */
  protected compactionModel(): LanguageModel {
    return this.resolveModel(this.getModel());
  }

  /** The Definition's soul, as the run's snapshot holds it. Read every turn. */
  override getSystemPrompt(): string {
    return this.identitySnapshot.soul();
  }

  /**
   * The Definition's skills, as the run's snapshot holds them: Think lists
   * the source every turn. A subclass adding a source of its own keeps this
   * one: `[...super.getSkills(), mine]`.
   */
  override getSkills(): SkillSource[] {
    return [this.#definitionSkills()];
  }

  /**
   * The plugins' blocks, the memory the identity's sessions share when it
   * keeps one, and the verified caller. A subclass puts its own blocks first:
   * `[mine, ...super.configureContext()]`.
   */
  override configureContext(): ContextConfig[] {
    return [
      ...this.plugins.context(),
      ...(this.identitySnapshot.memoryOn() ? [this.#memoryBlock()] : []),
      {
        label: "caller",
        description: "the verified agent instance calling you — not the person",
        provider: {
          get: async () => {
            const caller = this.runs.latestMetadata()?.caller;
            return typeof caller === "string" ? caller : null;
          }
        }
      }
    ];
  }

  override getTools(): ToolSet {
    const tools: ToolSet = { ...this.plugins.tools(this.pluginContext()) };
    for (const Cls of this.getSubAgents()) {
      tools[Cls.spec.name] = this.subAgentTool(Cls);
    }
    // Last, so a plugin cannot shadow the tools the lifecycle reads.
    for (const identityTool of identityToolsFor(
      this.identitySnapshot.auth() === "subscription"
    )) {
      tools[identityTool.name] = tool({
        description: identityTool.description,
        inputSchema: identityTool.inputSchema,
        execute: async (input: unknown) =>
          identityTool.run(await this.#identity(), this.name, input)
      });
    }
    tools[ASK_USER_TOOL_NAME] = askUserToolFor(
      async (id) =>
        (await (await this.#identity()).harnessMayAskApproval([id])).length ===
        0,
      async (input, toolCallId) => {
        const runId = this.#requireTurnRunId();
        if (this.runs.ask(runId, toolCallId, input)) await this.#queuePush();
      }
    );
    tools[SEARCH_HISTORY_TOOL_NAME] = searchHistoryTool(async (query, limit) =>
      (await this.session.search(query, { limit })).map((hit) => ({
        role: hit.role,
        content: hit.content,
        ...(hit.createdAt ? { createdAt: hit.createdAt } : {})
      }))
    );
    return tools;
  }

  override getActions(): Record<string, Action> {
    return this.plugins.actions(this.pluginContext());
  }

  /**
   * The names {@link getTools} sets over the plugins', by owner. A plugin
   * offering one would be silently replaced, and two sub-agents sharing one
   * would route to whichever came last, so the start check refuses both.
   */
  #reservedToolNames(): Map<string, string> {
    const owners = new Map<string, string>();
    const claim = (name: string, owner: string) => {
      const other = owners.get(name);
      if (other) {
        throw new PluginSetupError(
          `${other} and ${owner} both offer the tool "${name}"`
        );
      }
      owners.set(name, owner);
    };
    for (const Cls of this.getSubAgents()) {
      claim(Cls.spec.name, `sub-agent ${Cls.name}`);
    }
    claim(ASK_USER_TOOL_NAME, "core");
    claim(SEARCH_HISTORY_TOOL_NAME, "core");
    for (const identityTool of IDENTITY_TOOLS) claim(identityTool.name, "core");
    return owners;
  }

  /**
   * A turn ends at its next step boundary once input waits in the inbox, and
   * the next turn takes it in: the model reads it after the step it just
   * finished, and the session stores it there. It ends too once its run has.
   *
   * A turn of a run that has ended is offered no tools. A subclass that sets
   * `activeTools` keeps that empty list; {@link beforeToolCall} refuses the
   * calls either way.
   */
  override beforeTurn(
    _ctx: TurnContext
  ): TurnConfig | void | Promise<TurnConfig | void> {
    const runId = this.turnRunId();
    const ended = runId !== undefined && !this.runs.isRunning(runId);
    return {
      stopWhen:
        runId === undefined
          ? []
          : [() => !this.runs.isRunning(runId) || this.runs.hasQueued(runId)],
      ...(ended ? { activeTools: [] } : {}),
      ...(this.maxOutputTokens !== undefined
        ? { maxOutputTokens: this.maxOutputTokens }
        : {})
    };
  }

  /**
   * Refuse every tool call once the turn's run has ended. The guard a turn
   * already running when its run ended meets, since `beforeTurn` has passed for
   * it, and the one a subclass's `activeTools` cannot undo.
   */
  override beforeToolCall(
    _ctx: ToolCallContext
  ): ToolCallDecision | void | Promise<ToolCallDecision | void> {
    const runId = this.turnRunId();
    if (runId !== undefined && !this.runs.isRunning(runId)) {
      return { action: "block", reason: RUN_ENDED };
    }
  }

  /**
   * Say what the model wrote before a tool call, the moment the call starts.
   * `onStepEnd` fires after the step's tools finish, which for a tool that
   * takes minutes leaves the caller watching an agent say nothing.
   */
  override async onChunk(ctx: {
    chunk: { type: string; text?: string };
  }): Promise<void> {
    const { chunk } = ctx;
    if (chunk.type === "text-delta") {
      this.#buffered += chunk.text ?? "";
      return;
    }
    if (chunk.type !== "tool-call" || this.#flushed) return;
    this.#flushed = true;
    const text = this.#buffered.trim();
    this.#buffered = "";
    const runId = this.turnRunId();
    if (text && runId) {
      this.runs.text(runId, text);
      await this.#queuePush();
    }
  }

  override onStepEnd(): void {
    this.#buffered = "";
    this.#flushed = false;
  }

  /**
   * An `ask_user` call cut before its result was stored is settled as what it
   * did: {@link ASKED} once its question was recorded, and Think's repair, which
   * reads as a tool that broke, when it never was, so the model asks again.
   *
   * Never as text. Think persists the repair, so the model's history holds what
   * this returns for every question it ever asked, and it asks the way its
   * history shows asking: rewritten as prose, 0 of 17 calls survived in one
   * coordinator's history, and 12 of its next 19 approvals were asked in prose,
   * with no `artifact` and so no link.
   */
  protected override repairInterruptedToolPart(
    part: UIMessage["parts"][number]
  ): UIMessage["parts"][number] {
    const call = part as { type: string; toolCallId?: string };
    if (
      call.type === `tool-${ASK_USER_TOOL_NAME}` &&
      call.toolCallId !== undefined &&
      this.runs.asked(call.toolCallId)
    ) {
      return {
        ...part,
        state: "output-available",
        output: ASKED
      } as UIMessage["parts"][number];
    }
    return super.repairInterruptedToolPart(part);
  }

  /**
   * An interrupted turn is continued while its run is running, and not once it
   * has ended. Nor is a turn that names no run: every message this class
   * submits names one.
   */
  protected override async onChatRecovery(ctx: {
    messages: UIMessage[];
  }): Promise<{ continue: boolean } | void> {
    const runId = latestRunId(ctx.messages);
    if (!runId || !this.runs.isRunning(runId)) return { continue: false };
  }

  /** A session is a facet, and its retention is its own: armed in each. */
  override getScheduledTasksScope(): "all" {
    return "all";
  }

  override getScheduledTasks(): ThinkScheduledTasks {
    return {
      a2aRetention: {
        schedule: "every week on sunday at 01:00 in UTC",
        handler: () => this.#retain()
      }
    };
  }

  async #retain(): Promise<void> {
    const before = Date.now() - TASK_RETENTION_MS;
    this.runs.sweep(before);
    // `deleteSubmissions` caps how many it removes per call.
    while (
      (await this.deleteSubmissions({
        status: ["completed", "aborted", "skipped", "error"],
        completedBefore: new Date(before)
      })) > 0
    );
    await this.clearAgentToolRuns({
      olderThan: before,
      status: ["completed", "error", "aborted", "interrupted"]
    });
  }

  // --- the harness session -----------------------------------------------------

  /**
   * Accept an input. Idempotent on `operationId`: one already accepted is not
   * accepted again, and the turn it is owed is submitted again, which
   * resubmits nothing that already landed.
   */
  async submit(input: HarnessInput, options: SubmitOptions): Promise<Receipt> {
    if (!options.reportTo?.binding || !options.reportTo.name) {
      throw new Error(
        "submit names no reportTo: the object this session's events go to"
      );
    }
    const text = input.parts.map((part) => part.text).join("\n");
    const metadata = input.metadata ?? {};
    this.#noteOrigin(metadata);
    const runId = this.runs.accept({
      operationId: options.operationId,
      text,
      metadata,
      reportTo: options.reportTo
    });
    const landed = runId ?? this.runs.op(options.operationId)?.runId;
    if (landed) await this.#advance(landed);
    return {
      operationId: options.operationId,
      session: this.name,
      accepted: runId !== null
    };
  }

  /**
   * Stop the run holding `operationId`, or the busy one. The run's turn is
   * canceled and its detached runs are stopped, keeping what they did; the
   * transcript and the session stay. An operation not received yet is refused
   * when it lands. Safe to repeat.
   */
  async abort(operationId?: string): Promise<void> {
    if (operationId !== undefined) this.runs.refuse(operationId);
    const runId =
      operationId === undefined
        ? this.runs.busy()?.runId
        : this.runs.op(operationId)?.runId;
    if (!runId) return;
    this.runs.beginEnd(runId, { status: "unanswered", reason: RUN_ABORTED });
    const run = this.runs.run(runId);
    if (run?.state === "ended") {
      await this.#ended();
      return;
    }
    if (run?.state !== "ending") return;
    await this.#cancelTurns(runId);
    await this.#stop(runId);
  }

  /**
   * Record an ask from a tool this session's model does not hold (see
   * {@link file://../contract/harness.ts HarnessSession.ask}); `think`'s own
   * `ask_user` records its asks inside the turn.
   */
  async ask(askId: string, ask: HarnessAsk): Promise<AskReceipt> {
    const run = this.runs.busy();
    if (run?.state !== "running") {
      return { asked: false, reason: "no run is in progress to ask from" };
    }
    if (!this.runs.asked(askId) && this.runs.ask(run.runId, askId, ask)) {
      await this.#queuePush();
    }
    return { asked: true };
  }

  async events(query: {
    after: number;
    limit?: number;
  }): Promise<HarnessEvent[]> {
    return this.runs.events(
      query.after,
      Math.min(query.limit ?? EVENT_PAGE, EVENT_PAGE)
    );
  }

  /** Compact the history now, between runs. */
  async compact(): Promise<{ compacted: boolean; reason?: string }> {
    if (this.runs.busy()) {
      return { compacted: false, reason: "a run is in progress" };
    }
    const result = await this.session.compact();
    return result
      ? { compacted: true }
      : { compacted: false, reason: "there was nothing to compact" };
  }

  // --- runs and turns ----------------------------------------------------------

  /**
   * Move a run on: start its next turn when it takes one, or submit its open
   * turn again, which a submission already there makes a no-op.
   */
  async #advance(runId: string): Promise<void> {
    const run = this.runs.run(runId);
    if (run?.state !== "running") return;
    if (run.turnOpen) {
      await this.resumeTurn({ runId, turn: run.turns });
      return;
    }
    const taken = this.runs.takeTurn(runId);
    if (!taken) return;
    await this.#queuePush();
    await this.#submitTurn(runId, taken.turn);
  }

  /** Submit an open turn again; one that already ended is settled now. */
  async resumeTurn(payload: { runId: string; turn: number }): Promise<void> {
    const run = this.runs.run(payload.runId);
    if (!run?.turnOpen || run.turns !== payload.turn) return;
    const submission = await this.#submitTurn(payload.runId, payload.turn);
    if (submission && !submission.accepted) {
      await this.#settleTurn(payload.runId, payload.turn, submission);
    }
  }

  /**
   * A turn's input, one message per operation in arrival order, each its own
   * id. Under a fixed key, so a turn submitted again is the same submission.
   */
  async #submitTurn(
    runId: string,
    turn: number
  ): Promise<{ accepted: boolean; status: string; error?: string } | null> {
    const ops = this.runs.turnOps(runId, turn);
    if (ops.length === 0) return null;
    await this.#prepareRun(runId);
    const result = await this.runTurn({
      mode: "submit",
      input: ops.map((op) =>
        userMessage(op.operationId, op.text, {
          ...op.metadata,
          runId,
          turn
        })
      ),
      idempotencyKey: `turn:${runId}:${turn}`,
      metadata: { runId, turn }
    });
    return result;
  }

  /**
   * The submission ledger's view of a turn, turned into the run's. Keyed on
   * `metadata.runId`; a submission without one is not a run's turn.
   */
  protected override async onSubmissionStatus(
    submission: ThinkSubmissionInspection
  ): Promise<void> {
    const runId = submission.metadata?.runId;
    const turn = submission.metadata?.turn;
    if (typeof runId !== "string" || typeof turn !== "number") return;
    if (submission.status === "running") {
      if (!this.runs.isRunning(runId)) {
        await this.cancelSubmission(submission.submissionId, RUN_ENDED);
      }
      return;
    }
    await this.#settleTurn(runId, turn, submission);
  }

  async #settleTurn(
    runId: string,
    turn: number,
    submission: { status: string; error?: string }
  ): Promise<void> {
    switch (submission.status) {
      case "completed":
        await this.#turnCompleted(runId, turn);
        return;
      case "error":
      case "skipped":
        await this.#failRun(runId, submission.error ?? "the turn failed");
        return;
      case "aborted":
        // The abort that ended the run canceled it, and wrote nothing else.
        // One that did not is a turn lost: the run fails with it.
        if (this.runs.isRunning(runId)) {
          await this.#failRun(
            runId,
            submission.error ?? "the turn was aborted"
          );
        }
        return;
      default:
    }
  }

  /**
   * What a completed turn means for its run, in this order: input waits, so the
   * next turn takes it; a detached run is open, so its result will; or the run
   * is idle and ends on what this turn said. A turn that is not the last says
   * its closing words now.
   */
  async #turnCompleted(runId: string, turn: number): Promise<void> {
    // The async read: the `messages` getter is empty on a cold object, and a
    // turn recovered after an eviction is exactly when this runs on one.
    const { reply } = readTurn(await this.getMessages(), runId, turn);
    const next = this.runs.endTurn(runId, turn, reply);
    if (next === null) return;
    if (next !== "done" && reply) this.runs.text(runId, reply);
    await this.#queuePush();
    if (next === "next") await this.#advance(runId);
    if (next === "done") await this.#ended();
  }

  /** A turn that errored ends its run `unanswered`, once its work has stopped. */
  async #failRun(runId: string, error: string): Promise<void> {
    if (!this.runs.beginEnd(runId, { status: "unanswered", reason: error })) {
      return;
    }
    await this.#stop(runId);
  }

  /** What follows a run's end: its events go out, and a queued run starts. */
  async #ended(): Promise<void> {
    await this.#queuePush();
    const next = this.runs.startQueued();
    if (next) await this.#advance(next);
  }

  /** Cancel the run's submissions, and its request in flight. */
  async #cancelTurns(runId: string): Promise<void> {
    const live = await this.listSubmissions({ status: ["pending", "running"] });
    let running = false;
    for (const submission of live) {
      if (submission.metadata?.runId !== runId) continue;
      running ||= submission.status === "running";
      await this.cancelSubmission(submission.submissionId, RUN_ENDED).catch(
        (err: unknown) =>
          console.warn("[session] submission not canceled", {
            runId,
            err: String(err)
          })
      );
    }
    // `cancelSubmission` misses a recovered continuation, which runs under a
    // new request id. Runs are one at a time, so what runs is this run's.
    if (running || this.turnRunId() === runId) this.abortAllRequests();
  }

  /**
   * Stop an ending run's work, keeping what it did, and end it once that held:
   * the end is what its operations' owner reads as the work having stopped.
   * One that failed is retried from the queue.
   */
  async #stop(runId: string): Promise<void> {
    if (!(await this.#tryStop(runId))) {
      await this.#queueStop(runId);
      return;
    }
    if (this.runs.finishEnd(runId)) await this.#ended();
  }

  async #queueStop(runId: string): Promise<void> {
    await this.queue(
      "finishStop",
      { runId },
      { id: `stop:${runId}`, retry: DELIVERY_RETRY }
    );
  }

  /** A stop of a run's work that failed, tried again. Throws, so it retries. */
  async finishStop(payload: { runId: string }): Promise<void> {
    if (this.runs.run(payload.runId)?.state !== "ending") return;
    if (!(await this.#tryStop(payload.runId))) {
      throw new Error(`the work of run ${payload.runId} is not stopped yet`);
    }
    if (this.runs.finishEnd(payload.runId)) await this.#ended();
  }

  async #tryStop(runId: string): Promise<boolean> {
    let stopped = true;
    for (const work of this.runs.openWorkRows(runId)) {
      try {
        await this.cancelAgentTool(work.workId, RUN_ENDED);
        this.runs.closeWork(work.workId);
      } catch (err) {
        stopped = false;
        console.warn("[session] work not stopped", {
          runId,
          workId: work.workId,
          err: String(err)
        });
      }
    }
    return stopped;
  }

  // --- events ------------------------------------------------------------------

  /**
   * Push now, with the queued push as the retry. A queued job waits behind
   * the turn on the same job loop, and a turn's words and questions are for
   * the person while it runs. Keyed by this session: a facet's jobs are rows
   * of its root's table, where one id is one row whoever queued it.
   */
  async #queuePush(): Promise<void> {
    await this.queue(
      "pushHarnessEvents",
      {},
      { id: `harness-events:${this.name}`, retry: DELIVERY_RETRY }
    );
    this.#pushes = this.#pushes
      .then(() => this.pushHarnessEvents())
      .catch((err: unknown) =>
        console.warn("[session] events not pushed, left to the queue", {
          err: String(err)
        })
      );
  }

  /**
   * Push every unsent event, oldest first, each to its run's `reportTo`.
   * Throws, so the queue retries; the receiver drops a number it has seen and
   * pulls one it has not.
   */
  async pushHarnessEvents(): Promise<void> {
    for (;;) {
      const owed = this.runs.unsent(EVENT_PAGE);
      if (owed.length === 0) return;
      const to = owed[0].reportTo;
      const batch = owed.filter(
        (o) => o.reportTo.binding === to.binding && o.reportTo.name === to.name
      );
      const sink = await this.#sink(to);
      await sink.harnessEvents(
        this.name,
        batch.map((o) => o.event)
      );
      this.runs.markSent(batch.map((o) => o.event.seq));
    }
  }

  async #sink(address: HarnessAddress): Promise<HarnessEventSink> {
    const ns = (this.env as Record<string, unknown>)[address.binding];
    if (!ns) throw new Error(`no binding ${address.binding}`);
    return (await getAgentByName(
      ns as DurableObjectNamespace<Agent>,
      address.name
    )) as unknown as HarnessEventSink;
  }

  // --- delegation --------------------------------------------------------------

  /**
   * The tool the model calls a sub-agent by.
   *
   * Awaited unless the spec says `detached`, and an awaited run must finish
   * inside the turn. A detached run returns at once; its result arrives
   * through {@link onSubAgentFinish} as the run's next input.
   */
  protected subAgentTool(Cls: SubAgentClass): Tool {
    const spec = Cls.spec as SubAgentSpec<unknown, Env>;
    if (!spec) {
      throw new Error(
        `sub-agent ${Cls.name} has no static \`spec\` — set one on the class`
      );
    }
    const description = spec.detached
      ? `${spec.description}\n\nThis runs in the background: the call only starts it, and its result arrives as a later message. Say what you started, and stop.`
      : spec.description;
    return tool({
      description,
      inputSchema: spec.inputSchema,
      execute: async (input: unknown, { toolCallId, abortSignal }) => {
        const runId = this.#requireTurnRunId();
        const taskId = this.requireTurnTaskId();
        const workId = `${spec.detached ? "detached" : "agent-tool"}:${toolCallId}`;
        const runtime = await spec.prepare?.({
          input,
          taskId,
          runId: workId,
          parent: this.pluginContext()
        });
        // A stop landing while `prepare` ran found no work to stop. Checked
        // and recorded with no await between, so none lands in the gap.
        if (!this.runs.isRunning(runId)) {
          await this.#release(spec, {
            runId: workId,
            taskId,
            runtime,
            result: { status: "aborted", error: RUN_ENDED }
          });
          return failure("aborted", RUN_ENDED);
        }
        this.runs.addWork({
          workId,
          runId,
          taskId,
          kind: spec.detached ? "detached" : "awaited",
          name: Cls.name,
          ...(runtime ? { runtime } : {})
        });
        // A run carrying on another's work files on its transcript, which
        // ended with that run: open it again so its page streams this one.
        const transcript = this.#transcriptOf(workId);
        if (transcript !== workId) await reopenTranscript(this.env, transcript);
        const envelope: SubAgentEnvelope = {
          input,
          taskId,
          callerKey: this.callerKey(),
          ...(runtime ? { runtime } : {})
        };

        if (spec.detached) {
          const dispatch = await this.runAgentTool(Cls, {
            input: envelope,
            runId: workId,
            parentToolCallId: toolCallId,
            detached: { onFinish: "onSubAgentFinish" }
          });
          if (dispatch.status !== "running") {
            // A synchronous rejection wires no `onFinish`: nothing would ever
            // close this row, and the run would stay open for ever.
            const error = dispatch.error ?? "the background run did not start";
            await this.#settleRefused(spec, workId, taskId, runtime, error);
            return failure("error", error);
          }
          // One landing during the dispatch found the run not yet registered,
          // and `cancelAgentTool` ignores a run it does not know.
          if (!this.runs.isRunning(runId)) await this.cancelAgentTool(workId);
          return { started: workId };
        }

        const result = await this.runAgentTool(Cls, {
          input: envelope,
          runId: workId,
          parentToolCallId: toolCallId,
          signal: abortSignal
        });
        if (result.status === "error") {
          await this.#settleRefused(
            spec,
            workId,
            taskId,
            runtime,
            result.error ?? "the run failed"
          );
        }
        if (result.status === "completed") return result.summary ?? "";
        if (result.status === "interrupted") {
          return failure(
            "interrupted",
            result.error ??
              "the run was interrupted before it finished; it can be retried",
            true
          );
        }
        return failure(
          result.status,
          result.error ??
            (result.status === "aborted"
              ? "the run was cancelled"
              : "the run failed")
        );
      }
    });
  }

  /**
   * Every sub-agent run's terminal, awaited and detached alike: replay its
   * notes, close an awaited run's work, and once — see {@link #endRun} — end its
   * transcript and run the spec's `settle`.
   */
  override async onAgentToolFinish(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): Promise<void> {
    // A soft give-up: the child is still working and will finish again.
    if (result.status === "interrupted" && result.childStillRunning) return;
    const work = this.runs.work(run.runId);
    if (!work) return;
    await this.#replayNotes(run);
    if (work.kind === "awaited") this.runs.closeWork(run.runId);
    if (!this.runs.claimSettle(run.runId)) return;
    await this.#endRun(
      this.#subAgent(work.name)?.spec as SubAgentSpec<unknown, Env> | undefined,
      {
        runId: run.runId,
        taskId: work.taskId,
        runtime: work.runtime,
        result
      }
    );
  }

  /**
   * A run refused before it started — over `maxConcurrentAgentTools`, say —
   * gets no `onAgentToolFinish`, so its work is closed and what `prepare`
   * acquired is settled here. Claimed, so a run that did start and failed is
   * settled once, whichever side gets there first.
   */
  async #settleRefused(
    spec: SubAgentSpec<unknown, Env>,
    workId: string,
    taskId: string,
    runtime: Record<string, unknown> | undefined,
    error: string
  ): Promise<void> {
    this.runs.closeWork(workId);
    if (!this.runs.claimSettle(workId)) return;
    await this.#endRun(spec, {
      runId: workId,
      taskId,
      runtime,
      result: { status: "error", error }
    });
  }

  /**
   * What the run that won `claimSettle` owes, whichever way it ended: its
   * transcript ended — a refused run's too, since its dispatch may already
   * have reopened a page it carries on — then the spec's `settle`.
   */
  async #endRun(
    spec: SubAgentSpec<unknown, Env> | undefined,
    context: Omit<SubAgentSettleContext<Env>, "parent">
  ): Promise<void> {
    await settleTranscript(
      this.env,
      this.#transcriptOf(context.runId),
      context.result.status
    );
    await this.#release(spec, context);
  }

  /** A spec's `settle`, best-effort: a release that fails is logged. */
  async #release(
    spec: SubAgentSpec<unknown, Env> | undefined,
    context: Omit<SubAgentSettleContext<Env>, "parent">
  ): Promise<void> {
    try {
      await spec?.settle?.({ ...context, parent: this.pluginContext() });
    } catch (err) {
      console.warn("[session] sub-agent settle failed", {
        runId: context.runId,
        err: String(err)
      });
    }
  }

  /**
   * The `onFinish` of every detached run: its result becomes the run's next
   * input. Delivery is at-least-once, and the work row is what makes it land
   * once.
   */
  async onSubAgentFinish(
    run: AgentToolRunInfo,
    result: AgentToolLifecycleResult
  ): Promise<void> {
    if (result.status === "interrupted" && result.childStillRunning) return;
    const work = this.runs.work(run.runId);
    if (!work) return;
    const landed = this.runs.landResult(run.runId, {
      id: `finish:${run.runId}`,
      text: this.formatDetachedCompletion(run, result)
    });
    if (landed) await this.#advance(work.runId);
  }

  // --- the transcript ----------------------------------------------------------

  /**
   * A child's live note. Best-effort and not replayed after an eviction, which
   * is why the finish hook replays the persisted copy.
   */
  override async onProgress(
    run: AgentToolRunInfo,
    progress: AgentToolProgressSnapshot
  ): Promise<void> {
    if (progress.milestone !== NOTE_MILESTONE) return;
    const note = readNote(progress.data);
    if (note) await this.#note(run.runId, sourceOf(run), note);
  }

  /**
   * The finish hook's replay, inline so the notes land before the run can
   * end. The transcript relies on it as the retry of a live note, so one that
   * fails is not dropped: it goes to the queue, which retries it.
   */
  async #replayNotes(run: AgentToolRunInfo): Promise<void> {
    const job: NotesJob = { runId: run.runId, source: sourceOf(run) };
    try {
      await this.replayNotes(job);
    } catch (err) {
      console.warn("[session] notes not replayed; retrying from the queue", {
        runId: run.runId,
        err: String(err)
      });
      await this.queue("replayNotes", job, {
        id: `notes:${run.runId}`,
        retry: DELIVERY_RETRY
      });
    }
  }

  /**
   * Every note a run's child persisted, filed again. Safe to repeat: the
   * transcript dedupes on the note's key. Throws, so the queue retries.
   */
  async replayNotes(job: NotesJob): Promise<void> {
    const work = this.runs.work(job.runId);
    const Cls = work && this.#subAgent(work.name);
    if (!work || !Cls) return;
    const child = await this.dynamicAgents.get(Cls, job.runId);
    const inspection = (await child.inspectAgentToolRun(job.runId)) as {
      milestones?: AgentToolMilestone[];
    } | null;
    for (const milestone of inspection?.milestones ?? []) {
      if (milestone.name !== NOTE_MILESTONE) continue;
      const note = readNote(milestone.data);
      if (note) await this.#note(job.runId, job.source, note);
    }
  }

  /**
   * A sub-agent run's notes go on its transcript, and their lines to the
   * session's run as `text` — one at a time per transcript, in the order they
   * arrived.
   *
   * The SDK calls `onProgress` without awaiting the call before it, so a child
   * that files two notes back to back — its narration and its first tool call
   * — has them interleave at every await here. Both then read the link as
   * unannounced and the thread gets it twice, and a tool's result can land on
   * the transcript before its call. The chain is in memory because that is
   * where the interleaving is: an object that loses it loses the calls with
   * it, and the finish replay files whatever they had not.
   *
   * A line counts as posted once its event is written: the event is pushed
   * until it lands, and what its receiver does with it is the receiver's.
   */
  async #note(
    workId: string,
    source: NoteSource,
    note: NoteData
  ): Promise<void> {
    const work = this.runs.work(workId);
    if (!work) return;
    const transcript = this.#transcriptOf(workId);
    const write = (
      this.#transcribing.get(transcript) ?? Promise.resolve()
    ).then(() =>
      transcribeNote(
        this.env,
        {
          transcript,
          origin: this.#origin.peek(),
          owner: this.callerKey(),
          source,
          text: note.text,
          key: note.key,
          ...(note.detail ? { detail: note.detail } : {}),
          ...(note.at !== undefined ? { at: note.at } : {})
        },
        async (line) => {
          this.runs.text(work.runId, line, note.key);
          await this.#queuePush();
          return true;
        }
      )
    );
    // The next note waits for this one, not on its outcome: a failure is this
    // note's, and is thrown to whoever filed it.
    const settled = write.then(
      () => {},
      () => {}
    );
    this.#transcribing.set(transcript, settled);
    try {
      await write;
    } finally {
      if (this.#transcribing.get(transcript) === settled)
        this.#transcribing.delete(transcript);
    }
  }

  /**
   * The transcript a run's notes go on: its own, unless its spec says it
   * carries on another run's — see `transcriptKey` on `SubAgentSpec`.
   */
  #transcriptOf(workId: string): string {
    const work = this.runs.work(workId);
    if (!work) return workId;
    const spec = this.#subAgent(work.name)?.spec as
      SubAgentSpec<unknown, Env> | undefined;
    return (
      spec?.transcriptKey?.({
        runId: workId,
        taskId: work.taskId,
        runtime: work.runtime
      }) ?? workId
    );
  }

  // --- what the identity shares ----------------------------------------------------

  /** The preparation in flight, which every turn of its run awaits. */
  #preparing: { runId: string; done: Promise<void> } | undefined;

  /**
   * Read the identity for the run `runId` starts and connect its MCP servers,
   * once: a later turn of the same run, and one submitted again, use what this
   * one prepared, and one arriving while it runs awaits it rather than reading
   * a second snapshot or starting before the servers are connected. A throw
   * leaves the turn open, and the retry that submits it again prepares then.
   */
  async #prepareRun(runId: string): Promise<void> {
    if (this.identitySnapshot.preparedFor(runId)) return;
    if (this.#preparing?.runId !== runId) {
      const done = this.#takeSnapshot(runId).finally(() => {
        if (this.#preparing?.done === done) this.#preparing = undefined;
      });
      this.#preparing = { runId, done };
    }
    return this.#preparing.done;
  }

  async #takeSnapshot(runId: string): Promise<void> {
    const run = this.runs.run(runId);
    if (!run) return;
    const snapshot = await (
      await this.#identityAt(run.reportTo)
    ).harnessSnapshot(this.identitySnapshot.version());
    this.identitySnapshot.take(runId, run.reportTo, snapshot);
    await this.#connectMcp(this.identitySnapshot.mcpServers());
    const has = this.context.getBlock(MEMORY_BLOCK) !== null;
    if ((snapshot.memory !== null) !== has) {
      if (has) this.context.removeBlock(MEMORY_BLOCK);
      else await this.context.addBlock(this.#memoryBlock());
      await this.context.refreshSystemPrompt();
    }
    this.identitySnapshot.markPrepared(runId);
  }

  /**
   * Connect the Definition's MCP servers and drop the ones it no longer
   * names, touching only servers this class connected: a subclass's own
   * stay. A server that does not connect is left for the next run to try
   * again, and never fails this one: one needing OAuth cannot finish from a
   * facet, which has no request to call back to, so it is dropped too.
   *
   * A server that does not come off stays held, so the next run removes it
   * again, and nothing of its name is connected until it has: the
   * replacement would take the same id.
   */
  async #connectMcp(servers: McpServerEntry[]): Promise<void> {
    const kept: ConnectedServer[] = [];
    for (const held of this.identitySnapshot.connected()) {
      const wanted = servers.find((s) => s.name === held.name);
      if (
        !held.failed &&
        wanted?.url === held.url &&
        wanted.transport === held.transport
      ) {
        kept.push(held);
        continue;
      }
      try {
        await this.removeMcpServer(held.id);
      } catch (err) {
        kept.push(held);
        console.warn("[session] an MCP server not removed", {
          name: held.name,
          err: redacted(err, held.url)
        });
      }
    }
    for (const server of servers) {
      if (kept.some((k) => k.name === server.name)) continue;
      const id = `definition-${server.name}`;
      let problem: string;
      try {
        const added = await this.addMcpServer(server.name, server.url, {
          id,
          transport: { type: server.transport }
        });
        if (added.state === "ready") {
          kept.push({ ...server, id: added.id });
          continue;
        }
        problem = "it asks for authorization, which a facet cannot finish";
      } catch (err) {
        problem = redacted(err, server.url);
      }
      console.warn("[session] an MCP server of the Definition not connected", {
        name: server.name,
        err: problem
      });
      // The SDK registers a server before it connects it, so one that failed
      // is still registered, under the id the next run's add would take, and
      // would be restored at the next start. Removed now, or held as failed
      // for the next run to remove before it tries again.
      try {
        await this.removeMcpServer(id);
      } catch {
        kept.push({ ...server, id, failed: true });
      }
    }
    this.identitySnapshot.setConnected(kept);
  }

  /**
   * The identity's memory, as Think's writable block: read from the run's
   * snapshot, and written through to the identity over the version that
   * snapshot holds, so a copy another conversation has since changed is
   * refused rather than written over it. `remind`, so a change one
   * conversation makes reaches another from that one's next run, rather than
   * waiting for its next compaction.
   */
  #memoryBlock(): ContextConfig {
    return {
      label: MEMORY_BLOCK,
      description:
        "what you keep across every conversation you have: facts, preferences and decisions worth knowing next time. Every conversation shares it, and another may change it.",
      whenChanged: "remind",
      provider: {
        get: async () => this.identitySnapshot.memory(),
        // A refused write fails `set_context`, which tells the model why.
        set: async (content: string) => {
          const identity = await this.#identity();
          const [result] = await identity.memoryCommit(this.name, [
            {
              path: MEMORY_FILE,
              content,
              writtenAt: Date.now(),
              basedOn: this.identitySnapshot.memoryWrittenAt()
            }
          ]);
          if (result?.applied) {
            // Unstamped, the next write is refused and shown what is held.
            this.identitySnapshot.setMemory(content, result.writtenAt ?? 0);
            return;
          }
          if (result?.current !== undefined) {
            const current = result.current;
            this.identitySnapshot.setMemory(
              current?.content ?? null,
              current?.writtenAt ?? 0
            );
          }
          // The SDK holds the refused text as the block's content before it
          // calls this, and an append builds on what it holds: read the
          // blocks back from what is stored.
          await this.context.load();
          throw new Error(memoryRefusal(result));
        }
      }
    };
  }

  /** The Definition's skills, read from the snapshot on each listing. */
  #definitionSkills(): SkillSource {
    const listed = (): Map<
      string,
      ListedSkill & { files: Map<string, string> }
    > => {
      const out = new Map<
        string,
        ListedSkill & { files: Map<string, string> }
      >();
      for (const skill of this.identitySnapshot.skills()) {
        const markdown = skill.files.find((f) => f.path === "SKILL.md");
        if (!markdown) continue;
        const parsed = parseSkill(markdown.content, { directory: skill.name });
        if (!parsed.ok) continue;
        const resources: SkillResourceInfo[] = [];
        const files = new Map<string, string>();
        for (const file of skill.files) {
          if (file.path === "SKILL.md") continue;
          const path = parseSkillResourcePath(file.path);
          if (!path.ok) continue;
          resources.push({
            path: path.value,
            kind: resourceKind(file.path),
            encoding: file.encoding ?? "text"
          });
          files.set(path.value, file.content);
        }
        out.set(parsed.value.name, { skill: parsed.value, resources, files });
      }
      return out;
    };
    return {
      id: DEFINITION_SKILLS,
      list: async () => ({
        ok: true,
        value: {
          skills: [...listed().values()].map(({ skill, resources }) => ({
            skill,
            resources
          })),
          invalid: []
        }
      }),
      readResource: async (name, path) => {
        const skill = listed().get(name);
        const info = skill?.resources.find((r) => r.path === path);
        const content = skill?.files.get(path);
        if (!info || content === undefined) {
          return {
            ok: false,
            error: new SkillResourceNotFoundError(name, path)
          };
        }
        return { ok: true, value: { ...info, content } };
      }
    };
  }

  /** The identity this session reports to, as its latest run named it. */
  async #identity(): Promise<IdentityStub> {
    const address =
      this.identitySnapshot.identity() ?? this.runs.busy()?.reportTo;
    if (!address) {
      throw new Error(
        "this session has not started a run, so it has no identity yet"
      );
    }
    return this.#identityAt(address);
  }

  async #identityAt(address: HarnessAddress): Promise<IdentityStub> {
    return (await this.#sink(address)) as unknown as IdentityStub;
  }

  // --- identity and helpers ------------------------------------------------------

  /**
   * The verified caller this session's work is for: its parent's name, which
   * is the caller's key. Correct by construction, as only the parent reaches a
   * facet.
   */
  callerKey(): string {
    const parent = this.parentPath.at(-1);
    if (!parent) {
      throw new Error(
        `${this.constructor.name} runs as a facet of a step agent, and this one has no parent`
      );
    }
    return parent.name;
  }

  /** This deployment's own origin, once an input has carried it here. */
  protected selfOrigin(): string | undefined {
    return this.#origin.peek();
  }

  /** The same, for a caller that cannot go on without it. */
  protected requireSelfOrigin(): string {
    return this.#origin.require();
  }

  #noteOrigin(metadata: Record<string, unknown> | undefined): void {
    if (typeof metadata?.jku === "string") this.#origin.note(metadata.jku);
  }

  /**
   * What a plugin is told. `agentName` is the caller's key and this session's
   * own name, so a plugin keying by it keys by the context.
   */
  protected pluginContext(): PluginContext<Env> {
    return {
      env: this.env,
      storage: this.ctx.storage,
      agentName: `${this.callerKey()}:${this.name}`,
      callerKey: () => this.callerKey(),
      workspace: () => this.workspace,
      runtime: () => undefined
    };
  }

  /**
   * The running turn's metadata: its latest input's, which is the run's
   * current task, with the run and the turn.
   */
  protected turnMetadata(): TurnStamp | undefined {
    const metadata = this.activeTurnMetadata as Partial<TurnStamp> | undefined;
    return typeof metadata?.runId === "string" &&
      typeof metadata.turn === "number"
      ? (metadata as TurnStamp)
      : undefined;
  }

  /** The run the running turn belongs to. */
  protected turnRunId(): string | undefined {
    return this.turnMetadata()?.runId;
  }

  /**
   * The A2A task the running turn's latest input is for: what gateway
   * attribution, the transcript and a sub-agent's `prepare` and `settle` name.
   */
  protected turnTaskId(): string | undefined {
    const taskId = this.turnMetadata()?.taskId;
    return typeof taskId === "string" ? taskId : undefined;
  }

  protected requireTurnTaskId(): string {
    const taskId = this.turnTaskId();
    if (!taskId) {
      throw new Error(
        "this turn carries no task id: a tool that records work runs inside a " +
          "turn whose input names one"
      );
    }
    return taskId;
  }

  #requireTurnRunId(): string {
    const runId = this.turnRunId();
    if (!runId) {
      throw new Error(
        "this turn carries no run: a tool that records work runs inside a " +
          "turn this session submitted"
      );
    }
    return runId;
  }

  #subAgent(name: string): SubAgentClass | undefined {
    return this.getSubAgents().find((Cls) => Cls.name === name);
  }
}

/**
 * One input as a user message, its stamp riding in `turnMetadata`: only the
 * message's copy is visible during the turn (`activeTurnMetadata`) and
 * survives into a recovered one.
 */
function userMessage(id: string, text: string, stamp: TurnStamp): UIMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }],
    metadata: { turnMetadata: stamp }
  };
}

/**
 * What a turn of a run that has ended is told: a sub-agent's refusal, a tool
 * call refused, a canceled submission's reason.
 */
const RUN_ENDED = "the run has ended";

function failure(
  status: "error" | "aborted" | "interrupted",
  error: string,
  retryable = false
) {
  return { ok: false as const, status, error, retryable };
}

function sourceOf(run: AgentToolRunInfo): NoteSource {
  return { type: run.agentType, ordinal: run.displayOrder };
}

/** A milestone's note, or `null`. A malformed card is dropped, not the note. */
function readNote(data: unknown): NoteData | null {
  const note = data as Partial<NoteData> | undefined;
  if (
    typeof note?.key !== "string" ||
    typeof note.text !== "string" ||
    !note.text
  )
    return null;
  const detail = readEntryDetail(note.detail);
  return {
    key: note.key,
    text: note.text,
    ...(detail ? { detail } : {}),
    ...(typeof note.at === "number" && Number.isFinite(note.at)
      ? { at: note.at }
      : {})
  };
}

/** A skill file's role, from its top-level folder, as Agent Skills names them. */
function resourceKind(path: string): SkillResourceKind {
  switch (path.split("/")[0]) {
    case "scripts":
      return "script";
    case "references":
      return "reference";
    case "assets":
      return "asset";
    default:
      return "file";
  }
}
