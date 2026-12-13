/**
 * `@dynamicagents/agents-core/harness`: what a harness session hosted outside
 * core runs on, so it keeps the ledger and reports the way core's `think`
 * session does.
 *
 * {@link SessionRuns} is the run ledger, on the session object's own SQLite
 * ({@link sessionRunsOn} for a plain Durable Object). Its events are what the
 * identity reads, so a session that writes them through it settles exactly as
 * `think` does. {@link pushSessionEvents} sends what is unsent, and {@link
 * SessionEventOutbox} retries it on a lifecycle job from `/alarm`. Ended runs
 * are swept after {@link TASK_RETENTION_MS}, as everywhere in core.
 *
 * The contract the session implements is at the root
 * ({@link file://../contract/harness.ts HarnessSession}).
 */

export {
  SessionRuns,
  type OpState,
  type RunState,
  type SessionOp,
  type SessionRun,
  type TurnEnd,
  type WorkKind,
  type WorkRow
} from "./session-runs.js";
export { TASK_RETENTION_MS } from "../ledger.js";
export {
  SESSION_EVENT_PAGE,
  SESSION_PUSH_RETRY,
  SessionEventOutbox,
  pushSessionEvents,
  reportToStub,
  sessionRunsOn,
  type SessionEventOutboxOptions
} from "./push.js";
