/**
 * `@dynamicagents/agents-core/agent` — the step agent and core's `think`
 * harness.
 *
 * {@link StepAgent} is the per-caller agent a project subclasses: it runs the
 * jobs a task workflow (`/workflow`) starts, hands each job's input to the
 * harness session of the job's A2A context, and reports what that session's
 * runs did. {@link ThinkSessionAgent} is the session core ships: a Think agent,
 * a facet of the step agent, that a project subclasses with its model, tools
 * and context. Neither speaks A2A: the task is its host's (`/task`). The
 * ledgers are internal: a subclass answers hooks, it does not write their
 * state.
 */

export { StepAgent, type SessionClass } from "./agent.js";
export { ThinkSessionAgent, type SessionTurnMetadata } from "./session.js";

export {
  ASK_USER_TOOL_NAME,
  MAX_ASK_OPTIONS,
  SEARCH_HISTORY_TOOL_NAME,
  askUserInputSchema,
  askUserTool
} from "./tools.js";
