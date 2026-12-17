import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { createAgentHarness } from "../testing/harness.js";
import type { DefinitionSkill } from "../contract/identity.js";
import { defaultsProblem } from "./definition.js";
import worker, {
  TEST_SOUL,
  THINK_TENANT,
  type TestEnv
} from "../../test/worker.js";

/**
 * The Definition an identity serves its sessions: the tenant's code defaults,
 * with each edit kept over them. The store's rules through the identity's RPCs,
 * and an edit reaching another conversation through the A2A edge.
 */

const testEnv = env as unknown as TestEnv;

function identity(name = `definition:${crypto.randomUUID()}`) {
  return getAgentByName(testEnv.TEST_AGENT, name);
}

function skill(name: string, body = "Do the thing."): DefinitionSkill {
  return {
    name,
    files: [
      {
        path: "SKILL.md",
        content: `---\nname: ${name}\ndescription: Use it for ${name}.\n---\n\n${body}\n`
      }
    ]
  };
}

const bodyOf = (s: DefinitionSkill | undefined) => s?.files[0]?.content ?? "";

describe("the Definition", () => {
  it("follows the defaults each deploy brings, until an edit keeps its own", async () => {
    const agent = await identity();
    expect(await agent.definitionRead()).toEqual({
      soul: TEST_SOUL,
      skills: [],
      mcpServers: []
    });

    await agent.debugSetDefaults({ soul: "v2", skills: [skill("alpha")] });
    let read = await agent.definitionRead();
    expect(read.soul).toBe("v2");
    expect(read.skills.map((s) => s.name)).toEqual(["alpha"]);

    expect(await agent.definitionSetSoul("mine", "spec")).toEqual({ ok: true });
    await agent.debugSetDefaults({
      soul: "v3",
      skills: [skill("alpha", "Do it better.")]
    });
    read = await agent.definitionRead();
    // The edited soul stays; the unedited skill follows the deploy.
    expect(read.soul).toBe("mine");
    expect(bodyOf(read.skills[0])).toContain("Do it better.");

    await agent.definitionAddSkill(skill("alpha", "My way."), "spec");
    await agent.debugSetDefaults({
      soul: "v4",
      skills: [skill("alpha", "Their way.")]
    });
    expect(bodyOf((await agent.definitionRead()).skills[0])).toContain(
      "My way."
    );
  });

  it("keeps a removed default removed, and deletes a removed addition", async () => {
    const agent = await identity();
    await agent.debugSetDefaults({
      soul: TEST_SOUL,
      skills: [skill("alpha")],
      mcpServers: [
        { name: "docs", url: "https://docs.test/mcp", transport: "sse" }
      ]
    });

    expect(await agent.definitionRemoveSkill("alpha", "spec")).toEqual({
      ok: true
    });
    expect(await agent.definitionRemoveMcp("docs", "spec")).toEqual({
      ok: true
    });
    await agent.debugSetDefaults({
      soul: TEST_SOUL,
      skills: [skill("alpha", "Changed upstream.")],
      mcpServers: [
        { name: "docs", url: "https://docs.test/v2", transport: "sse" }
      ]
    });
    expect(await agent.definitionRead()).toEqual({
      soul: TEST_SOUL,
      skills: [],
      mcpServers: []
    });

    await agent.definitionAddSkill(skill("beta"), "spec");
    expect((await agent.definitionRead()).skills.map((s) => s.name)).toEqual([
      "beta"
    ]);
    expect(await agent.definitionRemoveSkill("beta", "spec")).toEqual({
      ok: true
    });
    expect(await agent.definitionRemoveSkill("beta", "spec")).toEqual({
      ok: false,
      reason: expect.stringContaining("there is no skill named")
    });

    // Added again over its own tombstone, a default is the person's.
    await agent.definitionAddSkill(skill("alpha", "Back."), "spec");
    expect(bodyOf((await agent.definitionRead()).skills[0])).toContain("Back.");
  });

  it("refuses what it could not serve, with the reason, and stores nothing", async () => {
    const agent = await identity();
    const before = await agent.definitionRead();
    const refusals = [
      await agent.definitionSetSoul("  ", "spec"),
      await agent.definitionAddSkill({ name: "gamma", files: [] }, "spec"),
      await agent.definitionAddSkill(
        { ...skill("gamma"), name: "delta" },
        "spec"
      ),
      await agent.definitionAddSkill(
        {
          name: "gamma",
          files: [
            ...skill("gamma").files,
            { path: "../escape.md", content: "out" }
          ]
        },
        "spec"
      ),
      await agent.definitionAddMcp(
        { name: "docs", url: "http://docs.test/mcp", transport: "sse" },
        "spec"
      ),
      await agent.definitionAddMcp(
        {
          name: "Docs Server",
          url: "https://docs.test/mcp",
          transport: "sse"
        },
        "spec"
      )
    ];
    for (const outcome of refusals) {
      expect(outcome).toEqual({ ok: false, reason: expect.any(String) });
    }
    expect(await agent.definitionRead()).toEqual(before);
  });

  it("takes a binary file a harness can decode, and refuses one it could not", async () => {
    const agent = await identity();
    const binary = (content: string): DefinitionSkill => ({
      ...skill("gamma"),
      files: [
        ...skill("gamma").files,
        { path: "assets/logo.png", content, encoding: "base64" }
      ]
    });
    for (const content of ["not base64!", "abcde"]) {
      expect(await agent.definitionAddSkill(binary(content), "spec")).toEqual({
        ok: false,
        reason: '"assets/logo.png" is not base64'
      });
    }
    expect(
      await agent.definitionAddSkill(binary(btoa("\x89PNG")), "spec")
    ).toEqual({ ok: true });
  });

  it("refuses a server URL carrying a credential, without repeating it", async () => {
    const agent = await identity();
    const outcome = await agent.definitionAddMcp(
      {
        name: "docs",
        url: "https://reader:hunter2@docs.test/mcp",
        transport: "streamable-http"
      },
      "spec"
    );
    expect(outcome).toEqual({
      ok: false,
      reason: expect.stringContaining("no username or password")
    });
    expect(JSON.stringify(outcome)).not.toContain("hunter2");
    expect((await agent.definitionRead()).mcpServers).toEqual([]);
  });

  it("refuses a soul a session could not hold, though the identity's own row would take it", async () => {
    const agent = await identity();
    const outcome = await agent.definitionSetSoul(
      "x".repeat(8 * 1024 * 1024 - 1024),
      "spec"
    );
    expect(outcome).toEqual({
      ok: false,
      reason: expect.stringContaining("8 MiB")
    });
    expect((await agent.definitionRead()).soul).toBe(TEST_SOUL);
  });

  it("refuses defaults that no session could hold, before any run", () => {
    expect(defaultsProblem({ soul: "x".repeat(8 * 1024 * 1024) })).toMatch(
      /soul is larger than the 8 MiB/
    );
    const big = "x".repeat(7_000_000);
    expect(
      defaultsProblem({
        soul: TEST_SOUL,
        skills: [
          {
            ...skill("bulky"),
            files: [
              ...skill("bulky").files,
              ...["a", "b", "c", "d", "e"].map((n) => ({
                path: `references/${n}.md`,
                content: big
              }))
            ]
          }
        ]
      })
    ).toMatch(/larger than the 32 MiB/);
    expect(
      defaultsProblem({
        soul: TEST_SOUL,
        mcpServers: [
          {
            name: "long",
            url: `https://long.test/?q=${"x".repeat(8 * 1024 * 1024)}`,
            transport: "streamable-http"
          }
        ]
      })
    ).toMatch(/MCP server "long" is larger than the 8 MiB/);
    expect(defaultsProblem({ soul: TEST_SOUL, skills: [skill("fine")] })).toBe(
      null
    );
  });

  it("moves its version on an edit and on a deploy, and leaves out a Definition the caller holds", async () => {
    const agent = await identity();
    const first = await agent.harnessSnapshot();
    expect(first.definition?.soul).toBe(TEST_SOUL);
    expect(await agent.harnessSnapshot(first.version)).toEqual({
      version: first.version,
      memory: []
    });

    await agent.definitionSetSoul("edited", "spec");
    const edited = await agent.harnessSnapshot(first.version);
    expect(edited.version).not.toBe(first.version);
    expect(edited.definition?.soul).toBe("edited");

    await agent.debugSetDefaults({ soul: TEST_SOUL, skills: [skill("alpha")] });
    expect((await agent.harnessSnapshot()).version).not.toBe(edited.version);
  });
});

describe("a Definition's skills", () => {
  it("reach a conversation's model, from its next piece of work", async () => {
    const harness = createAgentHarness({
      worker,
      env: testEnv,
      tenant: THINK_TENANT,
      identity: {
        key: `definition:${crypto.randomUUID()}`,
        name: "Spec Caller",
        kind: "custom"
      }
    });
    using _ = harness.interceptGate();
    const contextId = crypto.randomUUID();
    const first = await harness.send("prompt?", { contextId });
    expect((await harness.waitForTerminal(first.id)).text).toContain(
      "No skills are available."
    );

    const agent = await identity(harness.callerScope);
    await agent.definitionAddSkill(
      skill("greeting", "Greet in Portuguese."),
      "spec"
    );
    const used = await harness.send("skill:greeting", { contextId });
    expect((await harness.waitForTerminal(used.id)).text).toContain(
      "Greet in Portuguese."
    );
  });
});

describe("a conversation that starts with skills in its Definition", () => {
  it("is shown them in its first system prompt, with no reminder", async () => {
    const harness = createAgentHarness({
      worker,
      env: testEnv,
      tenant: THINK_TENANT,
      identity: {
        key: `definition:${crypto.randomUUID()}`,
        name: "Spec Caller",
        kind: "custom"
      }
    });
    using _ = harness.interceptGate();
    const agent = await identity(harness.callerScope);
    await agent.definitionAddSkill(skill("greeting"), "spec");

    const first = await harness.send("prompt?", {
      contextId: crypto.randomUUID()
    });
    const [system, message] = (
      await harness.waitForTerminal(first.id)
    ).text.split("\n---\n");
    expect(system).toContain("- greeting: Use it for greeting.");
    expect(system).not.toContain("No skills are available.");
    expect(message).toBe("prompt?");
  });

  it("keeps the prompt it froze once it has answered, across an eviction", async () => {
    // From the first answer a change is Think's reminder, and the history that
    // says so has to be back before the prompt is built on a woken session.
    const harness = createAgentHarness({
      worker,
      env: testEnv,
      tenant: THINK_TENANT,
      identity: {
        key: `definition:${crypto.randomUUID()}`,
        name: "Spec Caller",
        kind: "custom"
      }
    });
    using _ = harness.interceptGate();
    const agent = await identity(harness.callerScope);
    await agent.definitionAddSkill(skill("greeting"), "spec");
    const contextId = crypto.randomUUID();
    const first = await harness.send("prompt?", { contextId });
    await harness.waitForTerminal(first.id);

    await agent.definitionAddSkill(skill("farewell"), "spec");
    // The session is the agent's facet, so it goes with it.
    await runInDurableObject(agent, (_instance, state) => {
      state.abort("cut");
    }).catch(() => {});

    const later = await harness.send("prompt?", { contextId });
    const [system, message] = (
      await harness.waitForTerminal(later.id)
    ).text.split("\n---\n");
    expect(system).toContain("- greeting: Use it for greeting.");
    expect(system).not.toContain("farewell");
    expect(message).toContain("- farewell: Use it for farewell.");
  });
});

describe("an edit one conversation makes", () => {
  it("reaches another conversation's next piece of work", async () => {
    const harness = createAgentHarness({
      worker,
      env: testEnv,
      tenant: THINK_TENANT,
      identity: {
        key: `definition:${crypto.randomUUID()}`,
        name: "Spec Caller",
        kind: "custom"
      }
    });
    using _ = harness.interceptGate();
    const [one, two] = [crypto.randomUUID(), crypto.randomUUID()];

    const before = await harness.send("prompt?", { contextId: two });
    expect((await harness.waitForTerminal(before.id)).text).toContain(
      TEST_SOUL
    );

    const edit = await harness.send("setsoul:You answer in haiku.", {
      contextId: one
    });
    expect((await harness.waitForTerminal(edit.id)).text).toMatch(
      /soul is changed/
    );
    const agent = await identity(harness.callerScope);
    expect((await agent.definitionRead()).soul).toBe("You answer in haiku.");

    const after = await harness.send("prompt?", { contextId: two });
    const seen = (await harness.waitForTerminal(after.id)).text;
    expect(seen).toContain("You answer in haiku.");
    expect(seen).not.toContain(TEST_SOUL);
  });
});
