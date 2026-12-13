import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { TestAgent, TestEnv } from "../../test/worker.js";
import { verifyLink } from "../artifacts/link.js";
import { describeRepo, versionsOf } from "../artifacts/repo.js";
import type { ArtifactsBinding } from "../artifacts/binding.js";
import {
  ARTIFACT_DEFAULT_DAYS,
  ARTIFACT_MAX_DAYS,
  IdentityArtifacts
} from "./artifacts.js";

/**
 * The artifacts an identity writes: its RPCs' rules, against the simulator.
 * The tools that call them are driven through the tool server in
 * `../mcp/server.spec.ts`, and approvals through a real run in
 * `./agent.spec.ts`.
 */

const testEnv = env as unknown as TestEnv;
const binding = (testEnv as unknown as { ARTIFACTS: ArtifactsBinding })
  .ARTIFACTS;
const DAY = 24 * 60 * 60 * 1000;

function identity(name = `artifacts:${crypto.randomUUID()}`) {
  return testEnv.TEST_AGENT.get(testEnv.TEST_AGENT.idFromName(name));
}

async function made(
  agent: ReturnType<typeof identity>,
  content = "alpha beta gamma",
  input: { expiresInDays?: number; format?: "markdown" | "html" } = {}
) {
  const created = await agent.artifactCreate("spec", {
    title: "Plan",
    content,
    ...input
  });
  if (!created.ok) throw new Error(created.reason);
  return created;
}

describe("an identity's artifacts", () => {
  it("keeps one for the default unless told otherwise, up to a year from its creation", async () => {
    const agent = identity();
    const before = Date.now();
    const plain = await made(agent);
    expect(plain.expiresAt).toBeGreaterThanOrEqual(
      before + ARTIFACT_DEFAULT_DAYS * DAY
    );
    expect(plain.expiresAt).toBeLessThanOrEqual(
      Date.now() + ARTIFACT_DEFAULT_DAYS * DAY
    );
    const year = await made(agent, "x", { expiresInDays: ARTIFACT_MAX_DAYS });
    expect(year.expiresAt).toBeGreaterThanOrEqual(
      before + ARTIFACT_MAX_DAYS * DAY
    );
    for (const days of [0, ARTIFACT_MAX_DAYS + 1, 1.5]) {
      expect(
        await agent.artifactCreate("spec", {
          title: "Plan",
          content: "x",
          expiresInDays: days
        })
      ).toEqual({ ok: false, reason: expect.stringMatching(/1 to 365/) });
    }
  });

  it("refuses an edit from a version that is no longer live, naming the live one", async () => {
    const agent = identity();
    const { artifact, version: first } = await made(agent);
    const second = await agent.artifactEdit("spec", {
      artifact,
      base_version: first,
      edits: [{ old_text: "beta", new_text: "BETA" }]
    });
    expect(second.ok).toBe(true);
    const live = second.ok ? second.version : "";

    expect(
      await agent.artifactEdit("spec", {
        artifact,
        base_version: first,
        edits: [{ old_text: "gamma", new_text: "GAMMA" }]
      })
    ).toEqual({
      ok: false,
      reason: `${first} is not the live version: the live version is ${live}. Read it and make your edits against it.`
    });
  });

  it("applies each edit to the text the ones before it left, and only where its text occurs once", async () => {
    const agent = identity();
    const { artifact, version } = await made(agent, "one two two three");
    const edit = (edits: { old_text: string; new_text: string }[]) =>
      agent.artifactEdit("spec", { artifact, base_version: version, edits });

    expect(await edit([{ old_text: "two", new_text: "2" }])).toEqual({
      ok: false,
      reason: expect.stringMatching(/^edit 1: old_text occurs more than once/)
    });
    expect(
      await edit([
        { old_text: "one", new_text: "1" },
        { old_text: "four", new_text: "4" }
      ])
    ).toEqual({
      ok: false,
      reason: expect.stringMatching(/^edit 2: old_text occurs nowhere/)
    });
    // Neither refusal wrote anything: the base is still the live version.
    const applied = await edit([
      { old_text: "one", new_text: "zero" },
      { old_text: "zero two", new_text: "zero" }
    ]);
    expect(applied.ok).toBe(true);
    expect(await agent.artifactRead("spec", { artifact })).toMatchObject({
      text: "zero two three",
      version: applied.ok ? applied.version : ""
    });
  });

  it("reads any version it has, and refuses one it has not", async () => {
    const agent = identity();
    const { artifact, version: first } = await made(agent);
    const second = await agent.artifactEdit("spec", {
      artifact,
      base_version: first,
      edits: [{ old_text: "alpha", new_text: "ALPHA" }]
    });
    expect(
      await agent.artifactRead("spec", { artifact, version: first })
    ).toMatchObject({
      ok: true,
      version: first,
      live: second.ok ? second.version : "",
      text: "alpha beta gamma"
    });
    expect(
      await agent.artifactRead("spec", { artifact, version: "0".repeat(40) })
    ).toEqual({ ok: false, reason: expect.stringMatching(/has no version/) });
  });

  /** A link carries an artifact's id to whoever was handed it. */
  it("is its writer's to read and edit, never another identity's", async () => {
    const owner = identity();
    const stranger = identity();
    const { artifact, version } = await made(owner);
    expect(await stranger.artifactRead("spec", { artifact })).toEqual({
      ok: false,
      reason: expect.stringMatching(/no artifact of yours/)
    });
    expect(
      await stranger.artifactEdit("spec", {
        artifact,
        base_version: version,
        edits: [{ old_text: "alpha", new_text: "mine" }]
      })
    ).toEqual({
      ok: false,
      reason: expect.stringMatching(/no artifact of yours/)
    });
    expect(await owner.artifactRead("spec", { artifact })).toMatchObject({
      text: "alpha beta gamma"
    });
  });

  it("is deleted once it expires, and a read past that refused", async () => {
    const agent = identity();
    const short = await made(agent, "x", { expiresInDays: 1 });
    const long = await made(agent, "y", { expiresInDays: 3 });

    await agent.debugSweepArtifacts(Date.now() + 2 * DAY);

    expect(await versionsOf(binding, short.artifact)).toBeNull();
    expect(
      await agent.artifactRead("spec", { artifact: short.artifact })
    ).toEqual({
      ok: false,
      reason: expect.stringMatching(/no artifact of yours/)
    });
    expect(await versionsOf(binding, long.artifact)).toHaveLength(1);
  });

  /** The sweep runs weekly: expiry is read at every use, not left to it. */
  it("is refused the moment it expires, before the sweep deletes it", async () => {
    const agent = identity();
    const { artifact, version } = await made(agent);
    await runInDurableObject(agent, async (instance: TestAgent) => {
      instance.sql`UPDATE da_artifacts SET expires_at = ${Date.now() - 1}
        WHERE repo = ${artifact}`;
      expect(await instance.artifactStore.mayAsk(artifact, version)).toBe(
        false
      );
    });

    const refused = {
      ok: false,
      reason: expect.stringMatching(/no artifact of yours/)
    };
    expect(await agent.artifactRead("spec", { artifact })).toEqual(refused);
    expect(
      await agent.artifactEdit("spec", {
        artifact,
        base_version: version,
        edits: [{ old_text: "alpha", new_text: "late" }]
      })
    ).toEqual(refused);
    expect(await versionsOf(binding, artifact)).toHaveLength(1);
  });

  /**
   * A later answer relayed while an earlier one is about to push waits its
   * turn, rather than landing first and having the earlier one land on it.
   */
  it("records an artifact's approvals in the order their answers came", async () => {
    const agent = identity();
    const { artifact, version } = await made(agent);
    const edited = await agent.artifactEdit("spec", {
      artifact,
      base_version: version,
      edits: [{ old_text: "alpha", new_text: "omega" }]
    });
    if (!edited.ok) throw new Error(edited.reason);

    await runInDurableObject(agent, async (instance: TestAgent) => {
      let later: Promise<boolean> | undefined;
      const racing: ArtifactsBinding = {
        create: (name, options) => binding.create(name, options),
        delete: (name) => binding.delete(name),
        get: async (name) => {
          const handle = await binding.get(name);
          return {
            info: () => handle.info(),
            log: (options) => handle.log(options),
            readFile: (args) => handle.readFile(args),
            revokeToken: (token) => handle.revokeToken(token),
            [Symbol.dispose]: () => handle[Symbol.dispose]?.(),
            createToken: async (scope, ttl) => {
              if (!later) {
                later = store.approveOnce(
                  "job:r2:q1",
                  artifact,
                  edited.version,
                  "U02"
                );
                // Long enough for it to land, were it not waiting its turn.
                await Promise.race([
                  later,
                  new Promise((resolve) => setTimeout(resolve, 1_000))
                ]);
              }
              return handle.createToken(scope, ttl);
            }
          };
        }
      };
      const store = new IdentityArtifacts(
        (strings, ...values) => instance.sql(strings, ...values),
        {
          binding: () => racing,
          signingKey: () => testEnv.A2A_SIGNING_KEY,
          origin: () => undefined
        }
      );
      expect(
        await store.approveOnce("job:r1:q1", artifact, version, "U01")
      ).toBe(true);
      expect(await later).toBe(true);
    });
    expect(
      (await describeRepo(binding, artifact))?.approvals.map((a) => [
        a.version,
        a.by
      ])
    ).toEqual([
      [edited.version, "U02"],
      [version, "U01"]
    ]);
  });

  /** A link signed with a key since rotated opens nothing. */
  it("signs its link again for an approval asked after the key changed", async () => {
    const agent = identity();
    const { artifact, version } = await made(agent);
    await runInDurableObject(agent, async (instance: TestAgent) => {
      instance.sql`UPDATE da_artifacts SET link = 'e30.e30.c2ln'
        WHERE repo = ${artifact}`;
      expect(await instance.artifactStore.mayAsk(artifact, version)).toBe(true);
      const link = instance.artifactStore.linkToken(artifact)!;
      expect(await verifyLink(testEnv.A2A_SIGNING_KEY, link)).toMatchObject({
        kind: "document",
        repo: artifact
      });
    });
  });
});
