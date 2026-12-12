import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { createAgentHarness } from "../testing/harness.js";
import { MEMORY_FILE } from "../contract/identity.js";
import worker, {
  SUBSCRIPTION_TENANT,
  THINK_TENANT,
  type TestEnv
} from "../../test/worker.js";

/**
 * The memory an identity's sessions share: one store on the identity, the
 * newest write winning per file. The store's rules through `memoryCommit`, and
 * a write in one conversation read in another through the A2A edge.
 */

const testEnv = env as unknown as TestEnv;

function identity(name = `memory:${crypto.randomUUID()}`) {
  return getAgentByName(testEnv.TEST_AGENT, name);
}

function tenant(name: string) {
  return createAgentHarness({
    worker,
    env: testEnv,
    tenant: name,
    identity: {
      key: `memory:${crypto.randomUUID()}`,
      name: "Spec Caller",
      kind: "custom"
    }
  });
}

describe("an identity's memory", () => {
  it("keeps the newest write of a file, whichever arrives last", async () => {
    const agent = await identity();
    const at = Date.now() - 10_000;
    expect(
      await agent.memoryCommit("session-a", [
        { path: MEMORY_FILE, content: "newer", writtenAt: at + 2 }
      ])
    ).toEqual([{ path: MEMORY_FILE, applied: true }]);
    expect(
      await agent.memoryCommit("session-b", [
        { path: MEMORY_FILE, content: "older", writtenAt: at + 1 }
      ])
    ).toEqual([{ path: MEMORY_FILE, applied: false }]);

    expect((await agent.harnessSnapshot()).memory).toEqual([
      {
        path: MEMORY_FILE,
        content: "newer",
        writtenAt: at + 2,
        writtenBy: "session-a"
      }
    ]);
  });

  it("deletes a file by a newer empty write, and refuses a path outside its folder", async () => {
    const agent = await identity();
    const at = Date.now() - 10_000;
    await agent.memoryCommit("s", [
      { path: "notes/today.md", content: "x", writtenAt: at }
    ]);
    const results = await agent.memoryCommit("s", [
      { path: "notes/today.md", content: null, writtenAt: at + 1 },
      { path: "../outside.md", content: "x", writtenAt: at + 1 },
      { path: "/absolute.md", content: "x", writtenAt: at + 1 }
    ]);
    expect(results).toEqual([
      { path: "notes/today.md", applied: true },
      { path: "../outside.md", applied: false, reason: expect.any(String) },
      { path: "/absolute.md", applied: false, reason: expect.any(String) }
    ]);
    expect((await agent.harnessSnapshot()).memory).toEqual([]);
  });

  it("refuses a file too large to store, and keeps the writes beside it", async () => {
    const agent = await identity();
    const at = Date.now() - 10_000;
    const results = await agent.memoryCommit("s", [
      { path: "small.md", content: "kept", writtenAt: at },
      { path: "big.md", content: "x".repeat(8_500_000), writtenAt: at },
      { path: "after.md", content: "also kept", writtenAt: at }
    ]);
    expect(results).toEqual([
      { path: "small.md", applied: true },
      {
        path: "big.md",
        applied: false,
        reason: expect.stringContaining("8 MiB")
      },
      { path: "after.md", applied: true }
    ]);
    expect((await agent.harnessSnapshot()).memory?.map((f) => f.path)).toEqual([
      "after.md",
      "small.md"
    ]);
  });

  it("holds a write from a clock ahead of its own to its own time", async () => {
    const agent = await identity();
    await agent.memoryCommit("s", [
      { path: MEMORY_FILE, content: "ahead", writtenAt: Date.now() + 3_600_000 }
    ]);
    const [file] = (await agent.harnessSnapshot()).memory!;
    expect(file.writtenAt).toBeLessThanOrEqual(Date.now());
  });

  it("is shared by every conversation", async () => {
    const harness = tenant(THINK_TENANT);
    using _ = harness.interceptGate();
    const [one, two] = [crypto.randomUUID(), crypto.randomUUID()];

    const wrote = await harness.send("remember:The caller drinks tea.", {
      contextId: one
    });
    expect((await harness.waitForTerminal(wrote.id)).text).toMatch(
      /Written to memory/
    );
    const agent = await identity(harness.callerScope);
    expect((await agent.harnessSnapshot()).memory).toEqual([
      expect.objectContaining({
        path: MEMORY_FILE,
        content: "The caller drinks tea."
      })
    ]);

    const read = await harness.send("prompt?", { contextId: two });
    expect((await harness.waitForTerminal(read.id)).text).toContain(
      "The caller drinks tea."
    );
  });

  it("is absent from an identity that keeps none", async () => {
    const harness = tenant(SUBSCRIPTION_TENANT);
    using _ = harness.interceptGate();
    const agent = await getAgentByName(
      testEnv.SUBSCRIPTION_AGENT,
      harness.callerScope
    );
    expect((await agent.harnessSnapshot()).memory).toBeNull();
    expect(
      await agent.memoryCommit("s", [
        { path: MEMORY_FILE, content: "x", writtenAt: Date.now() }
      ])
    ).toEqual([
      {
        path: MEMORY_FILE,
        applied: false,
        reason: expect.stringMatching(/keeps no memory/)
      }
    ]);

    const read = await harness.send("prompt?");
    const seen = (await harness.waitForTerminal(read.id)).text;
    expect(seen).not.toMatch(/^MEMORY\b/m);
  });
});
