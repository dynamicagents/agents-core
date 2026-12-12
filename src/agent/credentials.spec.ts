import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { TestEnv } from "../../test/worker.js";

/**
 * The subscription pool an identity on subscriptions holds, through its RPCs:
 * what egress leases from, and what a person adds to and removes from.
 */

const testEnv = env as unknown as TestEnv;

function pool() {
  return getAgentByName(
    testEnv.SUBSCRIPTION_AGENT,
    `credentials:${crypto.randomUUID()}`
  );
}

const add = async (agent: Awaited<ReturnType<typeof pool>>, secret: string) => {
  const added = await agent.credentialAdd({
    secret,
    label: `entry ${secret.length}`,
    addedBy: "spec"
  });
  if (!added.ok) throw new Error(added.reason);
  return added;
};

describe("the credential pool", () => {
  it("adds a secret once, and never replaces an entry by adding", async () => {
    const agent = await pool();
    const first = await add(agent, "secret-one");
    expect(first).toEqual({ ok: true, id: expect.any(String), added: true });
    expect(await add(agent, "secret-one")).toEqual({
      ok: true,
      id: first.id,
      added: false
    });
    await add(agent, "secret-two-long");

    const listed = await agent.credentialList();
    expect(listed.map((e) => e.label)).toEqual(["entry 10", "entry 15"]);
    expect(JSON.stringify(listed)).not.toMatch(/secret/);
  });

  it("removes the entry chosen, and only that one", async () => {
    const agent = await pool();
    const one = await add(agent, "secret-one");
    const two = await add(agent, "secret-two");
    expect(await agent.credentialRemove(one.id)).toEqual({ ok: true });
    expect((await agent.credentialList()).map((e) => e.id)).toEqual([two.id]);
    expect(await agent.credentialRemove(one.id)).toEqual({
      ok: false,
      reason: expect.any(String)
    });
  });

  it("leases past a spent entry, and says when the earliest comes back", async () => {
    const agent = await pool();
    await add(agent, "secret-one");
    await add(agent, "secret-two");

    const first = await agent.credentialLead();
    if (!first.ok) throw new Error("no lead");
    expect(first.token).toBe("secret-one");
    const resetAt = Date.now() + 60_000;
    const next = await agent.credentialSpend(first.id, resetAt);
    if (!next.ok) throw new Error("no second lead");
    expect(next.token).toBe("secret-two");

    // A mark only moves later.
    await agent.credentialSpend(first.id, resetAt - 30_000);
    expect(await agent.credentialSpend(next.id, resetAt + 60_000)).toEqual({
      ok: false,
      retryAt: resetAt
    });

    expect(await agent.credentialReject(first.id)).toEqual({
      ok: false,
      retryAt: resetAt + 60_000
    });
    expect(await agent.credentialReject(next.id)).toEqual({ ok: false });
    expect((await agent.credentialList()).map((e) => e.status.state)).toEqual([
      "rejected",
      "rejected"
    ]);

    const reopened = await agent.credentialReopen();
    expect(reopened.ok && reopened.token).toBe("secret-one");
  });

  it("ignores a refusal of a secret replaced since, and keeps the entry's place", async () => {
    const agent = await pool();
    const one = await add(agent, "secret-one");
    await add(agent, "secret-two");
    const stale = await agent.credentialLead();
    if (!stale.ok) throw new Error("no lead");

    expect(await agent.credentialReplace(one.id, "secret-one-b")).toEqual({
      ok: true
    });
    const after = await agent.credentialReject(stale.id);
    expect(after).toEqual(
      expect.objectContaining({ ok: true, index: 0, token: "secret-one-b" })
    );
    expect(await agent.credentialReplace(one.id, "secret-two")).toEqual({
      ok: false,
      reason: expect.any(String)
    });
  });

  it("is refused on an identity that runs on an API key", async () => {
    const agent = await getAgentByName(
      testEnv.TEST_AGENT,
      `credentials:${crypto.randomUUID()}`
    );
    const refused = { ok: false, reason: expect.stringMatching(/API key/) };
    expect(await agent.credentialLead()).toEqual(refused);
    expect(
      await agent.credentialAdd({ secret: "s", label: "l", addedBy: "spec" })
    ).toEqual(refused);
    expect(await agent.credentialList()).toEqual([]);
  });
});
