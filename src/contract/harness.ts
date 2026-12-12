/**
 * The harness contract: what a step agent asks of the loop that runs one
 * context's work, whichever loop that is. Core's `think` harness implements it
 * in `/agent`; a CLI harness implements it in a plugin.
 *
 * Named after the agents SDK's `AgentHarness` (`agents/experimental/channels`),
 * whose own Think harness refuses a steer and whose CLI adapters cannot take one.
 *
 * **Settlement is only events.** A session numbers them from 1, writes each in
 * the same write as the change it records, pushes them to the `reportTo` of
 * the operation that started the run, and serves them again from
 * `events({ after })`. A lost push costs a pull, never a run. Nothing here is a
 * callback or a blocking wait: a session lives in an object of its own, and an
 * RPC held open across a run does not survive an eviction.
 *
 * **A run** is the span from a session going busy to it going idle. Every
 * operation a busy session accepts with `steer` belongs to the running run,
 * and every operation of a run ends with that run's outcome.
 */

/** A Durable Object a session reports to: an env binding and a name in it. */
export interface HarnessAddress {
  binding: string;
  name: string;
}

/** One input. Text only: a part kind a harness cannot take is never sent. */
export interface HarnessInput {
  parts: { type: "text"; text: string }[];
  /**
   * Opaque to the contract. An implementation says which keys it reads; core's
   * `think` harness reads those in `SessionTurnMetadata` (`/agent`).
   */
  metadata?: Record<string, unknown>;
}

/**
 * What a busy session does with an input: fold it into the running run
 * (`steer`, the default), or start the next run with it once this one ends
 * (`followUp`).
 */
export type WhenBusy = "steer" | "followUp";

export interface SubmitOptions {
  /** Idempotent on it: a second submit under one id accepts nothing. */
  operationId: string;
  whenBusy?: WhenBusy;
  /** Where the session pushes the events of the run this input lands in. */
  reportTo: HarnessAddress;
}

export interface Receipt {
  operationId: string;
  /** The session's own name. */
  session: string;
  /** `false` for an operation id already accepted. */
  accepted: boolean;
}

/** How a run ended, for every operation in it. */
export type OperationResult =
  /** The run went idle. `text` is what it ended on. */
  | { status: "done"; text: string }
  /** The run ended without an answer: `"aborted"` when it was stopped. */
  | { status: "unanswered"; reason: string };

/** The `reason` of a run that was stopped. */
export const RUN_ABORTED = "aborted";

/** One question of an `ask`, as `ask_user` takes it. */
export interface HarnessQuestion {
  question: string;
  header?: string;
  options?: { label: string; description?: string; example?: string }[];
  multiple?: boolean;
  /** An approval of the artifact with this id. */
  artifact?: string;
}

/** What a run asked the person, as `ask_user` takes it. */
export interface HarnessAsk {
  prompt?: string;
  questions: HarnessQuestion[];
}

/** Everything a session reports, numbered from 1 without gaps. */
export type HarnessEvent = { seq: number } &
  /** The session went busy with these operations. */
  (
    | { type: "run-start"; runId: string; operations: string[] }
    /** An operation joined the running run. */
    | { type: "fold"; runId: string; operationId: string }
    /** Something the run said, for the person, keyed so a repeat is one line. */
    | { type: "text"; runId: string; text: string; key: string }
    /** The run asked the person something. `askId` is unique in the session. */
    | { type: "ask"; runId: string; askId: string; ask: HarnessAsk }
    /**
     * The run ended. `operations` it took in end with `outcome`; `withdrawn` ones
     * were accepted into it and never reached the model.
     */
    | {
        type: "run-end";
        runId: string;
        operations: string[];
        withdrawn: string[];
        outcome: OperationResult;
      }
  );

/** One context's session. */
export interface HarnessSession {
  /**
   * The session's name, unique under its `reportTo`: what its events are pushed
   * under, and what a {@link Receipt} names.
   */
  readonly name: string;
  submit(input: HarnessInput, options: SubmitOptions): Promise<Receipt>;
  /**
   * Stop the run holding `operationId`, or the running one when none is named.
   * Ends it `unanswered` with {@link RUN_ABORTED}, keeping the session and what
   * it did. An operation whose run already ended stops nothing.
   */
  abort(operationId?: string): Promise<void>;
  /** The events after `after`, oldest first. */
  events(query: { after: number; limit?: number }): Promise<HarnessEvent[]>;
  /**
   * Compact the session's history now. Refused, with the reason, while a run is
   * in progress.
   */
  compact(): Promise<{ compacted: boolean; reason?: string }>;
}

/** A harness: the session for each context. */
export interface Harness {
  session(contextId: string): Promise<HarnessSession>;
}

/** What a session's `reportTo` answers, under the session's name. */
export interface HarnessEventSink {
  harnessEvents(session: string, events: HarnessEvent[]): Promise<void>;
}
