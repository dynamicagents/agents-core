import type { HitlRequestData } from "@dynamicagents/g2a-protocol";
import { isTerminalState, type Sql, type Transaction } from "../ledger.js";
import type {
  CompleteOutcome,
  JobEvent,
  StepJob,
  StepJobReport
} from "../workflow/types.js";

/**
 * A step agent's job ledger, on the identity's own SQLite: the jobs task
 * workflows started here, the reports each owes its workflow, and the
 * operations each handed a harness session.
 *
 * These rules hold it together:
 *
 *  - **Every transition is a guarded write.** An `UPDATE … WHERE state IN (…)`
 *    decides, and the rows it wrote are the verdict. A caller that reads the
 *    state and then acts reopens the window in which a cancel lands and the
 *    workflow still hears `completed`.
 *  - **A transition and the report it owes are one write.** Both commit in one
 *    transaction, so a failure leaves either neither or both, and the start-up
 *    sweep sends what is unsent. Reports are numbered from 0: the workflow
 *    reads them in that order beside the host's inputs, under one event type,
 *    and pulls a number it has not seen.
 *  - **A job asks as often as it needs.** Each request is a row of its own,
 *    open until answered or expired, and none holds anything else back.
 *  - **A job finishes when its workflow says so.** It reports `idle` once none
 *    of its operations is live; only the workflow knows whether an input is
 *    already on its way, so it asks for {@link StepJobs.complete}, which holds
 *    only while the job is still idle with nothing open.
 *  - **An input is an operation, live until its run ends.** Written before it
 *    is submitted, so one an eviction cut is submitted again, and ended by the
 *    session's `run-end`, which a session writes only once the run's work has
 *    stopped.
 *  - **A closed job's reports wait for its operations to end,** and so does its
 *    task's settle hook. The workflow retries a failed step as soon as its
 *    report lands, and the retry would otherwise run beside the run it failed
 *    in; the hook releases what that run's work runs in.
 *
 * `CREATE TABLE IF NOT EXISTS`, and storage outlives a deploy: a caller's
 * object keeps these rows across every version of this code. So the schema may
 * only grow in ways that statement already covers — a changed or added column
 * needs a versioned migration.
 */

/** What an operation carries to its session. */
export type OpKind = "start" | "join" | "answer" | "expiry";

/**
 * Where an operation stands: written and not yet taken (`owed`), taken by its
 * session (`accepted`), in a run the model reads (`folded`), or `ended` with
 * its run.
 */
export type OpState = "owed" | "accepted" | "folded" | "ended";

export interface OpRow {
  operationId: string;
  stepJobId: string;
  contextId: string;
  kind: OpKind;
  /** The input, as the model reads it. */
  text: string;
  state: OpState;
  /** The run that took it in. */
  runId: string | null;
}

/** One job's row. */
export interface JobRow {
  stepJobId: string;
  /** The A2A task the job runs for. */
  taskId: string;
  contextId: string;
  state: string;
  /** What the workflow started it with, or `null` for a job stopped unstarted. */
  job: StepJob | null;
}

/** Where a request stands: waiting, or closed by its answer or its expiry. */
export type RequestState = "pending" | "answered" | "expired";

interface StoredJob {
  step_job_id: string;
  task_id: string;
  context_id: string;
  state: string;
  job_json: string | null;
  request_json: string | null;
  answer_json: string | null;
}

interface StoredOp {
  operation_id: string;
  step_job_id: string;
  context_id: string;
  kind: string;
  text: string;
  state: string;
  run_id: string | null;
}

export class StepJobs {
  #ensured = false;

  constructor(
    private readonly sql: Sql,
    private readonly transaction: Transaction
  ) {}

  /**
   * Run before the first statement rather than at construction: an agent builds
   * this in a field initializer, before its storage is usable.
   */
  #ensure(): void {
    if (this.#ensured) return;
    this.sql`CREATE TABLE IF NOT EXISTS da_step_jobs (
      step_job_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL DEFAULT '',
      context_id TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      job_json TEXT,
      submission_id TEXT,
      request_json TEXT,
      answer_json TEXT,
      push_seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`;
    this.sql`CREATE INDEX IF NOT EXISTS da_step_jobs_task
      ON da_step_jobs (task_id, state)`;
    this.sql`CREATE TABLE IF NOT EXISTS da_step_job_reports (
      step_job_id TEXT NOT NULL,
      n INTEGER NOT NULL,
      report_json TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (step_job_id, n)
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_step_job_ops (
      operation_id TEXT PRIMARY KEY,
      step_job_id TEXT NOT NULL,
      context_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      state TEXT NOT NULL,
      run_id TEXT,
      fold_order INTEGER,
      created_at INTEGER NOT NULL
    )`;
    this.sql`CREATE INDEX IF NOT EXISTS da_step_job_ops_job
      ON da_step_job_ops (step_job_id, state)`;
    this.sql`CREATE INDEX IF NOT EXISTS da_step_job_ops_run
      ON da_step_job_ops (context_id, run_id)`;
    this.sql`CREATE TABLE IF NOT EXISTS da_step_contexts (
      context_id TEXT PRIMARY KEY,
      session TEXT NOT NULL UNIQUE,
      cursor INTEGER NOT NULL DEFAULT 0
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_step_job_cancels (
      step_job_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_step_job_requests (
      request_id TEXT PRIMARY KEY,
      step_job_id TEXT NOT NULL,
      request_json TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;
    this.sql`CREATE INDEX IF NOT EXISTS da_step_job_requests_job
      ON da_step_job_requests (step_job_id, state)`;
    this.sql`CREATE TABLE IF NOT EXISTS da_step_job_joins (
      step_job_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      ran INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (step_job_id, message_id)
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_step_task_hooks (
      task_id TEXT PRIMARY KEY,
      state INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`;
    // A run's start, read from its `run-start`, for the link to its transcript.
    // A run id is its session's, so a context's.
    this.sql`CREATE TABLE IF NOT EXISTS da_step_runs (
      context_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      start_seq INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      linked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (context_id, run_id)
    )`;
    // A transcript link names its run alone.
    this.sql`CREATE INDEX IF NOT EXISTS da_step_runs_run
      ON da_step_runs (run_id)`;
    this.#ensured = true;
  }

  // --- jobs ----------------------------------------------------------------

  #stored(stepJobId: string): StoredJob | null {
    this.#ensure();
    return (
      this.sql<StoredJob>`
        SELECT * FROM da_step_jobs WHERE step_job_id = ${stepJobId}`[0] ?? null
    );
  }

  row(stepJobId: string): JobRow | null {
    const row = this.#stored(stepJobId);
    return row ? projectJob(row) : null;
  }

  /** The job as the workflow started it, or `null`. */
  job(stepJobId: string): StepJob | null {
    return this.row(stepJobId)?.job ?? null;
  }

  /** Whether a job is gone or settled — past starting anything for. */
  closed(stepJobId: string): boolean {
    const row = this.#stored(stepJobId);
    return !row || isTerminalState(row.state);
  }

  /**
   * Record a job the workflow started and the operation that starts it, in one
   * write, so no job is open without one. Idempotent on the job's id.
   */
  accept(job: StepJob, text: string): JobRow {
    this.#ensure();
    return this.transaction(() => {
      const now = Date.now();
      const rows = this.sql<{
        step_job_id: string;
      }>`INSERT OR IGNORE INTO da_step_jobs
        (step_job_id, task_id, context_id, state, job_json, created_at,
         updated_at)
        VALUES (${job.stepJobId}, ${job.taskId}, ${job.contextId}, 'submitted',
                ${JSON.stringify(job)}, ${now}, ${now})
        RETURNING step_job_id`;
      if (rows.length > 0) {
        this.addOp({
          operationId: `stepjob:${job.stepJobId}`,
          stepJobId: job.stepJobId,
          contextId: job.contextId,
          kind: "start",
          text
        });
      }
      return projectJob(this.#stored(job.stepJobId)!);
    });
  }

  /**
   * A canceled row for a job never started: a cancel that lands before the
   * start leaves this, and the start then finds it and starts nothing.
   */
  tombstone(stepJobId: string): void {
    this.#ensure();
    const now = Date.now();
    this.sql`INSERT OR IGNORE INTO da_step_jobs
      (step_job_id, state, created_at, updated_at)
      VALUES (${stepJobId}, 'canceled', ${now}, ${now})`;
  }

  /**
   * A run took in one of the job's operations. `closed` says the job has
   * ended, so nothing the run does counts for it. A job that was idle goes back
   * to work and owes a `working` report in the same write, whose number is
   * `report`.
   */
  markWorking(stepJobId: string): { closed: boolean; report: number | null } {
    this.#ensure();
    return this.transaction(() => {
      const woke = this.sql<{ step_job_id: string }>`
        UPDATE da_step_jobs SET state = 'working', updated_at = ${Date.now()}
        WHERE step_job_id = ${stepJobId} AND state = 'idle'
        RETURNING step_job_id`;
      if (woke.length > 0) {
        return {
          closed: false,
          report: this.#addReport(stepJobId, { kind: "working" })
        };
      }
      this.sql`UPDATE da_step_jobs
        SET state = 'working', updated_at = ${Date.now()}
        WHERE step_job_id = ${stepJobId} AND state = 'submitted'`;
      const row = this.#stored(stepJobId);
      return { closed: !row || isTerminalState(row.state), report: null };
    });
  }

  /**
   * Flip a job to `canceled`, answering whether this call did. It owes no
   * report — the host that stopped it has settled the task — so any report not
   * yet sent is dropped in the same write.
   */
  cancel(stepJobId: string): boolean {
    this.#ensure();
    return this.transaction(() => {
      const rows = this.sql<{ step_job_id: string }>`
        UPDATE da_step_jobs
        SET state = 'canceled', updated_at = ${Date.now()}
        WHERE step_job_id = ${stepJobId}
          AND state IN ('submitted', 'working', 'idle')
        RETURNING step_job_id`;
      this.sql`UPDATE da_step_job_reports SET sent = 1
        WHERE step_job_id = ${stepJobId}`;
      return rows.length > 0;
    });
  }

  /**
   * Record a request a run asked, and owe its `asked` report in the same
   * write, answering the report's number. A request already recorded owes
   * nothing twice: an event is read again after an eviction.
   */
  ask(stepJobId: string, request: HitlRequestData): number | null {
    this.#ensure();
    return this.transaction(() => {
      if (this.closed(stepJobId)) return null;
      const rows = this.sql<{ request_id: string }>`
        INSERT OR IGNORE INTO da_step_job_requests
          (request_id, step_job_id, request_json, state, created_at)
        VALUES (${request.requestId}, ${stepJobId}, ${JSON.stringify(request)},
                'pending', ${Date.now()})
        RETURNING request_id`;
      if (rows.length === 0) return null;
      return this.#addReport(stepJobId, { kind: "asked", request });
    });
  }

  /**
   * Nothing runs for a working job any more: move it to `idle`, owing the
   * report that says so, with the requests still open and what it would end
   * on. Answers the report's number, or `null` for a job not working.
   */
  idle(stepJobId: string, reply: string): number | null {
    this.#ensure();
    return this.transaction(() => {
      const rows = this.sql<{ step_job_id: string }>`
        UPDATE da_step_jobs SET state = 'idle', updated_at = ${Date.now()}
        WHERE step_job_id = ${stepJobId} AND state = 'working'
        RETURNING step_job_id`;
      if (rows.length === 0) return null;
      return this.#addReport(stepJobId, {
        kind: "idle",
        open: this.openRequests(stepJobId),
        reply
      });
    });
  }

  /**
   * Finish an idle job, on its workflow's word that no input is on its way.
   * Holds only while the job is still idle with no request open and no
   * operation live:
   * anything that woke it since keeps it going, and the workflow reads the
   * report that says so. The reply is the one its last `idle` report carried.
   */
  complete(stepJobId: string): CompleteOutcome {
    this.#ensure();
    return this.transaction(() => {
      if (this.openRequests(stepJobId).length > 0) return { done: false };
      if (this.liveOps(stepJobId).length > 0) return { done: false };
      const rows = this.sql<{ step_job_id: string }>`
        UPDATE da_step_jobs SET state = 'completed', updated_at = ${Date.now()}
        WHERE step_job_id = ${stepJobId} AND state = 'idle'
        RETURNING step_job_id`;
      if (rows.length === 0) return { done: false };
      return { done: true, reply: this.lastReply(stepJobId) };
    });
  }

  /** What the job's last `idle` report said it would end on. */
  lastReply(stepJobId: string): string {
    for (const { report } of this.reports(stepJobId, 0).reverse()) {
      if (report.kind === "idle") return report.reply;
    }
    return "";
  }

  /**
   * Close a pending request on its answer or its expiry, and return it, or
   * `null` when it is not pending: a relay run again finds it closed.
   */
  closeRequest(
    stepJobId: string,
    requestId: string,
    state: Exclude<RequestState, "pending">
  ): HitlRequestData | null {
    this.#ensure();
    const row = this.sql<{ request_json: string }>`
      UPDATE da_step_job_requests SET state = ${state}
      WHERE request_id = ${requestId} AND step_job_id = ${stepJobId}
        AND state = 'pending'
      RETURNING request_json`[0];
    return row ? (JSON.parse(row.request_json) as HitlRequestData) : null;
  }

  /** A request this job asked, whatever its state, or `null`. */
  request(
    stepJobId: string,
    requestId: string
  ): { request: HitlRequestData; state: RequestState } | null {
    this.#ensure();
    const row = this.sql<{ request_json: string; state: string }>`
      SELECT request_json, state FROM da_step_job_requests
      WHERE request_id = ${requestId} AND step_job_id = ${stepJobId}`[0];
    return row
      ? {
          request: JSON.parse(row.request_json) as HitlRequestData,
          state: row.state as RequestState
        }
      : null;
  }

  /** A joined message the workflow handed the job, whether or not it runs. */
  handedJoin(stepJobId: string, messageId: string): void {
    this.#ensure();
    this.sql`INSERT OR IGNORE INTO da_step_job_joins (step_job_id, message_id)
      VALUES (${stepJobId}, ${messageId})`;
  }

  /** A joined message reached the model: a run took it in. */
  ranJoin(stepJobId: string, messageId: string): void {
    this.#ensure();
    this.sql`UPDATE da_step_job_joins SET ran = 1
      WHERE step_job_id = ${stepJobId} AND message_id = ${messageId}`;
  }

  /**
   * The joined messages handed to a job that never reached the model: dropped
   * on a job already ended, or withdrawn with the run that ended it.
   */
  unrunJoins(stepJobId: string): string[] {
    this.#ensure();
    return this.sql<{ message_id: string }>`
      SELECT message_id FROM da_step_job_joins
      WHERE step_job_id = ${stepJobId} AND ran = 0`.map((r) => r.message_id);
  }

  /** The ids of the requests a job still waits on, oldest first. */
  openRequests(stepJobId: string): string[] {
    this.#ensure();
    return this.sql<{ request_id: string }>`
      SELECT request_id FROM da_step_job_requests
      WHERE step_job_id = ${stepJobId} AND state = 'pending'
      ORDER BY created_at ASC, request_id ASC`.map((r) => r.request_id);
  }

  /**
   * Fail a job, owing its `failed` report in the same write. Answers the
   * report's number, or `null` when the job had already ended.
   */
  fail(stepJobId: string, error: string): number | null {
    this.#ensure();
    return this.transaction(() => {
      const rows = this.sql<{ step_job_id: string }>`
        UPDATE da_step_jobs SET state = 'failed', updated_at = ${Date.now()}
        WHERE step_job_id = ${stepJobId}
          AND state IN ('submitted', 'working', 'idle')
        RETURNING step_job_id`;
      if (rows.length === 0) return null;
      return this.#addReport(stepJobId, { kind: "failed", error });
    });
  }

  /** Every job still open, each as the workflow started it. */
  openJobs(): StepJob[] {
    this.#ensure();
    return this.sql<StoredJob>`
      SELECT * FROM da_step_jobs
      WHERE state IN ('submitted', 'working', 'idle')
        AND job_json IS NOT NULL`
      .map(projectJob)
      .flatMap((row) => (row.job ? [row.job] : []));
  }

  /**
   * Open jobs that were never handed an operation, so no run will ever settle
   * them: what a start fails.
   */
  orphans(): string[] {
    this.#ensure();
    return this.sql<{ step_job_id: string }>`
      SELECT step_job_id FROM da_step_jobs j
      WHERE state IN ('submitted', 'working')
        AND NOT EXISTS (SELECT 1 FROM da_step_job_ops o
                        WHERE o.step_job_id = j.step_job_id)`.map(
      (r) => r.step_job_id
    );
  }

  /** A task's jobs with an operation whose run has not ended, open or not. */
  liveJobsOf(taskId: string): string[] {
    this.#ensure();
    return this.sql<{ step_job_id: string }>`
      SELECT DISTINCT j.step_job_id FROM da_step_jobs j
      JOIN da_step_job_ops o ON o.step_job_id = j.step_job_id
      WHERE j.task_id = ${taskId} AND o.state != 'ended'`.map(
      (r) => r.step_job_id
    );
  }

  /**
   * Closed jobs with an operation whose run has not ended: a stop cut between
   * the job's flip and its run's abort. What a start stops again.
   */
  unstopped(): string[] {
    this.#ensure();
    return this.sql<{ step_job_id: string }>`
      SELECT DISTINCT j.step_job_id FROM da_step_jobs j
      JOIN da_step_job_ops o ON o.step_job_id = j.step_job_id
      WHERE j.state NOT IN ('submitted', 'working', 'idle')
        AND o.state != 'ended'`.map((r) => r.step_job_id);
  }

  /** The jobs of one A2A task still open. */
  openJobsOf(taskId: string): string[] {
    this.#ensure();
    return this.sql<{ step_job_id: string }>`
      SELECT step_job_id FROM da_step_jobs
      WHERE task_id = ${taskId}
        AND state IN ('submitted', 'working', 'idle')`.map(
      (r) => r.step_job_id
    );
  }

  // --- reports -------------------------------------------------------------

  #addReport(stepJobId: string, report: StepJobReport): number {
    const n =
      this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM da_step_job_reports
        WHERE step_job_id = ${stepJobId}`[0]?.n ?? 0;
    this.sql`INSERT INTO da_step_job_reports (step_job_id, n, report_json)
      VALUES (${stepJobId}, ${n}, ${JSON.stringify(report)})`;
    return n;
  }

  report(
    stepJobId: string,
    n: number
  ): { report: StepJobReport; sent: boolean } | null {
    this.#ensure();
    const row = this.sql<{ report_json: string; sent: number }>`
      SELECT report_json, sent FROM da_step_job_reports
      WHERE step_job_id = ${stepJobId} AND n = ${n}`[0];
    return row
      ? {
          report: JSON.parse(row.report_json) as StepJobReport,
          sent: row.sent === 1
        }
      : null;
  }

  sent(stepJobId: string, n: number): void {
    this.#ensure();
    this.sql`UPDATE da_step_job_reports SET sent = 1
      WHERE step_job_id = ${stepJobId} AND n = ${n}`;
  }

  /**
   * A job's reports from number `from` on, as the events they are sent as:
   * what the workflow pulls when one it waits for has not arrived.
   */
  reports(
    stepJobId: string,
    from: number
  ): Extract<JobEvent, { from: "agent" }>[] {
    this.#ensure();
    return this.sql<{ n: number; report_json: string }>`
      SELECT n, report_json FROM da_step_job_reports
      WHERE step_job_id = ${stepJobId} AND n >= ${from}
      ORDER BY n`.map((r) => ({
      from: "agent" as const,
      seq: r.n,
      report: JSON.parse(r.report_json) as StepJobReport
    }));
  }

  /** Every report of a job, sent or not. */
  numbers(stepJobId: string): number[] {
    this.#ensure();
    return this.sql<{ n: number }>`SELECT n FROM da_step_job_reports
      WHERE step_job_id = ${stepJobId} ORDER BY n`.map((r) => r.n);
  }

  /**
   * The reports a restarted instance waits for that may go now: every one,
   * save those of a closed job whose operations are still live.
   */
  resendable(stepJobId: string): number[] {
    this.#ensure();
    if (this.held(stepJobId)) {
      return this.sql<{ n: number }>`SELECT n FROM da_step_job_reports
        WHERE step_job_id = ${stepJobId} AND sent = 1 ORDER BY n`.map(
        (r) => r.n
      );
    }
    return this.numbers(stepJobId);
  }

  /** Whether a closed job's reports wait: one of its operations is live. */
  held(stepJobId: string): boolean {
    return (
      this.closed(stepJobId) &&
      this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM da_step_job_ops
        WHERE step_job_id = ${stepJobId} AND state != 'ended'`[0]!.n > 0
    );
  }

  /** Reports not yet sent, save those of a closed job still live. */
  unsent(): { stepJobId: string; n: number }[] {
    this.#ensure();
    return this.sql<{ step_job_id: string; n: number }>`
      SELECT step_job_id, n FROM da_step_job_reports
      WHERE sent = 0 AND step_job_id NOT IN (
        SELECT o.step_job_id FROM da_step_job_ops o
        JOIN da_step_jobs j ON j.step_job_id = o.step_job_id
        WHERE o.state != 'ended'
          AND j.state NOT IN ('submitted', 'working', 'idle'))
      ORDER BY step_job_id, n`.map((r) => ({
      stepJobId: r.step_job_id,
      n: r.n
    }));
  }

  /** One job's reports not yet sent. */
  unsentOf(stepJobId: string): number[] {
    this.#ensure();
    return this.sql<{ n: number }>`SELECT n FROM da_step_job_reports
      WHERE step_job_id = ${stepJobId} AND sent = 0 ORDER BY n`.map((r) => r.n);
  }

  // --- the end of a task -----------------------------------------------------

  /** A task ended: its settle hook is owed. Recorded once, whatever repeats. */
  oweTaskHook(taskId: string, state: number): void {
    this.#ensure();
    this
      .sql`INSERT OR IGNORE INTO da_step_task_hooks (task_id, state, created_at)
      VALUES (${taskId}, ${state}, ${Date.now()})`;
  }

  /** Owed settle hooks whose task has no job with an operation live. */
  dueTaskHooks(): { taskId: string; state: number }[] {
    this.#ensure();
    return this.sql<{ task_id: string; state: number }>`
      SELECT task_id, state FROM da_step_task_hooks h
      WHERE NOT EXISTS (
        SELECT 1 FROM da_step_job_ops o
        JOIN da_step_jobs j ON j.step_job_id = o.step_job_id
        WHERE j.task_id = h.task_id AND o.state != 'ended')`.map((r) => ({
      taskId: r.task_id,
      state: r.state
    }));
  }

  taskHookRan(taskId: string): void {
    this.#ensure();
    this.sql`DELETE FROM da_step_task_hooks WHERE task_id = ${taskId}`;
  }

  // --- operations ----------------------------------------------------------

  /**
   * Record an operation before it is submitted, answering whether this call
   * wrote it. Submitted again, one already written is the same input, which
   * its session accepts once.
   */
  addOp(input: {
    operationId: string;
    stepJobId: string;
    contextId: string;
    kind: OpKind;
    text: string;
  }): boolean {
    this.#ensure();
    return (
      this.sql<{ operation_id: string }>`
        INSERT OR IGNORE INTO da_step_job_ops
          (operation_id, step_job_id, context_id, kind, text, state, created_at)
        VALUES (${input.operationId}, ${input.stepJobId}, ${input.contextId},
                ${input.kind}, ${input.text}, 'owed', ${Date.now()})
        RETURNING operation_id`.length > 0
    );
  }

  op(operationId: string): OpRow | null {
    this.#ensure();
    const row = this.sql<StoredOp>`
      SELECT * FROM da_step_job_ops WHERE operation_id = ${operationId}`[0];
    return row ? projectOp(row) : null;
  }

  /** Its session took it. */
  acceptedOp(operationId: string): void {
    this.#ensure();
    this.sql`UPDATE da_step_job_ops SET state = 'accepted'
      WHERE operation_id = ${operationId} AND state = 'owed'`;
  }

  /** Operations written and never taken: what a start submits again. */
  owedOps(): OpRow[] {
    this.#ensure();
    return this.sql<StoredOp>`
      SELECT * FROM da_step_job_ops WHERE state = 'owed'
      ORDER BY created_at`.map(projectOp);
  }

  /** A job's operations whose run has not ended. */
  liveOps(stepJobId: string): OpRow[] {
    this.#ensure();
    return this.sql<StoredOp>`
      SELECT * FROM da_step_job_ops
      WHERE step_job_id = ${stepJobId} AND state != 'ended'
      ORDER BY created_at`.map(projectOp);
  }

  /**
   * A run took the operation in, answering it, or `null` for one unknown here
   * or already taken. Numbered in the order runs took them, which is what
   * names a run's current task.
   */
  foldOp(operationId: string, runId: string): OpRow | null {
    this.#ensure();
    const order =
      (this.sql<{ n: number | null }>`
        SELECT MAX(fold_order) AS n FROM da_step_job_ops`[0]?.n ?? 0) + 1;
    const row = this.sql<StoredOp>`
      UPDATE da_step_job_ops
      SET state = 'folded', run_id = ${runId}, fold_order = ${order}
      WHERE operation_id = ${operationId} AND state IN ('owed', 'accepted')
      RETURNING *`[0];
    return row ? projectOp(row) : null;
  }

  /**
   * Its run ended, or it never reached one. Answers the operation, or `null`
   * if it had already ended.
   */
  endOp(operationId: string, runId: string | null): OpRow | null {
    this.#ensure();
    const row = this.sql<StoredOp>`
      UPDATE da_step_job_ops
      SET state = 'ended', run_id = COALESCE(${runId}, run_id)
      WHERE operation_id = ${operationId} AND state != 'ended'
      RETURNING *`[0];
    return row ? projectOp(row) : null;
  }

  /**
   * The operation a run took in last, of a job still open where there is one:
   * the task the run works for now, whose its questions and its words are.
   */
  currentOp(contextId: string, runId: string): OpRow | null {
    this.#ensure();
    const row = this.sql<StoredOp>`
      SELECT o.* FROM da_step_job_ops o
      JOIN da_step_jobs j ON j.step_job_id = o.step_job_id
      WHERE o.context_id = ${contextId} AND o.run_id = ${runId}
        AND o.fold_order IS NOT NULL
      ORDER BY j.state IN ('submitted', 'working', 'idle') DESC,
               o.fold_order DESC
      LIMIT 1`[0];
    return row ? projectOp(row) : null;
  }

  /**
   * Whether an open job other than `stepJobId` has an operation live in the
   * context: a run serving it is not this job's alone to stop.
   */
  sharesContext(contextId: string, stepJobId: string): boolean {
    this.#ensure();
    return (
      this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM da_step_job_ops o
        JOIN da_step_jobs j ON j.step_job_id = o.step_job_id
        WHERE o.context_id = ${contextId} AND o.step_job_id != ${stepJobId}
          AND o.state != 'ended'
          AND j.state IN ('submitted', 'working', 'idle')`[0]!.n > 0
    );
  }

  // --- contexts --------------------------------------------------------------

  /** Record the session a context runs in. Idempotent. */
  /** Every job with an operation not ended: work a session holds or is owed. */
  liveJobs(): string[] {
    this.#ensure();
    return this.sql<{ step_job_id: string }>`
      SELECT DISTINCT step_job_id FROM da_step_job_ops
      WHERE state != 'ended'`.map((r) => r.step_job_id);
  }

  /** Whether any context has had a session. */
  hasContexts(): boolean {
    this.#ensure();
    return this.sql`SELECT 1 FROM da_step_contexts LIMIT 1`.length > 0;
  }

  bindContext(contextId: string, session: string): void {
    this.#ensure();
    this.sql`INSERT OR IGNORE INTO da_step_contexts (context_id, session)
      VALUES (${contextId}, ${session})`;
  }

  /** The session a context runs in, once anything was handed to it. */
  sessionOf(contextId: string): string | null {
    this.#ensure();
    return (
      this.sql<{ session: string }>`
        SELECT session FROM da_step_contexts
        WHERE context_id = ${contextId}`[0]?.session ?? null
    );
  }

  /** The context a session runs, and the last event read from it. */
  contextOf(session: string): { contextId: string; cursor: number } | null {
    this.#ensure();
    const row = this.sql<{ context_id: string; cursor: number }>`
      SELECT context_id, cursor FROM da_step_contexts
      WHERE session = ${session}`[0];
    return row ? { contextId: row.context_id, cursor: row.cursor } : null;
  }

  /** The last event read from a context's session. */
  cursor(contextId: string): number {
    this.#ensure();
    return (
      this.sql<{ cursor: number }>`
        SELECT cursor FROM da_step_contexts
        WHERE context_id = ${contextId}`[0]?.cursor ?? 0
    );
  }

  /** Move a context's cursor to `seq`, never back. */
  advance(contextId: string, seq: number): void {
    this.#ensure();
    this.sql`UPDATE da_step_contexts SET cursor = ${seq}
      WHERE context_id = ${contextId} AND cursor < ${seq}`;
  }

  /** Contexts with an operation taken and not ended: what a start reads. */
  liveContexts(): string[] {
    this.#ensure();
    return this.sql<{ context_id: string }>`
      SELECT DISTINCT context_id FROM da_step_job_ops
      WHERE state IN ('accepted', 'folded')`.map((r) => r.context_id);
  }

  // --- cancels owed to the host ----------------------------------------------

  /**
   * A job whose run was stopped for another task: its own task is canceled
   * too, through the host, and this owes that until it held.
   */
  oweCancel(stepJobId: string): void {
    this.#ensure();
    this.sql`INSERT OR IGNORE INTO da_step_job_cancels (step_job_id, created_at)
      VALUES (${stepJobId}, ${Date.now()})`;
  }

  owedCancels(): string[] {
    this.#ensure();
    return this.sql<{ step_job_id: string }>`
      SELECT step_job_id FROM da_step_job_cancels`.map((r) => r.step_job_id);
  }

  cancelHeld(stepJobId: string): void {
    this.#ensure();
    this.sql`DELETE FROM da_step_job_cancels WHERE step_job_id = ${stepJobId}`;
  }

  // --- runs ------------------------------------------------------------------

  /** A run started in a context, at its `run-start` event. Idempotent. */
  runStarted(contextId: string, runId: string, seq: number): void {
    this.#ensure();
    this.sql`INSERT OR IGNORE INTO da_step_runs
      (context_id, run_id, start_seq, started_at)
      VALUES (${contextId}, ${runId}, ${seq}, ${Date.now()})`;
  }

  /**
   * Where a run started, and the context it ran in, or `null` once swept. Also
   * `null` for an id two contexts share, against the harness contract: a link
   * to it opens nothing rather than another context's run.
   */
  runOf(runId: string): { contextId: string; startSeq: number } | null {
    this.#ensure();
    const rows = this.sql<{ context_id: string; start_seq: number }>`
      SELECT context_id, start_seq FROM da_step_runs
      WHERE run_id = ${runId} LIMIT 2`;
    const row = rows.length === 1 ? rows[0]! : null;
    return row ? { contextId: row.context_id, startSeq: row.start_seq } : null;
  }

  /**
   * Claim the run's transcript link at its note `seq`, once: where the run
   * starts, or `null` for a run already linked. A run whose start was never
   * read here starts at this note; a link already posted for it went under the
   * same key, which the gate drops.
   */
  claimLink(
    contextId: string,
    runId: string,
    seq: number
  ): { startSeq: number; startedAt: number } | null {
    this.runStarted(contextId, runId, seq);
    const row = this.sql<{ start_seq: number; started_at: number }>`
      UPDATE da_step_runs SET linked = 1
      WHERE context_id = ${contextId} AND run_id = ${runId} AND linked = 0
      RETURNING start_seq, started_at`[0];
    return row ? { startSeq: row.start_seq, startedAt: row.started_at } : null;
  }

  // --- retention -----------------------------------------------------------

  /** Delete settled jobs older than `before` (epoch ms), and all they owned. */
  sweep(before: number): void {
    this.#ensure();
    this.sql`DELETE FROM da_step_jobs
      WHERE created_at < ${before}
        AND state NOT IN ('submitted', 'working', 'idle')`;
    this.sql`DELETE FROM da_step_job_reports
      WHERE step_job_id NOT IN (SELECT step_job_id FROM da_step_jobs)`;
    this.sql`DELETE FROM da_step_job_requests
      WHERE step_job_id NOT IN (SELECT step_job_id FROM da_step_jobs)`;
    this.sql`DELETE FROM da_step_job_joins
      WHERE step_job_id NOT IN (SELECT step_job_id FROM da_step_jobs)`;
    this.sql`DELETE FROM da_step_job_ops
      WHERE step_job_id NOT IN (SELECT step_job_id FROM da_step_jobs)`;
    this.sql`DELETE FROM da_step_job_cancels
      WHERE step_job_id NOT IN (SELECT step_job_id FROM da_step_jobs)`;
    this.sql`DELETE FROM da_step_task_hooks WHERE created_at < ${before}`;
    this.sql`DELETE FROM da_step_runs WHERE started_at < ${before}`;
  }
}

function projectJob(row: StoredJob): JobRow {
  return {
    stepJobId: row.step_job_id,
    taskId: row.task_id,
    contextId: row.context_id,
    state: row.state,
    job: row.job_json ? (JSON.parse(row.job_json) as StepJob) : null
  };
}

function projectOp(row: StoredOp): OpRow {
  return {
    operationId: row.operation_id,
    stepJobId: row.step_job_id,
    contextId: row.context_id,
    kind: row.kind as OpKind,
    text: row.text,
    state: row.state as OpState,
    runId: row.run_id
  };
}
