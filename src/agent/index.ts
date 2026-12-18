/**
 * `@dynamicagents/agents-core/agent`: the step agent, and the tools every
 * harness offers its model.
 *
 * {@link StepAgent} is the per-caller agent a project subclasses: it runs the
 * jobs a task workflow (`/workflow`) starts, hands each job's input to the
 * harness session of the job's A2A context, and reports what that session's
 * runs did. It does not speak A2A: the task is its host's (`/task`). The
 * ledgers are internal: a subclass answers hooks, it does not write their
 * state. Which harness a context runs in is the subclass's
 * ({@link StepAgent.harness}); the harnesses themselves are another package's.
 *
 * The identity tools edit what every session of the identity shares, and a
 * harness serves them to its model as it serves `ask_user`.
 */

export { StepAgent } from "./agent.js";

export {
  ASKED,
  ASK_USER_TOOL_NAME,
  MAX_ASK_OPTIONS,
  UNAPPROVABLE_ARTIFACT,
  askUserInputSchema,
  askUserTool,
  type AskUserInput
} from "./tools.js";

export {
  IDENTITY_TOOLS,
  identityToolsFor,
  type IdentityTool,
  type IdentityToolTarget,
  type ToolFileReader
} from "./identity-tools.js";
