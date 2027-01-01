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
 * Core's tools, and any a deployment adds ({@link ToolServerOptions.tools}):
 * a tool of its own that a CLI's model calls, run here with the call's scope.
 */

import { getAgentByName, type Agent } from "agents";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import type { AskReceipt, HarnessAddress } from "../contract/harness.js";
import type { z } from "zod";
import {
  IDENTITY_TOOLS,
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
  /**
   * The object the conversation's session runs in, when the caller holds it,
   * handed to a deployment's tools as {@link ToolCall.sessionObject}. Plugins'
   * session egress passes the session sandbox's stub.
   */
  sessionObject?: unknown;
}

/**
 * A tool a deployment serves beside core's. A throw is the call's error,
 * worded for the model, as a refusal of core's own tools is.
 */
export interface ServedTool<Input = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<Input>;
  run(call: ToolCall, input: Input): Promise<string>;
}

/** One call of a {@link ServedTool}: who it is for, and what it may reach. */
export interface ToolCall {
  /**
   * The identity's stub, as `getAgentByName` returned it: the deployment's
   * step agent, whose own RPCs a tool calls once it names that class.
   */
  identity: unknown;
  agent: HarnessAddress;
  contextId: string;
  /** The session the conversation runs in, which core's tools record as `by`. */
  by: string;
  env: unknown;
  /** The scope's {@link ToolScope.sessionObject}. */
  sessionObject?: unknown;
}

export interface ToolServerOptions {
  /** The pathname the server answers on. @default "/mcp" */
  route?: string;
  /**
   * The deployment's own tools, offered beside core's to every conversation.
   * A name core's tools hold, or another of these, is refused here.
   */
  tools?: readonly ServedTool[];
  /**
   * What the server says of the deployment's tools, after what it says of
   * core's ({@link toolServerInstructions}).
   */
  instructions?: string;
}

export interface ToolServer {
  /**
   * Answer one MCP request for `scope`. A scope this cannot resolve is a 403
   * whose JSON-RPC error says why, and nothing is served.
   */
  fetch(request: Request, env: unknown, scope: ToolScope): Promise<Response>;
}

/**
 * What the server says of core's tools at `initialize`. A CLI that defers MCP
 * tools until the model loads them (Codex) shows this as the server's
 * description, the one line its model reads before it knows the tools are
 * there; one that loads them up front (Claude Code) adds it to the system
 * prompt.
 */
export function toolServerInstructions(): string {
  return [
    `Your link to the person you work for. To ask them something, call ${ASK_USER_TOOL_NAME} and carry on with what does not depend on the answer: it arrives as a message of its own.`,
    "Make documents for them, such as a plan or a report, with artifact_create, and read or revise one with artifact_read and artifact_edit.",
    "Read and change your own definition (your soul, skills and MCP servers) with the definition_ tools."
  ].join(" ");
}

/** What the server calls on the identity (`StepAgent`). */
type ToolIdentity = IdentityToolTarget & {
  toolScope(contextId: string): Promise<{ session: string } | null>;
  toolAsk(
    contextId: string,
    askId: string,
    input: unknown
  ): Promise<AskReceipt>;
};

export function createToolServer(options: ToolServerOptions = {}): ToolServer {
  const taken = new Set([
    ASK_USER_TOOL_NAME,
    ...IDENTITY_TOOLS.map((t) => t.name)
  ]);
  for (const tool of options.tools ?? []) {
    if (taken.has(tool.name))
      throw new Error(
        `the tool server already serves a tool named ${tool.name}`
      );
    taken.add(tool.name);
  }
  const instructions = [toolServerInstructions(), options.instructions]
    .filter(Boolean)
    .join(" ");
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
        () =>
          serverFor(identity, scope, known.session, env, {
            tools: options.tools ?? [],
            instructions
          }),
        { route: options.route ?? "/mcp" }
      );
      return handler.fetch(request);
    }
  };
}

function serverFor(
  identity: ToolIdentity,
  scope: ToolScope,
  session: string,
  env: unknown,
  served: { tools: readonly ServedTool[]; instructions: string }
): McpServer {
  const { contextId, readFile } = scope;
  const server = new McpServer(
    { name: "dynamicagents-core", version: "1.0.0" },
    { instructions: served.instructions }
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
  for (const tool of identityToolsFor(readFile)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      (input: unknown) => answer(() => tool.run(identity, session, input))
    );
  }
  const call: ToolCall = {
    identity,
    agent: scope.agent,
    contextId,
    by: session,
    env,
    ...(scope.sessionObject === undefined
      ? {}
      : { sessionObject: scope.sessionObject })
  };
  for (const tool of served.tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      (input: unknown) => answer(() => tool.run(call, input))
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
