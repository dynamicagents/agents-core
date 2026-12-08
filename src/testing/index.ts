/**
 * `@dynamicagents/agents-core/testing`: the harness a consumer's specs share, so none
 * grows its own. Never import it from runtime code; it imports `vitest`.
 *
 * **This barrel is the workerd half** — safe to import from a spec. The VCR
 * recorder needs `node:fs`, so it lives behind `@dynamicagents/agents-core/testing/node`
 * and must not be re-exported here: pulling it into this graph would drag Node
 * builtins into every spec that wanted a fixture. `vcr-shared.ts` is the seam
 * both realms may load.
 */

export {
  setupRecording,
  cassetteNameFor,
  type SetupRecordingOptions
} from "./vcr-spec.js";
export {
  VCR_CONTROL_ORIGIN,
  VCR_MARKER_HEADER,
  CASSETTE_NAME_RE,
  type VcrReleaseResult
} from "./vcr-shared.js";

export {
  askApproval,
  askForm,
  askUser,
  call,
  inspectingModel,
  mockModel,
  reply,
  scriptedModel,
  throwingModel,
  type MockStep,
  type ModelCall,
  type ModelPrompt,
  type ModelTurnView
} from "./mock-model.js";

export { makeGateToken, type GateTokenOptions } from "./auth.js";
export {
  AGENT_ORIGIN,
  GATE_ORIGIN,
  SECOND_GATE_ORIGIN,
  TEST_AGENT_PRIVATE_JWK,
  TEST_CALLER_IDENTITY,
  TEST_GATE,
  TEST_GATES,
  TEST_GATE_PRIVATE_JWK,
  TEST_SECOND_GATE,
  TEST_SECOND_GATE_PRIVATE_JWK,
  gateJwksResponse,
  gatePublicJwks,
  testAgentMessage,
  testStatus,
  testTask,
  type TestGate
} from "./fixtures.js";

export { doStorage, makeDoHelpers, type DoTestHelpers } from "./do.js";

export {
  TERMINAL_CALLBACK_STATES,
  createAgentHarness,
  type AgentHarness,
  type AgentHarnessOptions,
  type CapturedCallback,
  type HarnessWorker
} from "./harness.js";
