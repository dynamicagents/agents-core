import type {
  HarnessAddress,
  HarnessAsk,
  HarnessEvent,
  OperationResult,
  RunAsk
} from "../contract/harness.js";
import {
  applySteps,
  sqlOf,
  type Sql,
  type TableStep
} from "../storage/index.js";

/**
 * A harness session's ledger, on the session object's own SQLite: the
 * operations it accepted, the runs they landed in, the work that keeps a run
 * open across turns, and the numbered events that report all of it. Every
 * harness session keeps it, through `/harness`.
 *
 * These rules hold it together:
 *
 *  - **One run at a time.** A run is `running`, then `ending` while what it
 *    started is stopped, then `ended`. An operation that arrives while a run is
 *    ending waits in a `queued` run, which starts once that one has ended.
 *  - **An input steers.** An operation accepted into a running run waits in its
 *    inbox until the harness takes it in: at the run's next turn, or into the
 *    turn that is open, where the harness can steer one mid-turn.
 *  - **Every transition writes its event in the same write.** Events are
 *    numbered from 1 without gaps, and nothing about a run is reported any
 *    other way.
 *  - **A run ends idle, and only once its work has stopped.** `done` is a turn
 *    ending with an empty inbox and no detached run open; any other end stops
 *    the run's work first, so whatever its operations' owner starts next does
 *    not run beside it.
 *  - **An ask waits for the turn's closing words**, {@link ASK_HOLD_MS} at most,
 *    so that a question a turn ends on reads below them. See
 *    {@link SessionRuns.ask}.
 */

/**
 * The longest an ask waits for its turn to end. A model always writes once more
 * after it asks: in the runs measured, its turn ended within 14 seconds when
 * those were its closing words. Past this, the turn is at work on something
 * else, and the question goes out while it is.
 */
export const ASK_HOLD_MS = 20_000;

export type RunState = "queued" | "running" | "ending" | "ended";

export interface SessionRun {
  runId: string;
  state: RunState;
  /** The turns submitted so far; the latest is the one that may be open. */
  turns: number;
  turnOpen: boolean;
  reportTo: HarnessAddress;
  /** Recorded when the run starts ending, and reported when it has. */
  outcome: OperationResult | null;
}

export type OpState = "queued" | "folded" | "ended" | "withdrawn";

export interface SessionOp {
  operationId: string;
  runId: string;
  text: string;
  metadata: Record<string, unknown>;
  /** A detached run's result, which no caller submitted: never reported. */
  internal: boolean;
  /** The turn that took it in. */
  turn: number | null;
  state: OpState;
}

export type WorkKind = "awaited" | "detached";

export interface WorkRow {
  workId: string;
  runId: string;
  /** The A2A task the run was dispatched for. */
  taskId: string;
  kind: WorkKind;
  /** What the work is, such as a sub-agent's class. */
  name: string;
  /** What the spec's `prepare` returned, for its `settle`. */
  runtime: Record<string, unknown> | undefined;
  open: boolean;
  settled: boolean;
}

/** What a turn's end means for its run. */
export type TurnEnd =
  /** The inbox holds input: the next turn takes it. */
  | "next"
  /** A detached run is still open: its result is the next turn. */
  | "wait"
  /** The run ended `done`. */
  | "done";

type EventBody = HarnessEvent extends infer E
  ? E extends HarnessEvent
    ? Omit<E, "seq">
    : never
  : never;

interface StoredRun {
  run_id: string;
  state: string;
  turns: number;
  turn_open: number;
  report_to_json: string;
  outcome_json: string | null;
}

interface StoredOp {
  operation_id: string;
  run_id: string;
  text: string;
  metadata_json: string;
  internal: number;
  turn: number | null;
  state: string;
}

interface StoredAsk {
  ask_id: string;
  run_id: string;
  operation_id: string | null;
  ask_json: string;
}

interface StoredWork {
  work_id: string;
  run_id: string;
  task_id: string;
  kind: string;
  name: string;
  runtime_json: string | null;
  open: number;
  settled: number;
}

const STEPS: readonly TableStep[] = [
  (sql) => {
    sql`CREATE TABLE IF NOT EXISTS da_harness_runs (
      run_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      turns INTEGER NOT NULL DEFAULT 0,
      turn_open INTEGER NOT NULL DEFAULT 0,
      report_to_json TEXT NOT NULL,
      outcome_json TEXT,
      created_at INTEGER NOT NULL,
      ended_at INTEGER
    )`;
    sql`CREATE TABLE IF NOT EXISTS da_harness_ops (
      operation_id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL UNIQUE,
      run_id TEXT NOT NULL,
      text TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      internal INTEGER NOT NULL DEFAULT 0,
      turn INTEGER,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;
    sql`CREATE INDEX IF NOT EXISTS da_harness_ops_run
      ON da_harness_ops (run_id, state)`;
    sql`CREATE TABLE IF NOT EXISTS da_harness_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      key TEXT UNIQUE,
      event_json TEXT NOT NULL,
      report_to_json TEXT NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`;
    sql`CREATE TABLE IF NOT EXISTS da_harness_work (
      work_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      runtime_json TEXT,
      open INTEGER NOT NULL DEFAULT 1,
      settled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )`;
    sql`CREATE INDEX IF NOT EXISTS da_harness_work_run
      ON da_harness_work (run_id, open)`;
    // Aborted before they arrived: an abort can overtake its submit.
    sql`CREATE TABLE IF NOT EXISTS da_harness_refused (
      operation_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    )`;
  },
  (sql) => {
    // What runs asked, each `held` until it goes out, and the operation its
    // run had taken in last by then.
    sql`CREATE TABLE IF NOT EXISTS da_harness_asks (
      seq INTEGER PRIMARY KEY,
      ask_id TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL,
      operation_id TEXT,
      ask_json TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      held INTEGER NOT NULL DEFAULT 1
    )`;
  }
];

export class SessionRuns {
  private readonly sql: Sql;

  constructor(private readonly storage: DurableObjectStorage) {
    applySteps(storage, "da_harness_runs", STEPS);
    this.sql = sqlOf(storage);
  }

  // --- runs ------------------------------------------------------------------

  run(runId: string): SessionRun | null {
    const row = this.sql<StoredRun>`
      SELECT * FROM da_harness_runs WHERE run_id = ${runId}`[0];
    return row ? projectRun(row) : null;
  }

  /** The run that is running or ending, if any: the session is busy. */
  busy(): SessionRun | null {
    const row = this.sql<StoredRun>`
      SELECT * FROM da_harness_runs WHERE state IN ('running', 'ending')`[0];
    return row ? projectRun(row) : null;
  }

  /** Whether the run takes turns: running, and not ending. */
  isRunning(runId: string): boolean {
    return this.run(runId)?.state === "running";
  }

  /** Running runs whose latest turn is open: what a start submits again. */
  openTurns(): { runId: string; turn: number }[] {
    return this.sql<{ run_id: string; turns: number }>`
      SELECT run_id, turns FROM da_harness_runs
      WHERE state = 'running' AND turn_open = 1`.map((r) => ({
      runId: r.run_id,
      turn: r.turns
    }));
  }

  /**
   * Running runs with no turn open and input waiting: a turn ended, or a
   * result landed, and the next turn was never taken. What a start advances.
   */
  stalled(): string[] {
    return this.sql<{ run_id: string }>`
      SELECT r.run_id FROM da_harness_runs r
      WHERE r.state = 'running' AND r.turn_open = 0
        AND EXISTS (SELECT 1 FROM da_harness_ops o
                    WHERE o.run_id = r.run_id AND o.state = 'queued')`.map(
      (r) => r.run_id
    );
  }

  /** Runs whose work is still being stopped. */
  ending(): string[] {
    return this.sql<{ run_id: string }>`
      SELECT run_id FROM da_harness_runs WHERE state = 'ending'`.map(
      (r) => r.run_id
    );
  }

  /**
   * Accept an operation, answering the run it landed in, or `null` for an id
   * already accepted. An idle session starts a run with it; a running one
   * takes it into its inbox; one whose run is ending holds it for the next.
   */
  accept(input: {
    operationId: string;
    text: string;
    metadata: Record<string, unknown>;
    reportTo: HarnessAddress;
  }): string | null {
    return this.storage.transactionSync(() => {
      if (this.op(input.operationId) || this.#refused(input.operationId)) {
        return null;
      }
      const busy = this.busy();
      let runId: string;
      if (!busy) {
        runId = this.#newRun("running", input.reportTo);
      } else if (busy.state === "running") {
        runId = busy.runId;
      } else {
        runId =
          this.sql<{ run_id: string }>`
            SELECT run_id FROM da_harness_runs WHERE state = 'queued'`[0]
            ?.run_id ?? this.#newRun("queued", input.reportTo);
      }
      this.#addOp({ ...input, runId, internal: false });
      return runId;
    });
  }

  /**
   * Refuse an operation not received yet, so the submit an abort overtook is
   * not accepted when it lands. One already received is the abort's to stop.
   */
  refuse(operationId: string): void {
    this.storage.transactionSync(() => {
      if (this.op(operationId)) return;
      this.sql`INSERT OR IGNORE INTO da_harness_refused
        VALUES (${operationId}, ${Date.now()})`;
    });
  }

  #refused(operationId: string): boolean {
    return (
      this.sql`SELECT 1 FROM da_harness_refused
        WHERE operation_id = ${operationId}`.length > 0
    );
  }

  /**
   * A new run. Its id is random, not its order: the sweep deletes ended runs,
   * and a reused id would name an old run's events and its turns' submission
   * keys.
   */
  #newRun(state: RunState, reportTo: HarnessAddress): string {
    const runId = `run:${crypto.randomUUID()}`;
    this.sql`INSERT INTO da_harness_runs
      (run_id, state, report_to_json, created_at)
      VALUES (${runId}, ${state}, ${JSON.stringify(reportTo)}, ${Date.now()})`;
    return runId;
  }

  #addOp(input: {
    operationId: string;
    runId: string;
    text: string;
    metadata: Record<string, unknown>;
    internal: boolean;
  }): void {
    const seq =
      (this.sql<{ seq: number | null }>`
        SELECT MAX(seq) AS seq FROM da_harness_ops`[0]?.seq ?? 0) + 1;
    this.sql`INSERT INTO da_harness_ops
      (operation_id, seq, run_id, text, metadata_json, internal, state,
       created_at)
      VALUES (${input.operationId}, ${seq}, ${input.runId}, ${input.text},
              ${JSON.stringify(input.metadata)}, ${input.internal ? 1 : 0},
              'queued', ${Date.now()})`;
  }

  /**
   * Start the queued run once nothing is busy, answering its id, or `null`
   * when there is none to start.
   */
  startQueued(): string | null {
    return this.storage.transactionSync(() => {
      if (this.busy()) return null;
      return (
        this.sql<{ run_id: string }>`
          UPDATE da_harness_runs SET state = 'running'
          WHERE state = 'queued' RETURNING run_id`[0]?.run_id ?? null
      );
    });
  }

  /**
   * Take the inbox into the run's next turn, answering the turn and what it
   * takes in, in arrival order, or `null` when the run takes no turn now:
   * not running, a turn already open, or nothing waiting. The first turn
   * reports the run's start; each later one, the operations it folds in.
   *
   * `only` narrows it to those operations, for a harness that starts a turn
   * with the input it was handed and leaves the rest waiting.
   */
  takeTurn(
    runId: string,
    only?: readonly string[]
  ): { turn: number; ops: SessionOp[] } | null {
    return this.storage.transactionSync(() => {
      const run = this.run(runId);
      if (!run || run.state !== "running" || run.turnOpen) return null;
      const queued = this.#queued(runId).filter(
        (op) => !only || only.includes(op.operationId)
      );
      if (queued.length === 0) return null;
      const turn = run.turns + 1;
      this.sql`UPDATE da_harness_runs SET turns = ${turn}, turn_open = 1
        WHERE run_id = ${runId}`;
      for (const op of queued) {
        this.sql`UPDATE da_harness_ops SET state = 'folded', turn = ${turn}
          WHERE operation_id = ${op.operationId}`;
      }
      const external = queued.filter((op) => !op.internal);
      if (turn === 1) {
        this.#event(run, {
          type: "run-start",
          runId,
          operations: external.map((op) => op.operationId)
        });
      } else {
        for (const op of external) {
          this.#event(run, {
            type: "fold",
            runId,
            operationId: op.operationId
          });
        }
      }
      return { turn, ops: this.turnOps(runId, turn) };
    });
  }

  /**
   * Take one waiting operation into the turn that is open, reporting it as a
   * `fold`: a harness that hands input to a turn already running. `false` when
   * no turn is open, or the operation is not waiting in this run.
   */
  foldIn(runId: string, operationId: string): boolean {
    return this.storage.transactionSync(() => {
      const run = this.run(runId);
      if (!run || run.state !== "running" || !run.turnOpen) return false;
      const op = this.op(operationId);
      if (op?.runId !== runId || op.state !== "queued") return false;
      this.sql`UPDATE da_harness_ops SET state = 'folded', turn = ${run.turns}
        WHERE operation_id = ${operationId}`;
      if (!op.internal) {
        this.#event(run, { type: "fold", runId, operationId });
      }
      return true;
    });
  }

  /** What one turn took in, in arrival order: a turn submitted again is the same. */
  turnOps(runId: string, turn: number): SessionOp[] {
    return this.sql<StoredOp>`
      SELECT * FROM da_harness_ops
      WHERE run_id = ${runId} AND turn = ${turn}
      ORDER BY seq`.map(projectOp);
  }

  /**
   * A turn of a running run ended: what comes next. The run ends `done` here,
   * in the same write, when nothing is left for it, on `reply`. A turn that is
   * not the last says `reply` now, as `text`. What the turn asked goes out
   * after its reply: as `ask` events here, or on the run's end. `null` for a
   * turn that is not the run's open one: a status heard twice, or a run that
   * has ended.
   */
  endTurn(runId: string, turn: number, reply: string): TurnEnd | null {
    return this.storage.transactionSync(() => {
      const run = this.run(runId);
      if (
        !run ||
        run.state !== "running" ||
        run.turns !== turn ||
        !run.turnOpen
      ) {
        return null;
      }
      this.sql`UPDATE da_harness_runs SET turn_open = 0
        WHERE run_id = ${runId}`;
      const next: TurnEnd =
        this.#queued(runId).length > 0
          ? "next"
          : this.openDetached(runId) > 0
            ? "wait"
            : "done";
      if (next === "done") {
        this.#end(run, { status: "done", text: reply });
      } else {
        if (reply) this.#event(run, { type: "text", runId, text: reply });
        for (const asked of this.#takeHeld(runId)) this.#asked(run, asked);
      }
      return next;
    });
  }

  /**
   * Start ending a run that is not done: no turn starts for it from here, and
   * its outcome is recorded for the event its end owes once its work stopped.
   * Answers whether this call flipped it. A queued run ends at once, having
   * nothing to stop.
   */
  beginEnd(runId: string, outcome: OperationResult): boolean {
    return this.storage.transactionSync(() => {
      const run = this.run(runId);
      if (!run) return false;
      if (run.state === "queued") {
        this.#end(run, outcome);
        return true;
      }
      const flipped = this.sql<{ run_id: string }>`
        UPDATE da_harness_runs
        SET state = 'ending', turn_open = 0,
            outcome_json = ${JSON.stringify(outcome)}
        WHERE run_id = ${runId} AND state = 'running'
        RETURNING run_id`;
      return flipped.length > 0;
    });
  }

  /** An ending run's work has stopped: it ends, reporting its outcome. */
  finishEnd(runId: string): boolean {
    return this.storage.transactionSync(() => {
      const run = this.run(runId);
      if (!run || run.state !== "ending" || !run.outcome) return false;
      this.#end(run, run.outcome);
      return true;
    });
  }

  /**
   * A run that did not end `done` asks nothing it still held: nobody would read
   * the answer. Forgotten rather than marked, so {@link asked} says it never was.
   */
  #end(run: SessionRun, outcome: OperationResult): void {
    const asks = outcome.status === "done" ? this.#takeHeld(run.runId) : [];
    this.sql`DELETE FROM da_harness_asks
      WHERE run_id = ${run.runId} AND held = 1`;
    const ops = this.sql<StoredOp>`
      SELECT * FROM da_harness_ops
      WHERE run_id = ${run.runId} AND state IN ('queued', 'folded')
      ORDER BY seq`.map(projectOp);
    this.sql`UPDATE da_harness_runs
      SET state = 'ended', turn_open = 0,
          outcome_json = ${JSON.stringify(outcome)}, ended_at = ${Date.now()}
      WHERE run_id = ${run.runId}`;
    this.sql`UPDATE da_harness_ops SET state = 'withdrawn'
      WHERE run_id = ${run.runId} AND state = 'queued'`;
    this.sql`UPDATE da_harness_ops SET state = 'ended'
      WHERE run_id = ${run.runId} AND state = 'folded'`;
    const external = ops.filter((op) => !op.internal);
    this.#event(run, {
      type: "run-end",
      runId: run.runId,
      operations: external
        .filter((op) => op.state === "folded")
        .map((op) => op.operationId),
      withdrawn: external
        .filter((op) => op.state === "queued")
        .map((op) => op.operationId),
      outcome,
      ...(asks.length > 0 ? { asks } : {})
    });
  }

  // --- operations ------------------------------------------------------------

  op(operationId: string): SessionOp | null {
    const row = this.sql<StoredOp>`
      SELECT * FROM da_harness_ops WHERE operation_id = ${operationId}`[0];
    return row ? projectOp(row) : null;
  }

  /**
   * What waits in the run's inbox, in arrival order: what a harness that hands
   * each input to its loop as it arrives delivers, and delivers again after a
   * failure.
   */
  queued(runId: string): SessionOp[] {
    return this.#queued(runId);
  }

  #queued(runId: string): SessionOp[] {
    return this.sql<StoredOp>`
      SELECT * FROM da_harness_ops
      WHERE run_id = ${runId} AND state = 'queued'
      ORDER BY seq`.map(projectOp);
  }

  /** Whether input waits for the run's next turn: what ends a turn early. */
  hasQueued(runId: string): boolean {
    return this.#queued(runId).length > 0;
  }

  /**
   * The metadata of the latest operation a caller submitted, in arrival
   * order: the run's current task, and what its next turn is stamped with.
   * Taken in or still waiting, since the next turn takes both.
   */
  latestMetadata(runId?: string): Record<string, unknown> | undefined {
    const row = (
      runId === undefined
        ? this.sql<{ metadata_json: string }>`
            SELECT metadata_json FROM da_harness_ops WHERE internal = 0
            ORDER BY seq DESC LIMIT 1`
        : this.sql<{ metadata_json: string }>`
            SELECT metadata_json FROM da_harness_ops
            WHERE internal = 0 AND run_id = ${runId}
            ORDER BY seq DESC LIMIT 1`
    )[0];
    return row
      ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
      : undefined;
  }

  // --- work ------------------------------------------------------------------

  /**
   * Record work for a run. Written **before** what it records is started: a
   * crash between the two leaves an open row that keeps the run waiting until
   * it is stopped, while the other order leaves a run nothing waits for and a
   * session that goes idle early.
   */
  addWork(input: {
    workId: string;
    runId: string;
    taskId: string;
    kind: WorkKind;
    name: string;
    runtime?: Record<string, unknown>;
  }): void {
    this.sql`INSERT OR IGNORE INTO da_harness_work
      (work_id, run_id, task_id, kind, name, runtime_json, open, created_at)
      VALUES (${input.workId}, ${input.runId}, ${input.taskId}, ${input.kind},
              ${input.name},
              ${input.runtime ? JSON.stringify(input.runtime) : null}, 1,
              ${Date.now()})`;
  }

  work(workId: string): WorkRow | null {
    const row = this.sql<StoredWork>`
      SELECT * FROM da_harness_work WHERE work_id = ${workId}`[0];
    return row ? projectWork(row) : null;
  }

  /** Every row of a run, closed ones included, oldest first. */
  workRows(runId: string): WorkRow[] {
    return this.sql<StoredWork>`
      SELECT * FROM da_harness_work WHERE run_id = ${runId}
      ORDER BY created_at ASC`.map(projectWork);
  }

  /** Every open row of a run, awaited runs included: what an end stops. */
  openWorkRows(runId: string): WorkRow[] {
    return this.sql<StoredWork>`
      SELECT * FROM da_harness_work
      WHERE run_id = ${runId} AND open = 1`.map(projectWork);
  }

  /** The detached runs still open for a run: what keeps it from going idle. */
  openDetached(runId: string): number {
    return (
      this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM da_harness_work
        WHERE run_id = ${runId} AND kind = 'detached' AND open = 1`[0]?.n ?? 0
    );
  }

  /**
   * Close one work row, answering whether **this** call closed it. Detached
   * delivery is at-least-once, so the answer is what makes a result land once.
   */
  closeWork(workId: string): boolean {
    return (
      this.sql<{ work_id: string }>`
        UPDATE da_harness_work SET open = 0
        WHERE work_id = ${workId} AND open = 1 RETURNING work_id`.length > 0
    );
  }

  /**
   * Close a detached run's row and queue its result as the run's input, in one
   * write, answering whether **this** call did. A run that is not running any
   * more takes nothing: its end stopped the work.
   */
  landResult(workId: string, message: { id: string; text: string }): boolean {
    return this.storage.transactionSync(() => {
      const work = this.work(workId);
      if (!work || !this.isRunning(work.runId)) return false;
      if (!this.closeWork(workId)) return false;
      this.#addOp({
        operationId: message.id,
        runId: work.runId,
        text: message.text,
        metadata: this.latestMetadata(work.runId) ?? {},
        internal: true
      });
      return true;
    });
  }

  /**
   * Claim a run's `settle`, answering whether **this** call claimed it. The
   * finish hook fires again for a soft interruption followed by the real
   * result, and again on a redelivery; a resource is released once.
   */
  claimSettle(workId: string): boolean {
    return (
      this.sql<{ work_id: string }>`
        UPDATE da_harness_work SET settled = 1
        WHERE work_id = ${workId} AND settled = 0 RETURNING work_id`.length > 0
    );
  }

  // --- events ----------------------------------------------------------------

  /**
   * Record an event, once per `key`. The key is looked up first: an ignored
   * insert would still spend an AUTOINCREMENT number, a gap in the sequence.
   */
  #event(run: SessionRun, body: EventBody, key?: string): number | null {
    if (
      key !== undefined &&
      this.sql`SELECT 1 FROM da_harness_events WHERE key = ${key}`.length > 0
    ) {
      return null;
    }
    const rows = this.sql<{ seq: number }>`
      INSERT INTO da_harness_events
        (run_id, key, event_json, report_to_json, created_at)
      VALUES (${run.runId}, ${key ?? null}, ${JSON.stringify(body)},
              ${JSON.stringify(run.reportTo)}, ${Date.now()})
      RETURNING seq`;
    return rows[0]?.seq ?? null;
  }

  /**
   * Something the run said, for the person. `key` is a note's own, so a note
   * replayed is one line.
   */
  text(runId: string, text: string, key?: string): void {
    this.storage.transactionSync(() => {
      const run = this.run(runId);
      if (!run) return;
      this.#event(run, {
        type: "text",
        runId,
        text,
        ...(key !== undefined ? { key } : {})
      });
    });
  }

  /**
   * A note for the run's transcript, once per its `key`: a note replayed is
   * one note. Recorded only once the run has started.
   */
  note(
    runId: string,
    note: Omit<
      Extract<HarnessEvent, { type: "note" }>,
      "seq" | "type" | "runId"
    >
  ): void {
    this.storage.transactionSync(() => {
      const run = this.run(runId);
      // A note is of a turn, so it follows the run's start, which its
      // transcript is read from.
      if (!run || run.turns === 0) return;
      this.#event(run, { type: "note", runId, ...note }, `note:${note.key}`);
    });
  }

  /**
   * What a running run asked, once per `askId`: the call that asked is settled
   * again after an eviction, and asks nothing twice. Answers whether this call
   * recorded it.
   *
   * Recorded now, and held: it goes out when its turn ends, below what the turn
   * ended on, or once {@link ASK_HOLD_MS} passed with the turn still going. The
   * model is not held with it. It is the ledger that waits, rather than the
   * harness, so the order is the same whichever asks: what follows an ask comes
   * from each CLI by another way than the ask does, and a turn's end is the one
   * thing every harness reports in order.
   */
  ask(runId: string, askId: string, ask: HarnessAsk): boolean {
    return this.storage.transactionSync(() => {
      if (!this.isRunning(runId) || this.asked(askId)) return false;
      const latest = this.sql<{ operation_id: string }>`
        SELECT operation_id FROM da_harness_ops
        WHERE run_id = ${runId} AND internal = 0 AND state = 'folded'
        ORDER BY turn DESC, seq DESC LIMIT 1`[0];
      this.sql`INSERT INTO da_harness_asks
        (ask_id, run_id, operation_id, ask_json, due_at)
        VALUES (${askId}, ${runId}, ${latest?.operation_id ?? null},
                ${JSON.stringify(ask)}, ${Date.now() + ASK_HOLD_MS})`;
      return true;
    });
  }

  /**
   * Whether an ask was recorded, held or not: what an interrupted `ask_user` is
   * settled as. The events answer for one recorded before asks were held.
   */
  asked(askId: string): boolean {
    return (
      this.sql`
        SELECT 1 FROM da_harness_asks WHERE ask_id = ${askId}
        UNION ALL
        SELECT 1 FROM da_harness_events WHERE key = ${`ask:${askId}`}`.length >
      0
    );
  }

  /**
   * When the next held ask is due, or `null` with none held: when the session
   * owes a push whatever else happens, which is what sends it
   * (`pushSessionEvents`).
   */
  heldUntil(): number | null {
    return (
      this.sql<{ due_at: number | null }>`
        SELECT MIN(a.due_at) AS due_at FROM da_harness_asks a
        JOIN da_harness_runs r ON r.run_id = a.run_id
        WHERE a.held = 1 AND r.state = 'running'`[0]?.due_at ?? null
    );
  }

  /** Report the held asks due by `now`, whose turns are still going. */
  releaseDue(now: number): void {
    this.storage.transactionSync(() => {
      const run = this.busy();
      if (run?.state !== "running") return;
      for (const asked of this.#takeHeld(run.runId, now)) {
        this.#asked(run, asked);
      }
    });
  }

  /** The run's held asks due by `by`, or all of them, in order: held no more. */
  #takeHeld(runId: string, by = Number.MAX_SAFE_INTEGER): RunAsk[] {
    const held = this.sql<StoredAsk>`
      SELECT ask_id, run_id, operation_id, ask_json FROM da_harness_asks
      WHERE run_id = ${runId} AND held = 1 AND due_at <= ${by}
      ORDER BY seq`;
    for (const { ask_id } of held) {
      this.sql`UPDATE da_harness_asks SET held = 0 WHERE ask_id = ${ask_id}`;
    }
    return held.map((row) => ({
      askId: row.ask_id,
      ask: JSON.parse(row.ask_json) as HarnessAsk,
      ...(row.operation_id !== null ? { operationId: row.operation_id } : {})
    }));
  }

  #asked(run: SessionRun, asked: RunAsk): void {
    this.#event(
      run,
      { type: "ask", runId: run.runId, ...asked },
      `ask:${asked.askId}`
    );
  }

  events(after: number, limit: number): HarnessEvent[] {
    return this.sql<{ seq: number; event_json: string }>`
      SELECT seq, event_json FROM da_harness_events
      WHERE seq > ${after} ORDER BY seq LIMIT ${limit}`.map(projectEvent);
  }

  /**
   * The oldest unsent events, with where each goes. A note goes without its
   * card, as {@link file://../contract/harness.ts HarnessEventSink} says.
   */
  unsent(limit: number): { reportTo: HarnessAddress; event: HarnessEvent }[] {
    return this.sql<{
      seq: number;
      event_json: string;
      report_to_json: string;
    }>`
      SELECT seq, event_json, report_to_json FROM da_harness_events
      WHERE sent = 0 ORDER BY seq LIMIT ${limit}`.map((r) => ({
      reportTo: JSON.parse(r.report_to_json) as HarnessAddress,
      event: withoutDetail(projectEvent(r))
    }));
  }

  markSent(seqs: number[]): void {
    for (const seq of seqs) {
      this.sql`UPDATE da_harness_events SET sent = 1 WHERE seq = ${seq}`;
    }
  }

  // --- retention -------------------------------------------------------------

  /**
   * Delete ended runs older than `before` (epoch ms), with their operations,
   * asks and closed work, and events already sent.
   */
  sweep(before: number): void {
    this.sql`DELETE FROM da_harness_runs
      WHERE state = 'ended' AND ended_at < ${before}`;
    this.sql`DELETE FROM da_harness_ops
      WHERE run_id NOT IN (SELECT run_id FROM da_harness_runs)`;
    this.sql`DELETE FROM da_harness_asks
      WHERE run_id NOT IN (SELECT run_id FROM da_harness_runs)`;
    this.sql`DELETE FROM da_harness_work
      WHERE open = 0 AND created_at < ${before}
        AND run_id NOT IN (SELECT run_id FROM da_harness_runs)`;
    this.sql`DELETE FROM da_harness_events
      WHERE sent = 1 AND created_at < ${before}`;
    this.sql`DELETE FROM da_harness_refused WHERE created_at < ${before}`;
  }
}

function withoutDetail(event: HarnessEvent): HarnessEvent {
  if (event.type !== "note" || !event.detail) return event;
  const { detail: _, ...rest } = event;
  return rest;
}

function projectRun(row: StoredRun): SessionRun {
  return {
    runId: row.run_id,
    state: row.state as RunState,
    turns: row.turns,
    turnOpen: row.turn_open === 1,
    reportTo: JSON.parse(row.report_to_json) as HarnessAddress,
    outcome: row.outcome_json
      ? (JSON.parse(row.outcome_json) as OperationResult)
      : null
  };
}

function projectOp(row: StoredOp): SessionOp {
  return {
    operationId: row.operation_id,
    runId: row.run_id,
    text: row.text,
    metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    internal: row.internal === 1,
    turn: row.turn,
    state: row.state as OpState
  };
}

function projectWork(row: StoredWork): WorkRow {
  return {
    workId: row.work_id,
    runId: row.run_id,
    taskId: row.task_id,
    kind: row.kind as WorkKind,
    name: row.name,
    runtime: row.runtime_json
      ? (JSON.parse(row.runtime_json) as Record<string, unknown>)
      : undefined,
    open: row.open === 1,
    settled: row.settled === 1
  };
}

function projectEvent(row: { seq: number; event_json: string }): HarnessEvent {
  return { ...(JSON.parse(row.event_json) as EventBody), seq: row.seq };
}
