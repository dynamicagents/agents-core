import { prettifyError } from "zod";
import { Agent, getAgentByName } from "agents";
import type { TaskState } from "@a2a-js/sdk";
import {
  HITL_APPROVE_OPTION_ID,
  HITL_REQUEST_TYPE,
  type HitlAnswer,
  type HitlQuestion,
  type HitlRequestData
} from "@dynamicagents/g2a-protocol";
import { SelfOrigin } from "../a2a/self-origin.js";
import { assertArtifactsBound } from "../artifacts/binding.js";
import { signLink } from "../artifacts/link.js";
import { artifactViewerUrl } from "../artifacts/path.js";
import {
  TRANSCRIPT_PAGE,
  transcriptLinkKey,
  type TranscriptNote,
  type TranscriptPage
} from "../artifacts/transcript.js";
import {
  RUN_ABORTED,
  type AskReceipt,
  type Harness,
  type HarnessAsk,
  type HarnessEvent,
  type HarnessSession,
  type OperationResult
} from "../contract/harness.js";
import type {
  AuthKind,
  CredentialEntry,
  CredentialLead,
  Definition,
  DefinitionDefaults,
  DefinitionSkill,
  HarnessIdentity,
  HarnessSnapshot,
  McpServerEntry,
  MemoryWrite,
  MemoryWriteResult,
  Outcome
} from "../contract/identity.js";
import { sha256Hex } from "../digest.js";
import type { CoreEnv } from "../env.js";
import { isTerminalState, TASK_RETENTION_MS } from "../ledger.js";
import { jobEventType } from "../workflow/keys.js";
import type { CompleteOutcome, JobEvent, StepJob } from "../workflow/types.js";
import type { ThinkSessionAgent } from "./session.js";
import {
  approvalId,
  askedVersion,
  IdentityArtifacts,
  type ArtifactCreated,
  type ArtifactEditInput,
  type ArtifactRead,
  type Refusal
} from "./artifacts.js";
import { CredentialPool } from "./credentials.js";
import { HarnessPin, harnessChanged } from "./harness-pin.js";
import {
  DefinitionStore,
  SNAPSHOT_LIMIT_BYTES,
  defaultsProblem,
  jsonBytes
} from "./definition.js";
import { MemoryStore } from "./memory.js";
import { StepJobs, type OpKind } from "./step-jobs.js";
import {
  answeredRequestNote,
  answerTurnText,
  approvalNote,
  askUserInputSchema,
  expiredRequestText,
  UNAPPROVABLE_ARTIFACT
} from "./tools.js";

/** How a queued job that must land is retried. */
const DELIVERY_RETRY = {
  maxAttempts: 8,
  baseDelayMs: 2_000,
  maxDelayMs: 300_000
};

/** A joined message's operation is `join:<stepJobId>:<messageId>`. */
const JOIN_KEY = "join:";

/**
 * A `think` session class: exported from the Worker under its own name, and
 * bound to no namespace (see {@link ThinkSessionAgent}).
 */
export type SessionClass = new (
  ctx: DurableObjectState,
  env: never
) => ThinkSessionAgent;

/** What the identity reaches of its task host. */
interface HostStub {
  progress(taskId: string, text: string, key: string): Promise<void>;
  cancelTask(taskId: string, options: { tell: boolean }): Promise<unknown>;
}

/**
 * The per-caller step agent: the jobs a task workflow starts, one Durable
 * Object per verified caller ({@link file://../a2a/caller-scope.ts
 * VerifiedCaller}). It speaks no A2A: the task is its host's (`/task`), and a
 * job reports to the workflow that started it (`/workflow`).
 *
 * It runs no model. Each job's inputs are operations handed to the harness
 * session of the job's A2A context ({@link file://../contract/harness.ts
 * Harness}), and the session's events become the job's reports. These rules
 * hold it, beside the ledger's own (`./step-jobs.ts`):
 *
 *  - **A context is one session, and a busy session is steered.** A job whose
 *    context is already running joins that run, and every job in a run gets
 *    its outcome, the same reply included.
 *  - **Events are read in order, once.** Each context keeps the number of the
 *    last event read, advanced in the same write as what the event changed, so
 *    a push heard twice changes nothing and a gap is pulled.
 *  - **A run's questions and words are its current task's,** the job whose
 *    operation it took in last.
 *  - **A run stopped is every task in it stopped.** The task 🛑 was pressed on
 *    canceled the run, and the host is asked to cancel the rest.
 *  - **Cancellation is decided by the guarded write, never by a probe.**
 *
 * It also holds what every session of the identity shares, which each reads
 * before a run ({@link file://../contract/identity.ts HarnessIdentity}): the
 * Definition, stored as edits over {@link StepAgent.definitionDefaults}; the
 * memory; and the credential pool.
 *
 * A subclass names its harness ({@link StepAgent.harness}), its Config
 * ({@link StepAgent.memory}, {@link StepAgent.auth}) and its Definition's
 * defaults; the model and its numbers are the session's.
 *
 * Every method a caller reaches over RPC is a native `async` method, and an
 * override keeps it one.
 */
export abstract class StepAgent<
  Env extends Cloudflare.Env & CoreEnv = Cloudflare.Env & CoreEnv
>
  extends Agent<Env>
  implements HarnessIdentity
{
  /**
   * The job ledger. Not `tasks`: every `Agent` already has `this.tasks`, the
   * agents SDK's durable task capability.
   */
  readonly ledger = new StepJobs(
    (strings, ...values) => this.sql(strings, ...values),
    (fn) => this.ctx.storage.transactionSync(fn)
  );

  /** Learned from the `jku` each job carries; never configured. */
  readonly #origin = new SelfOrigin();

  /** The Definition's edits, stored over {@link definitionDefaults}. */
  readonly definitionStore = new DefinitionStore(
    (strings, ...values) => this.sql(strings, ...values),
    (fn) => this.ctx.storage.transactionSync(fn)
  );

  /** The memory every session of this identity shares. */
  readonly memoryStore = new MemoryStore(
    (strings, ...values) => this.sql(strings, ...values),
    (fn) => this.ctx.storage.transactionSync(fn)
  );

  /** The subscriptions this identity runs on. */
  readonly credentialPool = new CredentialPool(
    (strings, ...values) => this.sql(strings, ...values),
    (fn) => this.ctx.storage.transactionSync(fn)
  );

  /** The artifacts this identity wrote, in Cloudflare Artifacts. */
  readonly artifactStore = new IdentityArtifacts(
    (strings, ...values) => this.sql(strings, ...values),
    {
      binding: () => assertArtifactsBound(this.env),
      signingKey: () => this.env.A2A_SIGNING_KEY,
      origin: () => this.#origin.peek()
    }
  );

  /** The harness kind this identity runs on: the first to open a session. */
  readonly harnessPin = new HarnessPin((strings, ...values) =>
    this.sql(strings, ...values)
  );

  /**
   * The harness this agent's contexts run in. Its `kind` is fixed for the
   * identity's life: once a session has opened, a harness of another kind is
   * refused, and each job sent to it fails with {@link harnessChanged}'s
   * sentence, before anything of it runs.
   */
  protected abstract harness(): Harness;

  /**
   * Whether this agent keeps a memory its conversations share. Config: off,
   * each conversation starts with nothing of the others.
   */
  protected abstract readonly memory: boolean;

  /** How this agent's model traffic is paid for. Config. */
  protected abstract readonly auth: AuthKind;

  /**
   * The Definition in code: the soul, skills and MCP servers people's edits
   * are stored over. Read on every resolve and never copied, so a deploy
   * reaches every part nobody has edited; an edited part keeps its edit.
   */
  protected abstract definitionDefaults():
    DefinitionDefaults | Promise<DefinitionDefaults>;

  /**
   * Core's `think` harness: each context a facet of this object, of the class
   * given, named by the context's hash. A facet's turn runs as a job on this
   * object's one job loop, so a caller's contexts take turns, and this
   * object's own queued work waits for the turn too. That is intended.
   */
  protected thinkHarness(Cls: SessionClass): Harness {
    return {
      kind: THINK_HARNESS,
      session: async (contextId) => {
        const name = await sha256Hex(contextId);
        const facet = async () =>
          (await this.dynamicAgents.get(Cls, name)) as unknown as Omit<
            HarnessSession,
            "name"
          >;
        return {
          name,
          submit: async (input, options) =>
            (await facet()).submit(input, options),
          abort: async (operationId) => (await facet()).abort(operationId),
          ask: async (askId, ask) => (await facet()).ask(askId, ask),
          events: async (query) => (await facet()).events(query),
          compact: async () => (await facet()).compact()
        };
      }
    };
  }

  override async onStart(): Promise<void> {
    // Artifacts are written and approved through the binding, so it is
    // required, and this is the cheap place to say so.
    assertArtifactsBound(this.env);
    // Every session reads the Definition before a run, so a default it cannot
    // hold fails here, by name, rather than in each run.
    const problem = defaultsProblem(await this.definitionDefaults());
    if (problem) {
      throw new Error(
        `${this.constructor.name}'s definitionDefaults: ${problem}`
      );
    }
    // Conversations from before a harness named its kind are `think`'s, the
    // one harness core shipped then, so the identity stays on it.
    if (this.harnessPin.kind() === null && this.ledger.hasContexts()) {
      this.harnessPin.claim(THINK_HARNESS);
    }
    const pinned = this.harnessPin.kind();
    const { kind } = this.harness();
    const refused =
      pinned !== null && pinned !== kind ? harnessChanged(pinned, kind) : null;
    // Said, not thrown: what this object owes its tasks still has to go out.
    if (refused) console.error(`[agent] ${this.constructor.name}: ${refused}`);
    // The origin is held in memory, and a question's approval link needs it.
    for (const job of this.ledger.openJobs()) this.#origin.note(job.jku);
    // A cron schedule is idempotent: every start arms the same one.
    await this.schedule("0 1 * * 0", "retainJobs");
    for (const stepJobId of this.ledger.orphans()) {
      const n = this.ledger.fail(stepJobId, ORPHANED);
      if (n !== null) await this.#queueReport(stepJobId, n);
    }
    // Every side effect a transition owes is recorded with it, so an object
    // evicted between the two finds the debt here. Queued rather than run:
    // each is retried, and none of them belongs in a start.
    for (const { stepJobId, n } of this.ledger.unsent()) {
      await this.#queueReport(stepJobId, n);
    }
    for (const stepJobId of this.ledger.owedCancels()) {
      await this.#queueCancel(stepJobId);
    }
    // No session this object may open holds its work in flight, so that work
    // fails now, rather than wait on events nothing will send.
    if (refused) {
      await this.queue(
        "refuseLiveJobs",
        {},
        { id: "harness-refused", retry: DELIVERY_RETRY }
      );
    }
    for (const stepJobId of refused ? [] : this.ledger.unstopped()) {
      await this.queue(
        "stopJob",
        { stepJobId },
        { id: `stop:${stepJobId}`, retry: DELIVERY_RETRY }
      );
    }
    for (const op of this.ledger.owedOps()) {
      await this.queue(
        "submitOp",
        { operationId: op.operationId },
        { id: `op:${op.operationId}`, retry: DELIVERY_RETRY }
      );
    }
    // A push lost to an eviction is read here, or by the workflow's pull.
    for (const contextId of refused ? [] : this.ledger.liveContexts()) {
      await this.queue(
        "pullEvents",
        { contextId },
        { id: `pull:${contextId}`, retry: DELIVERY_RETRY }
      );
    }
    if (this.ledger.dueTaskHooks().length > 0) {
      await this.queue("runTaskHooks", {}, { id: "task-hooks" });
    }
  }

  async retainJobs(): Promise<void> {
    const before = Date.now() - TASK_RETENTION_MS;
    this.ledger.sweep(before);
    this.memoryStore.sweep(before);
    await this.artifactStore.sweep(Date.now(), before);
  }

  // --- what every session shares -------------------------------------------------

  async harnessSnapshot(known?: string): Promise<HarnessSnapshot> {
    const definition = await this.definitionRead();
    const version = (await sha256Hex(JSON.stringify(definition))).slice(0, 16);
    return {
      version,
      ...(version === known ? {} : { definition }),
      memory: this.memory ? this.memoryStore.files() : null,
      auth: this.auth
    };
  }

  async memoryCommit(
    session: string,
    writes: MemoryWrite[]
  ): Promise<MemoryWriteResult[]> {
    if (!this.memory) {
      const reason = `${this.constructor.name} keeps no memory`;
      return writes.map((w) => ({ path: w.path, applied: false, reason }));
    }
    // A session reads memory and the Definition in one snapshot, so memory
    // has what the Definition leaves of it.
    const room = SNAPSHOT_LIMIT_BYTES - jsonBytes(await this.definitionRead());
    return this.memoryStore.commit(session, writes, Date.now(), room);
  }

  /** What memory takes of a session's snapshot: none where it is off. */
  #memoryBytes(): number {
    return this.memory ? this.memoryStore.bytes() : 0;
  }

  async definitionRead(): Promise<Definition> {
    return this.definitionStore.resolve(await this.definitionDefaults());
  }

  async definitionSetSoul(soul: string, by: string): Promise<Outcome> {
    return this.definitionStore.setSoul(
      soul,
      by,
      await this.definitionDefaults(),
      this.#memoryBytes()
    );
  }

  async definitionAddSkill(
    skill: DefinitionSkill,
    by: string
  ): Promise<Outcome> {
    return this.definitionStore.addSkill(
      skill,
      by,
      await this.definitionDefaults(),
      this.#memoryBytes()
    );
  }

  async definitionRemoveSkill(name: string, by: string): Promise<Outcome> {
    return this.definitionStore.removeSkill(
      name,
      by,
      await this.definitionDefaults()
    );
  }

  async definitionAddMcp(server: McpServerEntry, by: string): Promise<Outcome> {
    return this.definitionStore.addMcp(
      server,
      by,
      await this.definitionDefaults(),
      this.#memoryBytes()
    );
  }

  async definitionRemoveMcp(name: string, by: string): Promise<Outcome> {
    return this.definitionStore.removeMcp(
      name,
      by,
      await this.definitionDefaults()
    );
  }

  /**
   * Why this agent has no pool, or `null` when it is on subscriptions: the
   * pool exists only for one.
   */
  #noPool(): { ok: false; reason: string } | null {
    return this.auth === "subscription"
      ? null
      : {
          ok: false,
          reason: `${this.constructor.name} runs on an API key, and holds no subscriptions`
        };
  }

  async credentialLead(): Promise<CredentialLead> {
    return this.#noPool() ?? this.credentialPool.lead(Date.now());
  }

  async credentialSpend(id: string, resetAt: number): Promise<CredentialLead> {
    return this.#noPool() ?? this.credentialPool.spend(id, resetAt, Date.now());
  }

  async credentialReject(id: string): Promise<CredentialLead> {
    return this.#noPool() ?? this.credentialPool.reject(id, Date.now());
  }

  async credentialReopen(): Promise<CredentialLead> {
    return this.#noPool() ?? this.credentialPool.reopen(Date.now());
  }

  async credentialAdd(input: {
    secret: string;
    label: string;
    addedBy: string;
  }): Promise<
    { ok: true; id: string; added: boolean } | { ok: false; reason: string }
  > {
    const refused = this.#noPool();
    if (refused) return refused;
    const added = this.credentialPool.add({
      ...input,
      fingerprint: await fingerprint(input.secret),
      now: Date.now()
    });
    return { ok: true, ...added };
  }

  async credentialReplace(entryId: string, secret: string): Promise<Outcome> {
    const refused = this.#noPool();
    if (refused) return refused;
    return this.credentialPool.replace(
      entryId,
      secret,
      await fingerprint(secret),
      Date.now()
    );
  }

  async credentialRemove(entryId: string): Promise<Outcome> {
    return this.#noPool() ?? this.credentialPool.remove(entryId);
  }

  /** Every entry, without its credential: none on an API key. */
  async credentialList(): Promise<CredentialEntry[]> {
    return this.#noPool() ? [] : this.credentialPool.list(Date.now());
  }

  // --- the tool server ------------------------------------------------------------

  /**
   * The session a context runs in here, and the auth kind its tools follow:
   * `null` when no conversation runs under that context on this agent.
   */
  async toolScope(
    contextId: string
  ): Promise<{ session: string; auth: AuthKind } | null> {
    const session = this.ledger.sessionOf(contextId);
    return session ? { session, auth: this.auth } : null;
  }

  /**
   * `ask_user` from a harness whose model asks through the tool server. Checked
   * here as `think`'s own call is, then recorded by the context's session in its
   * running run, so the ask keeps its place among the run's events.
   */
  async toolAsk(
    contextId: string,
    askId: string,
    input: unknown
  ): Promise<AskReceipt> {
    if (!this.ledger.sessionOf(contextId)) {
      return {
        asked: false,
        reason: "no conversation runs under that context on this agent"
      };
    }
    const parsed = askUserInputSchema.safeParse(input);
    if (!parsed.success) {
      return { asked: false, reason: prettifyError(parsed.error) };
    }
    for (const question of parsed.data.questions) {
      if (
        question.artifact !== undefined &&
        !(await this.mayAskApproval(question.artifact, question.version ?? ""))
      ) {
        return { asked: false, reason: UNAPPROVABLE_ARTIFACT };
      }
    }
    return (await this.#session(contextId)).ask(askId, parsed.data);
  }

  // --- approvals -------------------------------------------------------------------

  /** The questions of `asked` whose artifact version the model may not put to the person. */
  async harnessMayAskApproval(
    asked: { artifact: string; version: string }[]
  ): Promise<{ artifact: string; version: string }[]> {
    const refused: { artifact: string; version: string }[] = [];
    for (const q of asked) {
      if (!(await this.mayAskApproval(q.artifact, q.version))) refused.push(q);
    }
    return refused;
  }

  /**
   * Whether the model may ask the person to approve `version` of the artifact
   * `id`. It is asked when the model calls `ask_user`, on any harness, and a
   * `false` fails that call.
   *
   * By default, an artifact **this identity wrote**, unexpired, and a version
   * it has. The id alone is not enough: a link carries it to whoever was handed
   * one, and approving moves the approved mark, which only its writer may. An
   * agent that should ask about less narrows this. Widening it admits nothing
   * more: the question's form and the approval each read this identity's own
   * artifacts again.
   */
  protected async mayAskApproval(
    id: string,
    version: string
  ): Promise<boolean> {
    return this.artifactStore.mayAsk(id, version);
  }

  // --- artifacts -------------------------------------------------------------------

  /**
   * Create an artifact and its first version. `by` names the conversation, and
   * every conversation of this identity may then edit it.
   */
  async artifactCreate(
    by: string,
    input: {
      title: string;
      content: string;
      format?: "markdown" | "html";
      expiresInDays?: number;
    }
  ): Promise<ArtifactCreated | Refusal> {
    return this.artifactStore.create(by, input);
  }

  async artifactEdit(
    _by: string,
    input: ArtifactEditInput
  ): Promise<{ ok: true; version: string } | Refusal> {
    return this.artifactStore.edit(input);
  }

  async artifactRead(
    _by: string,
    input: { artifact: string; version?: string }
  ): Promise<ArtifactRead | Refusal> {
    return this.artifactStore.read(input);
  }

  /**
   * A page of a run's transcript: its notes after `after`, and whether the run
   * has ended, read from the session `session` names. `gone` for a session this
   * identity does not hold, or one whose events from `after` were swept.
   */
  async transcript(
    session: string,
    runId: string,
    after: number
  ): Promise<TranscriptPage> {
    const context = this.ledger.contextOf(session);
    if (!context) return { gone: true };
    const events = await (
      await this.#session(context.contextId)
    ).events({ after, limit: TRANSCRIPT_PAGE });
    if (events.length > 0 && events[0]!.seq > after + 1) return { gone: true };
    const notes: TranscriptNote[] = [];
    let ended: OperationResult | null = null;
    for (const event of events) {
      if (event.runId !== runId) continue;
      if (event.type === "note") notes.push(event);
      if (event.type === "run-end") ended = event.outcome;
    }
    return {
      gone: false,
      notes,
      cursor: events.at(-1)?.seq ?? after,
      more: events.length === TRANSCRIPT_PAGE,
      ended
    };
  }

  // --- step jobs: the surface a task workflow calls ----------------------------

  /**
   * Start a job: record it with its first operation, and hand that to the
   * context's session. Idempotent on the job id: a re-run start step finds the
   * job and submits the same operation, which the session accepts once. A job
   * that already settled sends its reports again, save one still waiting on
   * its operations' run: a restarted instance waits for them from the first,
   * and would otherwise wait for good. A job stopped before it started left a
   * canceled row, and starts nothing.
   */
  async startStepJob(job: StepJob): Promise<void> {
    this.#origin.note(job.jku);
    const existing = this.ledger.row(job.stepJobId);
    if (existing && isTerminalState(existing.state)) {
      if (existing.state !== "canceled") {
        for (const n of this.ledger.resendable(job.stepJobId)) {
          await this.#queueReport(job.stepJobId, n, true);
        }
      }
      return;
    }
    this.ledger.accept(job, this.formatStepJobInput(job));
    await this.submitOp({ operationId: `stepjob:${job.stepJobId}` });
  }

  /**
   * A job's first message. The workflow sends the input; what the job's `role`
   * asks of this agent, and what a retry (`job.attempt > 1`) should look at,
   * are the agent's to say, so a subclass briefs them here.
   */
  protected formatStepJobInput(job: StepJob): string {
    return job.input;
  }

  /**
   * A person's answers to a request the job asked, relayed by the workflow: an
   * operation of their own, which steers the run in the job's context.
   * Submitted before the request is closed and under a fixed id, so a relay run
   * again finds the request closed, or submits the same operation, and nothing
   * twice. An answer to a request answered or expired meanwhile changes nothing.
   *
   * `words` is the person's answer as the gate sent it, and is the input: see
   * {@link answerTurnText}. `answers` is what an approval records, and
   * `answeredBy` who it records as having given it.
   */
  async answerStepJob(
    stepJobId: string,
    requestId: string,
    answers: Record<string, HitlAnswer>,
    words: string,
    answeredBy?: string
  ): Promise<void> {
    const found = this.ledger.request(stepJobId, requestId);
    if (!found || found.state !== "pending") return;
    const { request } = found;
    const notes: string[] = [];
    if (this.ledger.openRequests(stepJobId).some((id) => id !== requestId)) {
      notes.push(answeredRequestNote(request));
    }
    for (const question of request.questions) {
      if (question.kind !== "approval") continue;
      const given = Object.hasOwn(answers, question.id)
        ? answers[question.id]
        : undefined;
      if (!given) continue;
      // Marked before the input is submitted, so a throw here leaves the
      // answer to be relayed again, and a relay reads what this mark did.
      // Ownership is checked again rather than taken from the parked question:
      // the artifact may have expired since it was asked about.
      const asked = askedVersion(question.artifact.id);
      const approved = given.optionIds?.[0] === HITL_APPROVE_OPTION_ID;
      const marked =
        approved && asked !== null
          ? await this.artifactStore.approveOnce(
              `${stepJobId}:${requestId}:${question.id}`,
              asked.artifact,
              asked.version,
              answeredBy ?? null
            )
          : false;
      notes.push(approvalNote(question, given, asked?.version ?? null, marked));
    }
    await this.#input(
      stepJobId,
      `answer:${requestId}`,
      "answer",
      answerTurnText(words, notes)
    );
    this.ledger.closeRequest(stepJobId, requestId, "answered");
  }

  /**
   * A message that joined the job's task, relayed by the workflow. Keyed on the
   * job and the message, so a relay run again submits nothing twice, and a
   * retry the message is handed to submits it afresh. Recorded first, so a job
   * that has ended, or whose run ends before taking it in, can say it never
   * reached the model (`stepJobUnrunJoins`).
   */
  async joinStepJob(
    stepJobId: string,
    message: { messageId: string; text: string }
  ): Promise<void> {
    this.ledger.handedJoin(stepJobId, message.messageId);
    await this.#input(
      stepJobId,
      `${JOIN_KEY}${stepJobId}:${message.messageId}`,
      "join",
      message.text
    );
  }

  /** The joined messages handed to a job that never ran: what a retry takes. */
  async stepJobUnrunJoins(stepJobId: string): Promise<string[]> {
    return this.ledger.unrunJoins(stepJobId);
  }

  /**
   * A request nobody answered before the gate gave up on it: closed, and the
   * model told, so it decides whether to go on without the answer or ask
   * again. The task does not fail for it.
   */
  async expireStepJobQuestion(
    stepJobId: string,
    requestId: string
  ): Promise<void> {
    const found = this.ledger.request(stepJobId, requestId);
    if (!found || found.state === "answered") return;
    await this.#input(
      stepJobId,
      `expiry:${requestId}`,
      "expiry",
      expiredRequestText(found.request)
    );
    this.ledger.closeRequest(stepJobId, requestId, "expired");
  }

  /** One input of an open job, recorded and then submitted. */
  async #input(
    stepJobId: string,
    operationId: string,
    kind: OpKind,
    text: string
  ): Promise<void> {
    const row = this.ledger.row(stepJobId);
    if (!row || isTerminalState(row.state)) return;
    this.ledger.addOp({
      operationId,
      stepJobId,
      contextId: row.contextId,
      kind,
      text
    });
    await this.submitOp({ operationId });
  }

  /**
   * Hand an owed operation to its context's session. Throws, so its caller or
   * the queue retries; the session accepts an id once. One whose job closed
   * before it went is ended unsent.
   */
  async submitOp(payload: { operationId: string }): Promise<void> {
    const op = this.ledger.op(payload.operationId);
    if (!op || op.state !== "owed") return;
    const job = this.ledger.job(op.stepJobId);
    if (!job || this.ledger.closed(op.stepJobId)) {
      this.ledger.endOp(op.operationId, null);
      await this.#release(op.stepJobId);
      return;
    }
    const refused = this.#refusal(this.harness());
    if (refused) {
      await this.#refuseJob(op.stepJobId, refused);
      return;
    }
    const session = await this.#session(op.contextId);
    await session.submit(
      {
        parts: [{ type: "text", text: op.text }],
        metadata: {
          taskId: job.taskId,
          stepJobId: job.stepJobId,
          contextId: job.contextId,
          caller: job.caller,
          jku: job.jku,
          attempt: job.attempt,
          ...(job.role !== undefined ? { role: job.role } : {})
        }
      },
      { operationId: op.operationId, reportTo: job.agent }
    );
    this.ledger.acceptedOp(op.operationId);
  }

  /**
   * Finish a job its workflow found idle with nothing open and no input on the
   * way. Refused, and the job carries on, while one of its operations is live
   * or anything woke it: the report that says so is the workflow's next. A job
   * this already finished answers the same, for a step run again.
   */
  async completeStepJob(stepJobId: string): Promise<CompleteOutcome> {
    const row = this.ledger.row(stepJobId);
    if (!row) return { done: false };
    if (row.state === "completed") {
      return { done: true, reply: this.ledger.lastReply(stepJobId) };
    }
    return this.ledger.complete(stepJobId);
  }

  /**
   * A job's reports from `from` on: what its workflow pulls when one is late.
   * The context's events are read first, so a push the session lost lands
   * here. Only those a resend would send: a failure waits on its job's run
   * like its delivery does, or the retry would start while the run goes on.
   */
  async stepJobReports(
    stepJobId: string,
    from: number
  ): Promise<Extract<JobEvent, { from: "agent" }>[]> {
    const row = this.ledger.row(stepJobId);
    if (row && this.ledger.liveOps(stepJobId).length > 0) {
      await this.pullEvents({ contextId: row.contextId }).catch(
        (err: unknown) =>
          console.warn("[agent] events not read", {
            stepJobId,
            err: String(err)
          })
      );
    }
    const ready = new Set(this.ledger.resendable(stepJobId));
    return this.ledger
      .reports(stepJobId, from)
      .filter((event) => ready.has(event.seq));
  }

  /**
   * Stop a job: the guarded flip first, then the run holding each of its
   * operations, whichever other tasks it serves (see {@link StepAgent}). It
   * reports nothing (the host that stopped it has settled the task) and resets
   * nothing: the session keeps what the run did. A throw leaves the host to
   * retry it.
   */
  async cancelStepJob(stepJobId: string): Promise<void> {
    if (!this.ledger.row(stepJobId)) {
      this.ledger.tombstone(stepJobId);
      return;
    }
    this.ledger.cancel(stepJobId);
    await this.#abort(stepJobId, false);
    await this.#release(stepJobId);
  }

  /**
   * The host's end-of-task notice: the task a job of this agent ran for ended.
   * A job of it still open has nobody left to report to (a pipeline that threw
   * while a parallel step still worked leaves one), so it is stopped, and its
   * run with it unless another task's job is live there. The hook is owed, and
   * runs once no job of the task has an operation live.
   */
  async stepTaskSettled(taskId: string, state: TaskState): Promise<void> {
    for (const stepJobId of this.ledger.openJobsOf(taskId)) {
      this.ledger.cancel(stepJobId);
    }
    // Every live one, not only those this call flipped: a retry finds the jobs
    // an earlier attempt flipped and was cut before stopping.
    for (const stepJobId of this.ledger.liveJobsOf(taskId)) {
      await this.#abort(stepJobId, true);
    }
    this.ledger.oweTaskHook(taskId, state);
    await this.#runDueTaskHooks();
  }

  /**
   * Stop the runs a closed job still has live, unless another task's job is
   * live there. Throws, so the queue retries.
   */
  async stopJob(payload: { stepJobId: string }): Promise<void> {
    await this.#abort(payload.stepJobId, true);
  }

  /** Owed settle hooks whose runs have ended, run from the queue. */
  async runTaskHooks(): Promise<void> {
    await this.#runDueTaskHooks();
  }

  /** At least once: an eviction before the record reruns a hook. */
  async #runDueTaskHooks(): Promise<void> {
    for (const { taskId, state } of this.ledger.dueTaskHooks()) {
      try {
        await this.onTaskSettled(taskId, state as TaskState);
      } catch (err) {
        console.warn("[agent] task settle hook failed", {
          taskId,
          state,
          err: String(err)
        });
      }
      this.ledger.taskHookRan(taskId);
    }
  }

  /**
   * A task a job of this agent ran for reached a state it never leaves —
   * release what was held for it. Fires for every terminal state, `canceled`
   * included, at least once per agent, once no run holds an operation of the
   * task's jobs. A throw is logged and swallowed.
   */
  protected async onTaskSettled(
    _taskId: string,
    _state: TaskState
  ): Promise<void> {}

  /**
   * Send one report to the job's workflow, under the job's one event type and
   * its own number. An instance no longer running takes nothing more:
   * `sendEvent` refuses it, so the report is dropped rather than retried for
   * as long as the queue would.
   */
  async deliverStepJobReport(payload: {
    stepJobId: string;
    n: number;
    resend?: boolean;
  }): Promise<void> {
    const { stepJobId, n } = payload;
    const owed = this.ledger.report(stepJobId, n);
    const job = this.ledger.job(stepJobId);
    if (!owed || !job || (owed.sent && !payload.resend)) return;
    const event: JobEvent = { from: "agent", seq: n, report: owed.report };
    try {
      await this.sendWorkflowEvent(job.workflow.name, job.workflow.id, {
        type: await jobEventType(stepJobId),
        payload: event
      });
    } catch (err) {
      if (!(await this.#instanceGone(job))) throw err;
      console.warn("[agent] a report's instance has ended; dropped", {
        stepJobId,
        n
      });
    }
    this.ledger.sent(stepJobId, n);
  }

  // --- the session's events ----------------------------------------------------

  /** A session's events, pushed. A gap is pulled; a repeat changes nothing. */
  async harnessEvents(session: string, events: HarnessEvent[]): Promise<void> {
    const context = this.ledger.contextOf(session);
    if (!context) {
      console.warn("[agent] events from a session no context runs in", {
        session
      });
      return;
    }
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      const cursor = this.ledger.cursor(context.contextId);
      if (event.seq <= cursor) continue;
      if (event.seq > cursor + 1) {
        await this.pullEvents({ contextId: context.contextId });
        return;
      }
      await this.#take(context.contextId, event);
    }
  }

  /** Read a context's events after its cursor. Throws, so the queue retries. */
  async pullEvents(payload: { contextId: string }): Promise<void> {
    const { contextId } = payload;
    const session = await this.#session(contextId);
    for (;;) {
      const after = this.ledger.cursor(contextId);
      const page = await session.events({ after });
      if (page.length === 0) return;
      if (page[0].seq > after + 1) {
        // Past the session's retention: what they said is gone with them.
        console.warn("[agent] events no longer kept were skipped", {
          contextId,
          from: after + 1,
          to: page[0].seq - 1
        });
        this.ledger.advance(contextId, page[0].seq - 1);
      }
      for (const event of page) await this.#take(contextId, event);
    }
  }

  /**
   * Read one event: what it changes, written with the cursor, then what that
   * owes. One that is not next is left for whoever reads it in order.
   */
  async #take(contextId: string, event: HarnessEvent): Promise<void> {
    const effects = this.ctx.storage.transactionSync(() => {
      if (this.ledger.cursor(contextId) !== event.seq - 1) return null;
      this.ledger.advance(contextId, event.seq);
      return this.#apply(contextId, event);
    });
    for (const effect of effects ?? []) await effect();
  }

  #apply(contextId: string, event: HarnessEvent): (() => Promise<void>)[] {
    const effects: (() => Promise<void>)[] = [];
    switch (event.type) {
      case "run-start":
        this.ledger.runStarted(contextId, event.runId, event.seq);
        for (const id of event.operations) {
          this.#fold(id, event.runId, effects);
        }
        break;
      case "fold":
        this.#fold(event.operationId, event.runId, effects);
        break;
      case "text": {
        const op = this.ledger.currentOp(contextId, event.runId);
        if (op) {
          const key = event.key ?? `${op.stepJobId}:${event.seq}`;
          effects.push(() => this.#progress(op.stepJobId, event.text, key));
        }
        break;
      }
      case "note": {
        const op = this.ledger.currentOp(contextId, event.runId);
        if (!op) break;
        const start = this.ledger.claimLink(contextId, event.runId, event.seq);
        if (start) {
          effects.push(() =>
            this.#linkTranscript(op.stepJobId, contextId, event.runId, start)
          );
        }
        break;
      }
      case "ask": {
        const op = this.ledger.currentOp(contextId, event.runId);
        if (!op || this.ledger.closed(op.stepJobId)) break;
        const request = this.#form(`${op.stepJobId}:${event.askId}`, event.ask);
        const n = this.ledger.ask(op.stepJobId, request);
        if (n !== null) {
          effects.push(() => this.#queueReport(op.stepJobId, n));
        }
        break;
      }
      case "run-end":
        this.#runEnded(event, effects);
        break;
    }
    return effects;
  }

  /** A run took an operation in: its job is working. */
  #fold(
    operationId: string,
    runId: string,
    effects: (() => Promise<void>)[]
  ): void {
    const op = this.ledger.foldOp(operationId, runId);
    if (!op) return;
    if (op.kind === "join") {
      this.ledger.ranJoin(
        op.stepJobId,
        operationId.slice(`${JOIN_KEY}${op.stepJobId}:`.length)
      );
    }
    const { report } = this.ledger.markWorking(op.stepJobId);
    if (report !== null) {
      effects.push(() => this.#queueReport(op.stepJobId, report));
    }
  }

  /**
   * A run ended, and every operation in it with its outcome:
   *
   *  - `done`: each job with nothing else live is idle, and reports what the
   *    run ended on. Waiting on the person, or still live in a later run, those
   *    words go out now as progress.
   *  - stopped ({@link RUN_ABORTED}): each job still open is owed its task's
   *    cancel, through the host, which stops the rest of what the task runs.
   *  - any other `unanswered`: each job fails, and its step may run it again.
   */
  #runEnded(
    event: Extract<HarnessEvent, { type: "run-end" }>,
    effects: (() => Promise<void>)[]
  ): void {
    const jobs = new Set<string>();
    for (const id of [...event.operations, ...event.withdrawn]) {
      const op = this.ledger.endOp(id, event.runId);
      if (op) jobs.add(op.stepJobId);
    }
    const { outcome } = event;
    for (const stepJobId of jobs) {
      if (outcome.status === "done") {
        const busy = this.ledger.liveOps(stepJobId).length > 0;
        const waiting = this.ledger.openRequests(stepJobId).length > 0;
        if (
          (busy || waiting) &&
          outcome.text &&
          !this.ledger.closed(stepJobId)
        ) {
          const text = outcome.text;
          effects.push(() =>
            this.#progress(stepJobId, text, `${stepJobId}:${event.seq}`)
          );
        }
        if (busy) continue;
        const n = this.ledger.idle(stepJobId, waiting ? "" : outcome.text);
        if (n !== null) effects.push(() => this.#queueReport(stepJobId, n));
      } else if (outcome.reason === RUN_ABORTED) {
        if (this.ledger.closed(stepJobId)) continue;
        this.ledger.oweCancel(stepJobId);
        effects.push(() => this.#queueCancel(stepJobId));
      } else {
        this.ledger.fail(stepJobId, outcome.reason);
        effects.push(() =>
          this.#abort(stepJobId, true).catch((err: unknown) =>
            console.warn("[agent] a failed job's other runs not stopped", {
              stepJobId,
              err: String(err)
            })
          )
        );
      }
    }
    for (const stepJobId of jobs) effects.push(() => this.#release(stepJobId));
    effects.push(() => this.#runDueTaskHooks());
  }

  /**
   * The questions a run asked, as the gate receives them. Ids are core's —
   * `q1`, and `q1.o1` for its options — so the model never invents one, and an
   * option's id is unique across the whole request.
   *
   * A question naming an artifact is its approval, of the version it names,
   * and the artifact's id carries that version. The artifact was checked when
   * the model named it, in `mayAskApproval`, and the origin is known while a
   * job is open: `onStart` notes each open job's. One expired since asks in
   * words.
   */
  #form(requestId: string, ask: HarnessAsk): HitlRequestData {
    const questions = ask.questions.map((q, i): HitlQuestion => {
      const id = `q${i + 1}`;
      const base = {
        id,
        prompt: q.question,
        ...(q.header ? { header: q.header } : {})
      };
      // Read rather than signed: this runs inside the transaction that took
      // the event, which cannot wait on a signature, so the link minted at
      // the artifact's creation is what it gives.
      const token =
        q.artifact !== undefined && q.version !== undefined
          ? this.artifactStore.linkToken(q.artifact)
          : null;
      if (token !== null) {
        const url = `${artifactViewerUrl(this.#origin.require(), "document", token)}?version=${q.version}`;
        return {
          ...base,
          kind: "approval",
          artifact: { id: approvalId(q.artifact!, q.version!), url }
        };
      }
      if (q.options) {
        return {
          ...base,
          kind: "choice",
          options: q.options.map((o, j) => ({ id: `${id}.o${j + 1}`, ...o })),
          ...(q.multiple ? { multiple: true } : {})
        };
      }
      return { ...base, kind: "text" };
    });
    return {
      type: HITL_REQUEST_TYPE,
      requestId,
      ...(ask.prompt ? { prompt: ask.prompt } : {}),
      questions
    };
  }

  // --- stopping ------------------------------------------------------------------

  /**
   * Stop the run holding each live operation of a closed job. `unlessShared`
   * leaves a run another open job is live in; its end releases this job.
   */
  async #abort(stepJobId: string, unlessShared: boolean): Promise<void> {
    for (const op of this.ledger.liveOps(stepJobId)) {
      if (unlessShared && this.ledger.sharesContext(op.contextId, stepJobId)) {
        continue;
      }
      await (await this.#session(op.contextId)).abort(op.operationId);
      // Never taken, so no run will end it.
      if (op.state === "owed") this.ledger.endOp(op.operationId, null);
    }
  }

  /** What waited for a closed job's runs to end: its reports, its task's hook. */
  async #release(stepJobId: string): Promise<void> {
    if (this.ledger.held(stepJobId)) return;
    for (const n of this.ledger.unsentOf(stepJobId)) {
      await this.#queueReport(stepJobId, n);
    }
    await this.#runDueTaskHooks();
  }

  async #queueCancel(stepJobId: string): Promise<void> {
    await this.queue(
      "cancelFoldedTask",
      { stepJobId },
      { id: `cancel:${stepJobId}`, retry: DELIVERY_RETRY }
    );
  }

  /**
   * Ask the host to cancel the task of a job whose run was stopped for another
   * task, and to tell the gate, which asked for none. The host's guarded flip
   * decides, and its stop reaches this job's {@link cancelStepJob}. Throws, so
   * the queue retries.
   */
  async cancelFoldedTask(payload: { stepJobId: string }): Promise<void> {
    const job = this.ledger.job(payload.stepJobId);
    if (job) {
      await (await this.#host(job)).cancelTask(job.taskId, { tell: true });
    }
    this.ledger.cancelHeld(payload.stepJobId);
  }

  // --- helpers -------------------------------------------------------------------

  /**
   * The verified caller this object serves. The object is addressed by it, so
   * its name is the key — durable, and correct by construction.
   */
  callerKey(): string {
    return this.name;
  }

  /**
   * A context's session, recorded before anything is submitted to it. Never
   * one of a harness the identity is not pinned to: that throws, unopened.
   */
  async #session(contextId: string): Promise<HarnessSession> {
    const harness = this.harness();
    const refused = this.#refusal(harness);
    if (refused) throw new Error(refused);
    const session = await harness.session(contextId);
    this.ledger.bindContext(contextId, session.name);
    return session;
  }

  /**
   * Fail every job with work in flight, queued at a start on a refused
   * harness. Nothing if the harness it was queued for is gone.
   */
  async refuseLiveJobs(): Promise<void> {
    const refused = this.#refusal(this.harness());
    if (!refused) return;
    for (const stepJobId of this.ledger.liveJobs()) {
      await this.#refuseJob(stepJobId, refused);
    }
  }

  /**
   * Fail a job on a refused harness. Its live operations end unsent, since no
   * session this object may open holds them. The person is told why first:
   * the task's failure says only that it failed. A retry is refused the same.
   */
  async #refuseJob(stepJobId: string, reason: string): Promise<void> {
    for (const op of this.ledger.liveOps(stepJobId)) {
      this.ledger.endOp(op.operationId, null);
    }
    if (this.ledger.fail(stepJobId, reason) !== null) {
      await this.#progress(stepJobId, reason, HARNESS_REFUSED_KEY);
    }
    await this.#release(stepJobId);
  }

  /** Why `harness` may not open a session here, pinning it when none is. */
  #refusal(harness: Harness): string | null {
    const pinned = this.harnessPin.claim(harness.kind);
    return pinned === harness.kind
      ? null
      : harnessChanged(pinned, harness.kind);
  }

  async #queueReport(
    stepJobId: string,
    n: number,
    resend = false
  ): Promise<void> {
    await this.queue(
      "deliverStepJobReport",
      { stepJobId, n, ...(resend ? { resend } : {}) },
      { id: `report:${stepJobId}:${n}`, retry: DELIVERY_RETRY }
    );
  }

  async #instanceGone(job: StepJob): Promise<boolean> {
    try {
      const binding = (this.env as Record<string, unknown>)[job.workflow.name];
      const status = await (
        await (binding as Workflow).get(job.workflow.id)
      ).status();
      return ["complete", "errored", "terminated"].includes(status.status);
    } catch {
      return false;
    }
  }

  async #host(job: StepJob): Promise<HostStub> {
    const ns = (this.env as Record<string, unknown>)[job.host.binding];
    return (await getAgentByName(
      ns as DurableObjectNamespace<Agent>,
      job.host.name
    )) as unknown as HostStub;
  }

  /**
   * A run's transcript link, to the thread its job's task posts to, once per
   * run, whichever harness ran it. Signed until the run's first event may be
   * swept: the identity reads a transcript missing its start as gone.
   */
  async #linkTranscript(
    stepJobId: string,
    contextId: string,
    runId: string,
    start: { startSeq: number; startedAt: number }
  ): Promise<void> {
    const job = this.ledger.job(stepJobId);
    const session = this.ledger.sessionOf(contextId);
    if (!job || !session) return;
    this.#origin.note(job.jku);
    const origin = this.#origin.peek();
    if (origin === undefined) return;
    const token = await signLink(
      this.env.A2A_SIGNING_KEY,
      {
        kind: "transcript",
        agent: job.agent,
        session,
        runId,
        from: start.startSeq - 1
      },
      start.startedAt + TASK_RETENTION_MS
    );
    await this.#progress(
      stepJobId,
      artifactViewerUrl(origin, "transcript", token),
      transcriptLinkKey(runId)
    );
  }

  /**
   * Best-effort progress, through the host, which owns the task's push
   * channel. A post that does not arrive never fails a run.
   */
  async #progress(stepJobId: string, text: string, key: string): Promise<void> {
    const job = this.ledger.job(stepJobId);
    if (!job) return;
    try {
      await (await this.#host(job)).progress(job.taskId, text, key);
    } catch (err) {
      console.warn("[agent] progress did not reach the host", {
        stepJobId,
        err: String(err)
      });
    }
  }
}

/** A credential's id: the same rule egress keys a credential's state by. */
async function fingerprint(secret: string): Promise<string> {
  return (await sha256Hex(secret)).slice(0, 16);
}

/** {@link StepAgent.thinkHarness}'s kind, as pinned. */
const THINK_HARNESS = "think";

/** The progress key of a refused harness's sentence, so a retry posts it once. */
const HARNESS_REFUSED_KEY = "harness-refused";

/** What an open job that was never handed an operation fails with. */
const ORPHANED =
  "the job has no input recorded for a session, so nothing will run it";
