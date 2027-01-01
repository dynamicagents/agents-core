/**
 * `@dynamicagents/agents-core` — the mandatory foundation for a Dynamic Agent.
 *
 * This root entry carries only what nearly every consumer touches: the harness
 * and identity contracts, the env slices, and the dependency-free helpers a
 * tool reaches for. Everything else lives behind a subpath (`/task`,
 * `/workflow`, `/agent`, `/harness`, `/a2a`, `/worker`, `/alarm`,
 * `/artifacts`, `/mcp`, `/testing`), and importing the test harness never
 * reaches a production bundle. The harnesses themselves, `think` included, are
 * `@dynamicagents/agents-harnesses`.
 */

export {
  RUN_ABORTED,
  type AskReceipt,
  type Definition,
  type DefinitionDefaults,
  type DefinitionSkill,
  type Harness,
  type HarnessAddress,
  type HarnessAsk,
  type HarnessEvent,
  type HarnessEventSink,
  type HarnessIdentity,
  type HarnessInput,
  type HarnessQuestion,
  type HarnessSession,
  type HarnessSnapshot,
  type McpServerEntry,
  type McpTransport,
  type MemoryFile,
  type MemoryWrite,
  type MemoryWriteResult,
  type OperationResult,
  type Outcome,
  type Receipt,
  type RunAsk,
  type SkillFile,
  type SubmitOptions
} from "./contract/index.js";

export {
  parseGateOrigins,
  type A2ASecretsEnv,
  type ArtifactsEnv,
  type CoreEnv
} from "./env.js";

export { withAbort } from "./abort.js";

export { truncateOutput } from "./tool-output.js";

export { sha256Hex } from "./digest.js";
