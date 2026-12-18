import { describe, it, expect, afterEach, vi } from "vitest";
import { z } from "zod";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";
import type { HitlRequestData } from "@dynamicagents/g2a-protocol";
import {
  createAgentHarness,
  type CapturedCallback
} from "../testing/harness.js";
import { ARTIFACT_FILE_MAX_BYTES } from "../agent/identity-tools.js";
import { ASKED } from "../agent/tools.js";
import { mcpClient } from "./client.js";
import {
  createToolServer,
  toolServerInstructions,
  type ServedTool,
  type ToolScope,
  type ToolServer
} from "./server.js";
import type { Definition } from "../contract/identity.js";
import worker, {
  FAKE_TENANT,
  TEST_SOUL,
  ONE_STEP_TENANT,
  fakeSessionName,
  type TestEnv
} from "../../test/worker.js";

/**
 * Core's tools served to a CLI harness, called the way a CLI calls them: an MCP
 * client whose `fetch` is the server's, with the scope the intercept would
 * have read from its own routing.
 */

const testEnv = env as unknown as TestEnv;
const ENDPOINT = "https://tools.test/mcp";
const server = createToolServer();

const BINDING: Record<string, string> = {
  [ONE_STEP_TENANT]: "TEST_AGENT",
  [FAKE_TENANT]: "FAKE_AGENT"
};

function into(scope: ToolScope, through: ToolServer = server): typeof fetch {
  return (input, init) =>
    through.fetch(new Request(input, init), testEnv, scope);
}

/** A conversation on `tenant`, with one finished message so it is known. */
async function conversation(tenant: string, first = "echo:hi") {
  const harness = createAgentHarness({
    worker,
    env: testEnv,
    tenant,
    identity: {
      key: `tools:${crypto.randomUUID()}`,
      name: "Spec Caller",
      kind: "custom"
    }
  });
  const contextId = crypto.randomUUID();
  const scope: ToolScope = {
    agent: { binding: BINDING[tenant]!, name: harness.callerScope },
    contextId
  };
  return { harness, contextId, scope, first };
}

async function connected(
  scope: ToolScope,
  through: ToolServer = server
): Promise<Client> {
  const client = new Client({ name: "spec", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      fetch: into(scope, through)
    })
  );
  return client;
}

/** A deployment's tool: reports its call, and reads the soul through `identity`. */
const echoCall: ServedTool<{ say: string }> = {
  name: "echo_call",
  description: "Report the call.",
  inputSchema: z.object({ say: z.string() }),
  run: async (call, { say }) => {
    const identity = call.identity as { definitionRead(): Promise<Definition> };
    return JSON.stringify({
      say,
      agent: call.agent,
      contextId: call.contextId,
      by: call.by,
      sessionObject: call.sessionObject ?? null,
      soul: (await identity.definitionRead()).soul,
      env: call.env === testEnv
    });
  }
};

function textOf(result: unknown): string {
  return (result as { content: { text: string }[] }).content[0]!.text;
}

const initialize = () =>
  new Request(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "spec", version: "1.0.0" }
      }
    })
  });

async function refusal(scope: unknown): Promise<[number, string]> {
  const res = await server.fetch(initialize(), testEnv, scope as ToolScope);
  const body = await res.json<{ error?: { message: string } }>();
  return [res.status, body.error?.message ?? ""];
}

function questionIn(callback: CapturedCallback): HitlRequestData | null {
  const body = callback.body as {
    task?: { status?: { message?: { parts?: { data?: unknown }[] } } };
  };
  for (const part of body.task?.status?.message?.parts ?? []) {
    const data = part.data as HitlRequestData | undefined;
    if (data?.requestId) return data;
  }
  return null;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the tool server", () => {
  it("refuses a call whose conversation it cannot name", async () => {
    expect(await refusal(undefined)).toEqual([
      403,
      expect.stringMatching(/names its agent and conversation/)
    ]);
    expect(
      await refusal({
        agent: { binding: "NOT_BOUND", name: "x" },
        contextId: "c"
      })
    ).toEqual([403, expect.stringMatching(/is not bound/)]);
    expect(
      await refusal({
        agent: { binding: "TEST_AGENT", name: `tools:${crypto.randomUUID()}` },
        contextId: crypto.randomUUID()
      })
    ).toEqual([403, "no such conversation runs on that agent"]);
  });

  it("names what it offers", async () => {
    const { harness, contextId, scope, first } =
      await conversation(ONE_STEP_TENANT);
    using _ = harness.interceptGate();
    const task = await harness.send(first, { contextId });
    await harness.waitForTerminal(task.id);
    const client = await connected(scope);
    const names = (await client.listTools()).tools.map((t) => t.name);
    // What a CLI that defers the tools shows its model: the server's own
    // description, naming what it offers.
    const instructions = client.getInstructions();
    await client.close();
    expect(instructions).toBe(toolServerInstructions());
    for (const name of names.filter((n) => !n.startsWith("definition_")))
      expect(instructions).toContain(name);
    expect(names).toEqual(
      expect.arrayContaining([
        "ask_user",
        "definition_read",
        "artifact_create",
        "artifact_edit",
        "artifact_read"
      ])
    );
    expect(names.filter((n) => n.startsWith("auth_"))).toEqual([]);
  });

  it("serves a deployment's own tools beside core's, with the call's scope", async () => {
    const { harness, contextId, scope, first } =
      await conversation(ONE_STEP_TENANT);
    using _ = harness.interceptGate();
    const task = await harness.send(first, { contextId });
    await harness.waitForTerminal(task.id);
    const served = createToolServer({
      tools: [echoCall as ServedTool],
      instructions: "echo_call reports the call."
    });
    const sessionObject = { name: "the session's object" };
    const client = await connected({ ...scope, sessionObject }, served);
    const names = (await client.listTools()).tools.map((t) => t.name);
    const instructions = client.getInstructions();
    const result = await client.callTool({
      name: "echo_call",
      arguments: { say: "hi" }
    });
    const refused = await client.callTool({
      name: "echo_call",
      arguments: { say: 1 }
    });
    await client.close();

    expect(names).toEqual(expect.arrayContaining(["ask_user", "echo_call"]));
    expect(instructions).toBe(
      `${toolServerInstructions()} echo_call reports the call.`
    );
    const call = JSON.parse(textOf(result)) as Record<string, unknown>;
    expect(call).toEqual({
      say: "hi",
      agent: scope.agent,
      contextId,
      by: expect.stringMatching(/\S/),
      sessionObject,
      soul: TEST_SOUL,
      env: true
    });
    expect(refused.isError).toBe(true);
  });

  it("refuses a deployment's tool whose name is already served", () => {
    expect(() =>
      createToolServer({
        tools: [{ ...echoCall, name: "ask_user" } as ServedTool]
      })
    ).toThrow(/already serves a tool named ask_user/);
    expect(() =>
      createToolServer({
        tools: [{ ...echoCall, name: "definition_read" } as ServedTool]
      })
    ).toThrow(/definition_read/);
    expect(() =>
      createToolServer({
        tools: [echoCall as ServedTool, echoCall as ServedTool]
      })
    ).toThrow(/echo_call/);
  });

  it("reads the Definition through core's own client", async () => {
    const { harness, contextId, scope, first } =
      await conversation(ONE_STEP_TENANT);
    using _ = harness.interceptGate();
    const task = await harness.send(first, { contextId });
    await harness.waitForTerminal(task.id);

    vi.stubGlobal("fetch", into(scope));
    const call = mcpClient({ url: ENDPOINT, keyedOn: {}, token: () => "" });
    expect(await call("definition_read", {})).toEqual({
      ok: true,
      data: { soul: TEST_SOUL, skills: [], mcpServers: [] }
    });
    expect(await call("definition_set_soul", { soul: " " })).toEqual({
      ok: false,
      message: expect.any(String)
    });
  });

  it("makes, edits and reads an artifact, and refuses an edit from a stale version", async () => {
    const { harness, contextId, scope, first } =
      await conversation(ONE_STEP_TENANT);
    using _ = harness.interceptGate();
    const task = await harness.send(first, { contextId });
    await harness.waitForTerminal(task.id);
    const client = await connected(scope);
    const text = (result: unknown) =>
      (result as { content: { text: string }[] }).content[0]!.text;
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });

    const made = JSON.parse(
      text(
        await call("artifact_create", { title: "Plan", content: "the plan" })
      )
    ) as { artifact: string; version: string; link: string };
    expect(made).toMatchObject({
      artifact: expect.stringMatching(/^a-[0-9a-f]+$/),
      version: expect.stringMatching(/^[0-9a-f]{40}$/),
      link: expect.stringMatching(
        /^\[Plan\]\(https?:\/\/\S+\/a\/document\/[\w-]+\.[\w-]+\.[\w-]+\)$/
      )
    });
    const edit = {
      artifact: made.artifact,
      base_version: made.version,
      edits: [{ old_text: "the plan", new_text: "a better plan" }]
    };
    expect(text(await call("artifact_edit", edit))).toMatch(
      /^Saved as version [0-9a-f]{40}\.$/
    );
    expect(
      JSON.parse(text(await call("artifact_read", { artifact: made.artifact })))
    ).toMatchObject({
      title: "Plan",
      text: "a better plan",
      approved: null,
      versions: [expect.anything(), expect.anything()]
    });
    expect(await call("artifact_edit", edit)).toMatchObject({
      isError: true,
      content: [
        {
          text: expect.stringMatching(
            /is not the live version: the live version is/
          )
        }
      ]
    });
    await client.close();
  });

  it("takes an artifact's document from a file when the scope reads the workspace", async () => {
    const { harness, contextId, scope, first } =
      await conversation(ONE_STEP_TENANT);
    using _ = harness.interceptGate();
    const task = await harness.send(first, { contextId });
    await harness.waitForTerminal(task.id);
    const files: Record<string, Uint8Array> = {
      "plan.md": new TextEncoder().encode("# The plan\n"),
      "big.log": new Uint8Array(ARTIFACT_FILE_MAX_BYTES + 1).fill(97),
      "image.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe])
    };
    const asked: [string, number][] = [];
    const readFile = async (path: string, maxBytes: number) => {
      asked.push([path, maxBytes]);
      // Ignores the cap, as a reader might: the tool holds it anyway.
      const bytes = files[path];
      return bytes
        ? { ok: true as const, bytes }
        : { ok: false as const, reason: `${path} does not exist` };
    };
    const pathOf = async (client: Client) =>
      (await client.listTools()).tools.find((t) => t.name === "artifact_create")
        ?.inputSchema.properties?.path;

    const plain = await connected(scope);
    expect(await pathOf(plain)).toBeUndefined();
    await plain.close();

    const client = await connected({ ...scope, readFile });
    expect(await pathOf(client)).toBeDefined();
    const call = (args: Record<string, unknown>) =>
      client.callTool({
        name: "artifact_create",
        arguments: { title: "Plan", ...args }
      });
    const error = (message: RegExp) => ({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(message) }]
    });

    const made = JSON.parse(
      (
        (await call({ path: "plan.md" })) as {
          content: { text: string }[];
        }
      ).content[0]!.text
    ) as { artifact: string };
    expect(asked).toEqual([["plan.md", ARTIFACT_FILE_MAX_BYTES]]);
    expect(
      await client.callTool({
        name: "artifact_read",
        arguments: { artifact: made.artifact }
      })
    ).toMatchObject({
      content: [{ text: expect.stringContaining('"text":"# The plan\\n"') }]
    });

    expect(await call({ path: "gone.md" })).toEqual(
      error(/^gone\.md does not exist$/)
    );
    expect(await call({ path: "big.log" })).toEqual(
      error(/^big\.log is over \d+ bytes$/)
    );
    expect(await call({ path: "image.png" })).toEqual(
      error(/^image\.png is not UTF-8 text$/)
    );
    expect(await call({ path: "plan.md", content: "both" })).toEqual(
      error(/not both/)
    );
    expect(await call({})).toEqual(error(/not both/));
    await client.close();
  });

  it("asks the person from the busy run, and refuses with the reason when none is busy", async () => {
    const { harness, contextId, scope } = await conversation(FAKE_TENANT);
    using _ = harness.interceptGate();
    const ask = { questions: [{ question: "Which colour?" }] };

    const done = await harness.send("plain", { contextId });
    await harness.waitForTerminal(done.id);
    const client = await connected(scope);
    expect(await client.callTool({ name: "ask_user", arguments: ask })).toEqual(
      {
        content: [
          { type: "text", text: expect.stringMatching(/no run is in progress/) }
        ],
        isError: true
      }
    );

    const held = await harness.send("hold:a", { contextId });
    let answer: unknown;
    for (let i = 0; i < 600; i++) {
      answer = await client.callTool({ name: "ask_user", arguments: ask });
      if (!(answer as { isError?: boolean }).isError) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(answer).toEqual({ content: [{ type: "text", text: ASKED }] });
    await client.close();

    let request: HitlRequestData | null = null;
    for (let i = 0; i < 600 && !request; i++) {
      const callback = harness.callbacks.find(
        (c) => c.taskId === held.id && questionIn(c)
      );
      request = callback ? questionIn(callback) : null;
      if (!request) await new Promise((r) => setTimeout(r, 50));
    }
    expect(request?.questions?.[0]).toEqual(
      expect.objectContaining({ prompt: "Which colour?" })
    );
    await harness.answer(held.id, request!.requestId, {
      q1: { text: "blue" }
    });
    await (
      await getAgentByName(
        testEnv.FAKE_SESSION,
        fakeSessionName(scope.agent.name, contextId)
      )
    ).release("a");
    expect((await harness.waitForTerminal(held.id)).text).toMatch(/blue/);
  });
});
