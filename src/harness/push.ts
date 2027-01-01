import { getAgentByName, type Agent } from "agents";
import type { LifecycleJobContext, LifecycleJobs } from "../alarm/index.js";
import type { HarnessAddress, HarnessEventSink } from "../contract/harness.js";
import { SessionRuns } from "./session-runs.js";

/** The most events one push or one pull carries. */
export const SESSION_EVENT_PAGE = 100;

/**
 * How a push that failed is tried again: what the `think` session gives its
 * queued push, so a session reports at the same pace whichever harness it is.
 */
export const SESSION_PUSH_RETRY = {
  maxAttempts: 8,
  baseDelayMs: 2_000,
  maxDelayMs: 300_000
};

/** The object at `address`, by its name, from a binding in `env`. */
export async function reportToStub<T>(
  env: object,
  address: HarnessAddress
): Promise<T> {
  const ns = (env as Record<string, unknown>)[address.binding];
  if (!ns) throw new Error(`no binding ${address.binding}`);
  return (await getAgentByName(
    ns as DurableObjectNamespace<Agent>,
    address.name
  )) as unknown as T;
}

/**
 * Push every unsent event, oldest first, each to its run's `reportTo`, under
 * the session's name. Throws on a failed push, leaving the rest unsent for the
 * caller's retry: the receiver drops a number it has seen and pulls one it has
 * not.
 *
 * What a run asked and still holds goes with them once it is due
 * ({@link SessionRuns.ask}). So a session calls this at
 * {@link SessionRuns.heldUntil} too, when it may have no other event to push.
 */
export async function pushSessionEvents(input: {
  runs: SessionRuns;
  env: object;
  session: string;
}): Promise<void> {
  input.runs.releaseDue(Date.now());
  for (;;) {
    const owed = input.runs.unsent(SESSION_EVENT_PAGE);
    if (owed.length === 0) return;
    const to = owed[0].reportTo;
    const batch = owed.filter(
      (o) => o.reportTo.binding === to.binding && o.reportTo.name === to.name
    );
    const sink = await reportToStub<HarnessEventSink>(input.env, to);
    await sink.harnessEvents(
      input.session,
      batch.map((o) => o.event)
    );
    input.runs.markSent(batch.map((o) => o.event.seq));
  }
}

/** The run ledger, on a session object's own SQLite. */
export function sessionRunsOn(storage: DurableObjectStorage): SessionRuns {
  return new SessionRuns(storage);
}

export interface SessionEventOutboxOptions {
  runs: SessionRuns;
  /** Where each run's `reportTo` binding is read. */
  env: object;
  /** The session's name as its `reportTo` knows it, once it has one. */
  session: () => string | undefined;
  /** The host's job queue: `installLifecycle(...).jobs` from `/alarm`. */
  jobs: LifecycleJobs;
  /**
   * The id and `fn` of the retry job, which the host's `onJob` hands to
   * {@link SessionEventOutbox.run}. One namespace per object, so prefixed.
   * @default "session:push"
   */
  job?: string;
}

/**
 * A session's events, pushed now with a lifecycle job behind them as the
 * retry, for a session on a plain Durable Object. The `think` session uses
 * Think's own queue instead, around the same {@link pushSessionEvents}.
 *
 * The job is queued before the push is tried, so an object evicted mid-push
 * still owes it. A push that succeeds leaves the job to find nothing unsent:
 * cancelling it would race the push an event recorded meanwhile is owed.
 *
 * A held ask queues the same job again, under an id of its own, for when it is
 * due: a turn silent in one long tool call pushes nothing until it ends.
 */
export class SessionEventOutbox {
  readonly job: string;
  readonly #options: SessionEventOutboxOptions;
  /** Pushes made at once, chained so they land in order. */
  #pushes: Promise<void> = Promise.resolve();
  /** Pushes chained and not yet settled. */
  #inFlight = 0;
  /** When the job for a held ask was last set for. */
  #heldUntil: number | null = null;

  constructor(options: SessionEventOutboxOptions) {
    this.#options = options;
    this.job = options.job ?? "session:push";
  }

  /**
   * Push what is unsent, with the retry queued first. Throws nothing.
   *
   * Owed while a push is in flight, the push is chained behind it and not
   * waited on: the push in flight may be waiting on the very call that owes
   * this one, a receiver calling back into the session while it takes the
   * events (a step agent stopping a failed job's other run does). Waiting
   * would never return.
   */
  async owe(): Promise<void> {
    await this.#schedule(0);
    const behind = this.#inFlight > 0;
    const pushed = this.#push().catch((err: unknown) =>
      console.warn("[session] events not pushed, left to the retry", {
        err: String(err)
      })
    );
    if (!behind) await pushed;
  }

  /**
   * The retry, from the host's `onJob` for {@link job}. Never throws: the
   * lifecycle drops a job that keeps throwing, so a failure queues the next
   * attempt itself, and the last gives up until the next event is owed.
   */
  async run(context: LifecycleJobContext): Promise<void> {
    const failures = failuresOf(context.job.payload);
    try {
      await this.#push();
    } catch (err) {
      const next = failures + 1;
      if (next >= SESSION_PUSH_RETRY.maxAttempts) {
        console.error("[session] events not pushed; retried until the next", {
          attempts: next,
          err: String(err)
        });
        return;
      }
      console.warn("[session] events not pushed, retrying", {
        attempt: next,
        err: String(err)
      });
      await this.#schedule(next);
    }
  }

  #schedule(failures: number): Promise<unknown> {
    const delay = Math.min(
      SESSION_PUSH_RETRY.baseDelayMs * 2 ** failures,
      SESSION_PUSH_RETRY.maxDelayMs
    );
    return this.#options.jobs.push({
      id: this.job,
      fn: this.job,
      time: Date.now() + delay,
      payload: { failures }
    });
  }

  /** Push again when the next held ask is due, if one is held. */
  async #awaitHeld(): Promise<void> {
    const until = this.#options.runs.heldUntil();
    if (until === null || until === this.#heldUntil) return;
    await this.#options.jobs.push({
      id: `${this.job}:held`,
      fn: this.job,
      time: until,
      payload: { failures: 0 }
    });
    this.#heldUntil = until;
  }

  #push(): Promise<void> {
    this.#inFlight++;
    const pushed = this.#pushes.then(async () => {
      const session = this.#options.session();
      if (session === undefined) {
        // Thrown, so the retry stays queued until the session has a name.
        if (this.#options.runs.unsent(1).length === 0) return;
        throw new Error("events are owed, and the session has no name yet");
      }
      await pushSessionEvents({
        runs: this.#options.runs,
        env: this.#options.env,
        session
      });
      await this.#awaitHeld();
    });
    // The next push waits for this one, not on its outcome.
    const settled = () => {
      this.#inFlight--;
    };
    this.#pushes = pushed.then(settled, settled);
    return pushed;
  }
}

function failuresOf(payload: unknown): number {
  const failures = (payload as { failures?: unknown } | null)?.failures;
  return typeof failures === "number" && failures >= 0 ? failures : 0;
}
