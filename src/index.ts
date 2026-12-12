/**
 * `@dynamicagents/agents-core` — the mandatory foundation for a Dynamic Agent.
 *
 * This root entry carries only what nearly every consumer touches: the plugin
 * contract, the harness contract, the env slices, and the dependency-free helpers a plugin's tools
 * reach for. Everything else lives behind a subpath
 * (`/task`, `/workflow`, `/agent`, `/subagent`, `/model`, `/a2a`, `/worker`,
 * `/alarm`, `/artifacts`, `/mcp`, `/testing`), so importing the contract does not pull in Think, and importing
 * the test harness never reaches a production bundle.
 */

export {
  PLUGIN_CONTRACT_VERSION,
  PluginSetupError,
  RUN_ABORTED,
  assemblePlugins,
  definePlugin,
  restrictTools,
  type AgentPlugin,
  type AssembledPlugins,
  type Harness,
  type HarnessAddress,
  type HarnessAsk,
  type HarnessEvent,
  type HarnessEventSink,
  type HarnessInput,
  type HarnessQuestion,
  type HarnessSession,
  type OperationResult,
  type PluginContext,
  type PluginContextBlock,
  type PluginRequirements,
  type Receipt,
  type RestrictToolsOptions,
  type SubAgentPrepareContext,
  type SubAgentSettleContext,
  type SubAgentSpec,
  type SubAgentTranscriptContext,
  type SubmitOptions,
  type WhenBusy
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
