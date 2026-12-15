import { describe, it, expect, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { createAgentHarness } from "../testing/harness.js";
import worker, { THINK_TENANT, type TestEnv } from "../../test/worker.js";
import { SessionSnapshot } from "./session-snapshot.js";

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
  it("drops the auth column a table made by an older session holds, once, and then writes", async () => {
    const stub = testEnv.TEST_AGENT.get(
      testEnv.TEST_AGENT.idFromName(`snapshot:${crypto.randomUUID()}`)
    );
    const columns = await runInDurableObject(stub, (instance, state) => {
      const agent = instance as unknown as {
        sql: ConstructorParameters<typeof SessionSnapshot>[0];
      };
      agent.sql`CREATE TABLE da_session_snapshot (
        k INTEGER PRIMARY KEY CHECK (k = 1),
        run_id TEXT NOT NULL,
        identity_json TEXT NOT NULL,
        version TEXT NOT NULL,
        auth TEXT NOT NULL,
        memory_on INTEGER NOT NULL,
        prepared INTEGER NOT NULL DEFAULT 0,
        taken_at INTEGER NOT NULL
      )`;
      agent.sql`INSERT INTO da_session_snapshot
        VALUES (1, 'old', '{}', 'v0', 'api', 0, 1, 0)`;
      const open = () =>
        new SessionSnapshot(
          (s, ...v) => agent.sql(s, ...v),
          (run) => state.storage.transactionSync(run)
        );
      const snapshot = open();
      expect(snapshot.runId()).toBe("old");
      snapshot.take(
        "r1",
        { binding: "TEST_AGENT", name: "n" },
        { version: "v1", memory: [] }
      );
      // A second session's store over the same storage finds nothing to drop.
      expect(open().version()).toBe("v1");
      return agent.sql<{ name: string }>`
        SELECT name FROM pragma_table_info('da_session_snapshot')`.map(
        (c) => c.name
      );
    });
    expect(columns).not.toContain("auth");
    expect(columns).toContain("memory_on");
  });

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
    // A server that failed or wants OAuth is removed again: the SDK registered
    // it before trying, and would restore it at the next start.
    expect((await identity.debugMcp(contextId)).slice(1)).toEqual([
      { call: "add", id: "definition-broken", url: "https://fail.test/mcp" },
      { call: "remove", id: "definition-broken", url: "" },
      { call: "add", id: "definition-good", url: "https://ok.test/mcp" },
      { call: "add", id: "definition-oauth", url: "https://auth.test/mcp" },
      { call: "remove", id: "definition-oauth", url: "" }
    ]);
    expect(await identity.debugMcpRegistered(contextId)).toEqual([
      "definition-good",
      "own-mine"
    ]);

    await identity.definitionAddMcp(
      { name: "good", url: "https://ok.test/v2", transport: "streamable-http" },
      "spec"
    );
    await identity.definitionAddMcp(
      { name: "broken", url: "https://ok.test/fixed", transport: "sse" },
      "spec"
    );
    const two = await harness.send("echo:two", { contextId });
    expect((await harness.waitForTerminal(two.id)).text).toBe("two");
    expect((await identity.debugMcp(contextId)).slice(6)).toEqual([
      { call: "remove", id: "definition-good", url: "" },
      { call: "add", id: "definition-broken", url: "https://ok.test/fixed" },
      { call: "add", id: "definition-good", url: "https://ok.test/v2" },
      { call: "add", id: "definition-oauth", url: "https://auth.test/mcp" },
      { call: "remove", id: "definition-oauth", url: "" }
    ]);

    await identity.definitionRemoveMcp("broken", "spec");
    const three = await harness.send("echo:three", { contextId });
    expect((await harness.waitForTerminal(three.id)).text).toBe("three");
    const calls = await identity.debugMcp(contextId);
    expect(calls.slice(11)).toEqual([
      { call: "remove", id: "definition-broken", url: "" },
      { call: "add", id: "definition-oauth", url: "https://auth.test/mcp" },
      { call: "remove", id: "definition-oauth", url: "" }
    ]);
    expect(await identity.debugMcpRegistered(contextId)).toEqual([
      "definition-good",
      "own-mine"
    ]);
    expect(calls.filter((c) => c.id === "own-mine")).toHaveLength(1);
  });

  it("is read once when two turns of a run start together", async () => {
    const { harness, agent } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();
    const identity = await agent();
    await identity.debugHoldSnapshots();

    const sent = await harness.send("echo:together", { contextId });
    await vi.waitFor(
      async () => expect(await identity.debugSnapshots()).toHaveLength(1),
      { timeout: 10_000 }
    );
    // The same open turn submitted again while the first read is held: it
    // waits for that read rather than taking one of its own. A read of its own
    // would be the second entry below.
    const again = identity.debugResumeOpenTurns(contextId);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await identity.debugReleaseSnapshots();
    await again;

    expect((await harness.waitForTerminal(sent.id)).text).toBe("together");
    expect(await identity.debugSnapshots()).toEqual([null]);
  });

  it("keeps a server that would not come off, and connects nothing in its place until it does", async () => {
    const { harness, agent } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();
    const identity = await agent();
    const add = (url: string) =>
      identity.definitionAddMcp(
        { name: "stuck", url, transport: "streamable-http" },
        "spec"
      );
    const run = async (text: string) => {
      const sent = await harness.send(`echo:${text}`, { contextId });
      expect((await harness.waitForTerminal(sent.id)).text).toBe(text);
    };

    await add("https://ok.test/a");
    await run("one");
    expect((await identity.debugMcp(contextId)).length).toBe(1);

    await identity.debugMcpStuck(contextId, "definition-stuck", true);
    await add("https://ok.test/b");
    await run("two");
    expect((await identity.debugMcp(contextId)).slice(1)).toEqual([
      { call: "remove", id: "definition-stuck", url: "" }
    ]);

    await identity.debugMcpStuck(contextId, "definition-stuck", false);
    await run("three");
    expect((await identity.debugMcp(contextId)).slice(2)).toEqual([
      { call: "remove", id: "definition-stuck", url: "" },
      { call: "add", id: "definition-stuck", url: "https://ok.test/b" }
    ]);
  });

  it("removes a server that failed and would not come off, then tries it again", async () => {
    const { harness, agent } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();
    const identity = await agent();
    const run = async (text: string) => {
      const sent = await harness.send(`echo:${text}`, { contextId });
      expect((await harness.waitForTerminal(sent.id)).text).toBe(text);
    };
    await identity.definitionAddMcp(
      { name: "flaky", url: "https://fail.test/x", transport: "sse" },
      "spec"
    );
    await run("one");
    await identity.debugMcpStuck(contextId, "definition-flaky", true);
    await identity.definitionAddMcp(
      { name: "flaky", url: "https://fail.test/y", transport: "sse" },
      "spec"
    );
    await run("two");
    expect(await identity.debugMcpRegistered(contextId)).toEqual([
      "definition-flaky"
    ]);

    // The same URL as the failed one held: removed and tried again all the
    // same, since what is held never connected.
    await identity.debugMcpStuck(contextId, "definition-flaky", false);
    await run("three");
    expect((await identity.debugMcp(contextId)).slice(4)).toEqual([
      { call: "remove", id: "definition-flaky", url: "" },
      { call: "add", id: "definition-flaky", url: "https://fail.test/y" },
      { call: "remove", id: "definition-flaky", url: "" }
    ]);
    expect(await identity.debugMcpRegistered(contextId)).toEqual([]);
  });

  it("holds a soul near a row's limit beside a large server list", async () => {
    const { harness, agent } = tenant();
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();
    const identity = await agent();
    expect(
      await identity.definitionSetSoul("s".repeat(8_000_000), "spec")
    ).toEqual({ ok: true });
    expect(
      await identity.definitionAddMcp(
        {
          name: "long",
          url: `https://ok.test/${"p".repeat(600_000)}`,
          transport: "streamable-http"
        },
        "spec"
      )
    ).toEqual({ ok: true });

    const sent = await harness.send("echo:held", { contextId });
    expect((await harness.waitForTerminal(sent.id)).text).toBe("held");
  });
});
