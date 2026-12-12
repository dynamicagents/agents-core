/**
 * `@dynamicagents/agents-core/workflow` — the task workflow.
 *
 * {@link TaskWorkflow} owns a task's steps and the state between them, one
 * instance per task, id = task id. A consumer's pipeline subclasses it, declares
 * `run()`, and writes `pipeline()` with `step.agent`, `step.ask`, `step.say`
 * and `step.do`. {@link OneStepWorkflow} is the pipeline a tenant with one
 * step agent binds as it is. The task it runs for is its host's (`/task`); the jobs its
 * steps start are step agents' (`/agent`).
 */

export {
  TaskWorkflow,
  nextWait,
  type AgentStepOptions,
  type AskStepOptions,
  type StepAgentStub,
  type TaskHostStub,
  type TaskStep
} from "./workflow.js";
export { OneStepWorkflow } from "./one-step.js";
export { digest, jobEventType, stepJobIdFor } from "./keys.js";
export type {
  AskRequest,
  CompleteOutcome,
  JobEvent,
  NotedStepJob,
  ParkOutcome,
  PipelineResult,
  Reconcile,
  StepAnswer,
  StepInput,
  StepJob,
  StepJobReport,
  TaskParams,
  TaskResult
} from "./types.js";
