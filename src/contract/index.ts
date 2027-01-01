/**
 * The harness and identity contracts: what core and a harness package both
 * name. Re-exported from the package root.
 */

export {
  RUN_ABORTED,
  type AskReceipt,
  type Harness,
  type HarnessAddress,
  type HarnessAsk,
  type HarnessEvent,
  type HarnessEventSink,
  type HarnessInput,
  type HarnessQuestion,
  type HarnessSession,
  type OperationResult,
  type Receipt,
  type RunAsk,
  type SubmitOptions
} from "./harness.js";

export type {
  Definition,
  DefinitionDefaults,
  DefinitionSkill,
  HarnessIdentity,
  HarnessSnapshot,
  McpServerEntry,
  McpTransport,
  MemoryFile,
  MemoryWrite,
  MemoryWriteResult,
  Outcome,
  SkillFile
} from "./identity.js";
