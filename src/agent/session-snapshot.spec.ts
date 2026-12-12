import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { createAgentHarness } from "../testing/harness.js";
import worker, { THINK_TENANT, type TestEnv } from "../../test/worker.js";

/**
 * What a `think` session takes of its identity as each run starts, through the
 * A2A edge: read once per run, and the Definition's MCP servers connected from
 * it. The MCP calls are `TestSession`'s recorders, so no network is reached.
 */

const testEnv = env as unknown as TestEnv;

function tenant() {
  const harness = createAgentHarness({
    worker,
    env: testEnv,
    tenant: THINK_TENANT,
    identity: {
      key: `snapshot:${crypto.randomUUID()}`,
      name: "Spec Caller",
      kind: "custom"
    }
  });
  const agent = () => getAgentByName(testEnv.TEST_AGENT, harness.callerScope);
  return { harness, agent };
}

describe("a session's snapshot of its identity", () => {
  it("is read once per run, however many turns the run takes", async () => {
    const { harness, agent } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();

    // A detached sub-agent's result is a later turn of the run that started it.
    const delegated = await harness.send("bgdelegate:sleep:1", { contextId });
    const done = await harness.waitForTerminal(delegated.id);
    expect(done.text).toContain("child did: sleep:1");
    expect(await (await agent()).debugSnapshots()).toEqual([null]);

    const next = await harness.send("echo:again", { contextId });
    expect((await harness.waitForTerminal(next.id)).text).toBe("again");
    // The next run names the version it holds, and is not sent it again.
    expect(await (await agent()).debugSnapshots()).toEqual([
      null,
      expect.any(String)
    ]);
  });

  it("connects the Definition's MCP servers, retries what failed, and drops only its own", async () => {
    const { harness, agent } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();
    const identity = await agent();
    for (const [name, url] of [
      ["good", "https://ok.test/mcp"],
      ["broken", "https://fail.test/mcp"],
      ["oauth", "https://auth.test/mcp"]
    ] as const) {
      expect(
        await identity.definitionAddMcp(
          { name, url, transport: "streamable-http" },
          "spec"
        )
      ).toEqual({ ok: true });
    }
    // A server the deployment connected itself, which core never touches.
    await identity.debugAddOwnMcp(
      contextId,
      "mine",
      "https://ok.test/own",
      "own-mine"
    );

    const one = await harness.send("echo:one", { contextId });
    expect((await harness.waitForTerminal(one.id)).text).toBe("one");
    expect((await identity.debugMcp(contextId)).slice(1)).toEqual([
      { call: "add", id: "definition-broken", url: "https://fail.test/mcp" },
      { call: "add", id: "definition-good", url: "https://ok.test/mcp" },
      { call: "add", id: "definition-oauth", url: "https://auth.test/mcp" },
      { call: "remove", id: "definition-oauth", url: "" }
    ]);

    await identity.definitionAddMcp(
      { name: "good", url: "https://ok.test/v2", transport: "streamable-http" },
      "spec"
    );
    await identity.definitionRemoveMcp("broken", "spec");
    const two = await harness.send("echo:two", { contextId });
    expect((await harness.waitForTerminal(two.id)).text).toBe("two");
    expect((await identity.debugMcp(contextId)).slice(5)).toEqual([
      { call: "remove", id: "definition-good", url: "" },
      { call: "add", id: "definition-good", url: "https://ok.test/v2" },
      { call: "add", id: "definition-oauth", url: "https://auth.test/mcp" },
      { call: "remove", id: "definition-oauth", url: "" }
    ]);

    const three = await harness.send("echo:three", { contextId });
    expect((await harness.waitForTerminal(three.id)).text).toBe("three");
    const calls = await identity.debugMcp(contextId);
    expect(calls.slice(9)).toEqual([
      { call: "add", id: "definition-oauth", url: "https://auth.test/mcp" },
      { call: "remove", id: "definition-oauth", url: "" }
    ]);
    expect(calls.filter((c) => c.id === "own-mine")).toHaveLength(1);
  });
});
