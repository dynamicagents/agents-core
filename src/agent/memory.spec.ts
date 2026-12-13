import { describe, it, expect, vi } from "vitest";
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
 * newest write winning per file, over the version a write was made from where
 * it names one. The store's rules through `memoryCommit`, and a write in one
 * conversation read in another through the A2A edge.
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
    ).toEqual([
      { path: MEMORY_FILE, applied: true, writtenAt: expect.any(Number) }
    ]);
    expect(
      await agent.memoryCommit("session-b", [
        { path: MEMORY_FILE, content: "older", writtenAt: at + 1 }
      ])
    ).toEqual([
      {
        path: MEMORY_FILE,
        applied: false,
        reason: "a newer write of this file is held"
      }
    ]);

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
      { path: "notes/today.md", applied: true, writtenAt: expect.any(Number) },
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
      { path: "small.md", applied: true, writtenAt: expect.any(Number) },
      {
        path: "big.md",
        applied: false,
        reason: expect.stringContaining("8 MiB")
      },
      { path: "after.md", applied: true, writtenAt: expect.any(Number) }
    ]);
    expect((await agent.harnessSnapshot()).memory?.map((f) => f.path)).toEqual([
      "after.md",
      "small.md"
    ]);
  });

  it("applies a write only over the version it was made from, where it names one", async () => {
    const agent = await identity();
    const at = Date.now() - 10_000;
    const [made] = await agent.memoryCommit("a", [
      { path: MEMORY_FILE, content: "one", writtenAt: at, basedOn: null }
    ]);
    expect(made).toEqual({ path: MEMORY_FILE, applied: true, writtenAt: at });
    const [theirs] = await agent.memoryCommit("b", [
      { path: MEMORY_FILE, content: "two", writtenAt: at + 1, basedOn: at }
    ]);
    expect(theirs?.applied).toBe(true);

    // Newer than either, but made from the first: another write came between.
    const results = await agent.memoryCommit("a", [
      { path: MEMORY_FILE, content: "stale", writtenAt: at + 2, basedOn: at },
      { path: "new.md", content: "x", writtenAt: at + 2, basedOn: at },
      { path: "fresh.md", content: "y", writtenAt: at + 2, basedOn: null }
    ]);
    expect(results).toEqual([
      {
        path: MEMORY_FILE,
        applied: false,
        reason: expect.stringMatching(/another conversation changed/),
        current: { content: "two", writtenAt: at + 1 }
      },
      {
        path: "new.md",
        applied: false,
        reason: expect.any(String),
        current: null
      },
      { path: "fresh.md", applied: true, writtenAt: at + 2 }
    ]);
    expect(
      (await agent.harnessSnapshot()).memory?.find(
        (f) => f.path === MEMORY_FILE
      )?.content
    ).toBe("two");

    // Made from what is held, from a clock behind the one that wrote it.
    const [behind] = await agent.memoryCommit("a", [
      { path: MEMORY_FILE, content: "three", writtenAt: at, basedOn: at + 1 }
    ]);
    expect(behind).toEqual({
      path: MEMORY_FILE,
      applied: true,
      writtenAt: at + 2
    });

    // A deleted file reads as none.
    await agent.memoryCommit("b", [
      { path: "fresh.md", content: null, writtenAt: at + 3 }
    ]);
    const [again] = await agent.memoryCommit("a", [
      { path: "fresh.md", content: "z", writtenAt: at + 4, basedOn: null }
    ]);
    expect(again?.applied).toBe(true);
  });

  it("keeps memory and the Definition inside the one snapshot a session reads them in", async () => {
    const agent = await identity();
    const at = Date.now() - 10_000;
    const file = "x".repeat(7_000_000);
    const results = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const [result] = await agent.memoryCommit("s", [
        { path: `big-${n}.md`, content: file, writtenAt: at + n }
      ]);
      results.push(result?.applied);
    }
    expect(results).toEqual([true, true, true, true, false]);
    // The Definition cannot take the room memory holds either.
    expect(await agent.definitionSetSoul(file, "spec")).toEqual({
      ok: false,
      reason: expect.stringMatching(/32 MiB .* beside its memory/)
    });
    const snapshot = await agent.harnessSnapshot();
    expect(snapshot.memory).toHaveLength(4);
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

  it("refuses a conversation's write over a copy another has since changed, and shows it what memory now reads", async () => {
    const harness = tenant(THINK_TENANT);
    using _ = harness.interceptGate();
    const agent = await identity(harness.callerScope);
    await agent.memoryCommit("other", [
      { path: MEMORY_FILE, content: "first", writtenAt: Date.now() }
    ]);
    await agent.debugHoldSnapshots(true);

    const sent = await harness.send("remember-then-append:mine|appended");
    await vi.waitFor(
      async () => expect(await agent.debugSnapshots()).toHaveLength(1),
      { timeout: 10_000 }
    );
    // Another conversation writes after this run took its copy.
    await agent.memoryCommit("other", [
      { path: MEMORY_FILE, content: "theirs", writtenAt: Date.now() }
    ]);
    await agent.debugReleaseSnapshots();

    const [refused, appended] = (
      await harness.waitForTerminal(sent.id)
    ).text.split("\n---\n");
    expect(refused).toMatch(/another conversation changed memory/);
    expect(refused).toContain("theirs");
    expect(appended).toMatch(/Written to memory/);
    // The append built on what is stored, not on the text that was refused.
    expect(
      (await agent.harnessSnapshot()).memory?.find(
        (f) => f.path === MEMORY_FILE
      )?.content
    ).toBe("theirs\nappended");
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
