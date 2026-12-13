/**
 * `@dynamicagents/agents-core` — the mandatory foundation for a Dynamic Agent.
 *
 * This root entry carries only what nearly every consumer touches: the plugin,
 * harness and identity contracts, the env slices, and the dependency-free helpers a plugin's tools
 * reach for. Everything else lives behind a subpath
 * (`/task`, `/workflow`, `/agent`, `/subagent`, `/model`, `/a2a`, `/worker`,
 * `/alarm`, `/artifacts`, `/mcp`, `/testing`), so importing the contract does not pull in Think, and importing
 * the test harness never reaches a production bundle.
 */

export {
  MEMORY_FILE,
  PLUGIN_CONTRACT_VERSION,
  PluginSetupError,
  RUN_ABORTED,
  assemblePlugins,
  credentialLease,
  definePlugin,
  restrictTools,
  type AgentPlugin,
  type AskReceipt,
  type AssembledPlugins,
  type AuthKind,
  type CredentialEntry,
  type CredentialLead,
  type CredentialLease,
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
  type PluginContext,
  type PluginContextBlock,
  type PluginRequirements,
  type Receipt,
  type RestrictToolsOptions,
  type SkillFile,
  type SubAgentPrepareContext,
  type SubAgentSettleContext,
  type SubAgentSpec,
  type SubAgentTranscriptContext,
  type SubmitOptions
} from "./contract/index.js";

export {
  parseGateOrigins,
  type A2ASecretsEnv,
  type AiEnv,
  type ArtifactsEnv,
  type CoreEnv
} from "./env.js";

export { withAbort } from "./abort.js";

export { truncateOutput } from "./tool-output.js";

export { sha256Hex } from "./digest.js";
