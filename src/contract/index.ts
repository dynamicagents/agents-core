/**
 * The plugin, harness and identity contracts: what core and a plugin package
 * both name.
 *
 * Re-exported from the package root as well, so a plugin author writes
 * `import { definePlugin } from "@dynamicagents/agents-core"` and nothing else.
 */

export {
  PLUGIN_CONTRACT_VERSION,
  definePlugin,
  restrictTools,
  type AgentPlugin,
  type PluginContext,
  type PluginContextBlock,
  type PluginRequirements,
  type RestrictToolsOptions
} from "./plugin.js";

export type {
  SubAgentPrepareContext,
  SubAgentSettleContext,
  SubAgentSpec,
  SubAgentTranscriptContext
} from "./subagent.js";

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
  type SubmitOptions
} from "./harness.js";

export {
  MEMORY_FILE,
  credentialLease,
  type AuthKind,
  type CredentialEntry,
  type CredentialLead,
  type CredentialLease,
  type Definition,
  type DefinitionDefaults,
  type DefinitionSkill,
  type HarnessIdentity,
  type HarnessSnapshot,
  type McpServerEntry,
  type McpTransport,
  type MemoryFile,
  type MemoryWrite,
  type MemoryWriteResult,
  type Outcome,
  type SkillFile
} from "./identity.js";

export {
  PluginSetupError,
  assemblePlugins,
  type AssembledPlugins
} from "./assemble.js";
