/**
 * The harness contract: what a step agent asks of the loop that runs one
 * context's work, whichever loop that is. The harnesses in
 * `@dynamicagents/agents-harnesses` implement it, `think` and the CLI ones.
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
 * **A run** is the span from a session going busy to it going idle. An
 * operation a busy session accepts steers the running run: the model reads it
 * at its next step boundary. Every operation of a run ends with that run's
 * outcome.
 */

import type { ArtifactEntryDetail } from "../artifacts/detail.js";

/** A Durable Object a session reports to: an env binding and a name in it. */
export interface HarnessAddress {
  binding: string;
  name: string;
}

/** One input. Text only: a part kind a harness cannot take is never sent. */
export interface HarnessInput {
  parts: { type: "text"; text: string }[];
  /**
   * Opaque to the contract. A step agent's input carries `taskId`,
   * `stepJobId`, `contextId`, `caller`, `jku`, `attempt` and, for a step with
   * one, `role`; an implementation says which keys it reads.
   */
  metadata?: Record<string, unknown>;
}

export interface SubmitOptions {
  /** Idempotent on it: a second submit under one id accepts nothing. */
  operationId: string;
  /**
   * Where the session pushes the events of the run this input lands in: the
   * identity it works for, which also answers
   * {@link file://./identity.ts HarnessIdentity}.
   */
  reportTo: HarnessAddress;
}

export interface Receipt {
  operationId: string;
  /** The session's own name. */
  session: string;
  /** `false` for an operation id already accepted, or aborted before it came. */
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
  /** An approval of the artifact with this id, at {@link version}. */
  artifact?: string;
  /** The version of {@link artifact} asked about. Named with it, always. */
  version?: string;
}

/** What a run asked the person, as `ask_user` takes it. */
export interface HarnessAsk {
  prompt?: string;
  questions: HarnessQuestion[];
}

/**
 * One ask of a run. `askId` is unique in the session. `operationId` is the
 * operation the run had taken in last when it asked, whose task the question
 * is: an ask is reported later than it was asked, and another may have joined.
 */
export interface RunAsk {
  askId: string;
  ask: HarnessAsk;
  operationId?: string;
}

/** Whether an ask was recorded, or why not. */
export type AskReceipt = { asked: true } | { asked: false; reason: string };

/** Everything a session reports, numbered from 1 without gaps. */
export type HarnessEvent = { seq: number } &
  /**
   * The session went busy with these operations. `runId` is never reused by
   * any session of the identity: a transcript link names the run alone.
   */
  (
    | { type: "run-start"; runId: string; operations: string[] }
    /** An operation joined the running run. */
    | { type: "fold"; runId: string; operationId: string }
    /**
     * Something the run said, for the person. `key`, where a repeat of the line
     * must be one line; otherwise the event's own number is its key.
     */
    | { type: "text"; runId: string; text: string; key?: string }
    /**
     * The run asked the person something, and goes on. What it ends on comes
     * with its end.
     */
    | ({ type: "ask"; runId: string } & RunAsk)
    /**
     * Something the run's work recorded for its transcript rather than the
     * person: a sub-agent's narration, a tool call. Once per `key`; `label`
     * says who wrote it, `at` when (epoch ms).
     */
    | {
        type: "note";
        runId: string;
        key: string;
        label: string;
        text: string;
        detail?: ArtifactEntryDetail;
        at: number;
      }
    /**
     * The run ended. `operations` it took in end with `outcome`; `withdrawn` ones
     * were accepted into it and never reached the model. `asks` is what its last
     * turn asked: for the person below the words it ended on.
     */
    | {
        type: "run-end";
        runId: string;
        operations: string[];
        withdrawn: string[];
        outcome: OperationResult;
        asks?: RunAsk[];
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
   * it did. An operation whose run already ended stops nothing, and one not
   * received yet is refused when it arrives: an abort can overtake its submit.
   */
  abort(operationId?: string): Promise<void>;
  /**
   * Record that the running run asked the person something. It is reported
   * below the words its turn ends on, or while the turn goes on, as the run
   * ledger says (`SessionRuns.ask`). What a harness whose model asks through a
   * tool it does not hold calls. Idempotent on `askId`; refused, with the
   * reason, when no run is running.
   */
  ask(askId: string, ask: HarnessAsk): Promise<AskReceipt>;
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
  /**
   * Which loop this is, such as `think`. An identity runs on the first kind
   * that opens a session of it and refuses every other, because its memory
   * and sessions are in that loop's format.
   */
  readonly kind: string;
  session(contextId: string): Promise<HarnessSession>;
}

/**
 * What a session's `reportTo` answers, under the session's name. A `note` is
 * pushed without its `detail`: the identity has no use for a card, which is
 * the bulk of a note, and a transcript reads it through `events`.
 */
export interface HarnessEventSink {
  harnessEvents(session: string, events: HarnessEvent[]): Promise<void>;
}
