/**
 * `@dynamicagents/agents-core/mcp/server`: core's tools, served over MCP to a
 * harness whose model runs in a CLI, where core cannot hand it a tool in
 * process. A subpath of its own, so `/mcp`'s client never pulls the server
 * package in; that package is an optional peer, needed only by a deployment
 * that imports this.
 *
 * What a call may touch is its scope, the agent and conversation it runs for,
 * and the scope comes from the caller's own routing (the container intercept a
 * session's egress passes through), never from the request: a CLI can name any
 * context it likes in a body, and none it does not run in by where it is.
 *
 * Core's tools only. A tenant's plugin tools reach a CLI the day a tenant
 * needs one there.
 */

import { getAgentByName, type Agent } from "agents";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import type { AskReceipt, HarnessAddress } from "../contract/harness.js";
import type { AuthKind } from "../contract/identity.js";
import {
  identityToolsFor,
  type IdentityToolTarget,
  type ToolFileReader
} from "../agent/identity-tools.js";
import {
  ASK_USER_DESCRIPTION,
  ASK_USER_TOOL_NAME,
  ASKED,
  askUserInputSchema
} from "../agent/tools.js";

export type { ToolFileReader };

/** Who a call is for: the identity, and the conversation on it. */
export interface ToolScope {
  /** The identity's binding and name, as a session's `reportTo` names it. */
  agent: HarnessAddress;
  contextId: string;
  /**
   * The conversation's workspace, read as its agent would, when it has one:
   * `artifact_create` then takes a file's `path` as well as `content`.
   */
  readFile?: ToolFileReader;
}

export interface ToolServerOptions {
  /** The pathname the server answers on. @default "/mcp" */
  route?: string;
}

export interface ToolServer {
  /**
   * Answer one MCP request for `scope`. A scope this cannot resolve is a 403
   * whose JSON-RPC error says why, and nothing is served.
   */
  fetch(request: Request, env: unknown, scope: ToolScope): Promise<Response>;
}

/**
 * What the server says of itself at `initialize`, for an agent on
 * subscriptions or not. A CLI that defers MCP tools until the model loads them
 * (Codex) shows this as the server's description, the one line its model reads
 * before it knows the tools are there; one that loads them up front (Claude
 * Code) adds it to the system prompt.
 */
export function toolServerInstructions(subscription: boolean): string {
  return [
    `Your link to the person you work for. To ask them something, call ${ASK_USER_TOOL_NAME}: it ends your turn, and their answer arrives as a message of its own.`,
    "Make documents for them, such as a plan or a report, with artifact_create, and read or revise one with artifact_read and artifact_edit.",
    "Read and change your own definition (your soul, skills and MCP servers) with the definition_ tools.",
    ...(subscription
      ? ["auth_list and auth_logout manage the subscriptions you run on."]
      : [])
  ].join(" ");
}

/** What the server calls on the identity (`StepAgent`). */
type ToolIdentity = IdentityToolTarget & {
  toolScope(
    contextId: string
  ): Promise<{ session: string; auth: AuthKind } | null>;
  toolAsk(
    contextId: string,
    askId: string,
    input: unknown
  ): Promise<AskReceipt>;
};

export function createToolServer(options: ToolServerOptions = {}): ToolServer {
  return {
    async fetch(request, env, scope) {
      const namespace = namespaceOf(env, scope);
      if (typeof namespace === "string") return refused(namespace);
      const identity = (await getAgentByName(
        namespace,
        scope.agent.name
      )) as unknown as ToolIdentity;
      const known = await identity.toolScope(scope.contextId);
      if (!known) return refused("no such conversation runs on that agent");
      // Per request: the scope is the server's, and a handler fixes its
      // context when it is built.
      const handler = createMcpHandler(
        () => serverFor(identity, scope, known),
        { route: options.route ?? "/mcp" }
      );
      return handler.fetch(request);
    }
  };
}

function serverFor(
  identity: ToolIdentity,
  { contextId, readFile }: ToolScope,
  known: { session: string; auth: AuthKind }
): McpServer {
  const subscription = known.auth === "subscription";
  const server = new McpServer(
    { name: "dynamicagents-core", version: "1.0.0" },
    { instructions: toolServerInstructions(subscription) }
  );
  server.registerTool(
    ASK_USER_TOOL_NAME,
    { description: ASK_USER_DESCRIPTION, inputSchema: askUserInputSchema },
    (input) =>
      answer(async () => {
        const receipt = await identity.toolAsk(
          contextId,
          crypto.randomUUID(),
          input
        );
        if (!receipt.asked) throw new Error(receipt.reason);
        return ASKED;
      })
  );
  for (const tool of identityToolsFor(subscription, readFile)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      (input: unknown) => answer(() => tool.run(identity, known.session, input))
    );
  }
  return server;
}

/** A tool's text, or its refusal as an error result the model reads. */
async function answer(run: () => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await run() }] };
  } catch (err) {
    return {
      content: [
        {
          type: "text" as const,
          text: err instanceof Error ? err.message : String(err)
        }
      ],
      isError: true
    };
  }
}

/** The scope's agent namespace, or why there is none. */
function namespaceOf(
  env: unknown,
  scope: ToolScope | undefined
): DurableObjectNamespace<Agent> | string {
  if (
    typeof scope?.contextId !== "string" ||
    scope.contextId === "" ||
    typeof scope.agent?.binding !== "string" ||
    typeof scope.agent.name !== "string" ||
    scope.agent.name === ""
  ) {
    return "a call names its agent and conversation in its scope";
  }
  const namespace = (env as Record<string, unknown> | null)?.[
    scope.agent.binding
  ] as DurableObjectNamespace<Agent> | undefined;
  if (typeof namespace?.idFromName !== "function") {
    return `the scope's agent binding ${scope.agent.binding} is not bound`;
  }
  return namespace;
}

function refused(reason: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32000, message: reason } },
    { status: 403 }
  );
}
