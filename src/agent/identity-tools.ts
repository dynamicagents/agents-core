import { z } from "zod";
import type {
  CredentialEntry,
  Definition,
  DefinitionSkill,
  McpServerEntry,
  Outcome
} from "../contract/identity.js";

/**
 * The tools over the identity's shared state, defined once: a `think`
 * session offers them as its own tools, and the tool server offers them to a
 * CLI harness over MCP. Each runs on the identity, by RPC. A refusal throws its
 * reason, which the model reads as the call's error and can act on.
 *
 * The Definition has no owner: anyone talking to the agent may change it, and
 * the change applies from the next run of any of its conversations.
 */

/** What the tools reach the identity through. */
export interface IdentityToolTarget {
  definitionRead(): Promise<Definition>;
  definitionSetSoul(soul: string, by: string): Promise<Outcome>;
  definitionAddSkill(skill: DefinitionSkill, by: string): Promise<Outcome>;
  definitionRemoveSkill(name: string, by: string): Promise<Outcome>;
  definitionAddMcp(server: McpServerEntry, by: string): Promise<Outcome>;
  definitionRemoveMcp(name: string, by: string): Promise<Outcome>;
  credentialList(): Promise<CredentialEntry[]>;
  credentialRemove(entryId: string): Promise<Outcome>;
}

export interface IdentityTool<Input = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<Input>;
  /** Offered only to an agent whose auth kind is `"subscription"`. */
  subscriptionOnly?: boolean;
  /** `by` names the conversation the call came from. */
  run(target: IdentityToolTarget, by: string, input: Input): Promise<string>;
}

const nonBlank = z.string().regex(/\S/, { error: "must not be blank" });

const skillName = z
  .string()
  .describe(
    "The skill's name: lowercase letters, digits and hyphens. Its SKILL.md names it the same."
  );

/** A refusal is the call's error, worded for the model. */
function done(outcome: Outcome, said: string): string {
  if (!outcome.ok) throw new Error(outcome.reason);
  return said;
}

function identityTool<Input>(tool: IdentityTool<Input>): IdentityTool {
  return tool as IdentityTool;
}

export const IDENTITY_TOOLS: IdentityTool[] = [
  identityTool({
    name: "definition_read",
    description:
      "Read what you are: your soul (the instructions you work by), your skills with their files, and the MCP servers you connect to. Read it before changing any of them.",
    inputSchema: z.object({}),
    run: async (target) => JSON.stringify(await target.definitionRead())
  }),
  identityTool({
    name: "definition_set_soul",
    description:
      "Replace your soul, the instructions you work by, with new text. Only when the person asks you to change how you work: it applies to every conversation you have, from the next piece of work each one starts. Read your soul first and change only what they asked for.",
    inputSchema: z.object({
      soul: nonBlank.describe("The whole new soul.")
    }),
    run: async (target, by, { soul }) =>
      done(
        await target.definitionSetSoul(soul, by),
        "Your soul is changed, from the next piece of work each conversation starts."
      )
  }),
  identityTool({
    name: "definition_add_skill",
    description:
      "Add a skill in Agent Skills format, or replace the one of the same name. A skill is a folder: a SKILL.md with `name` and `description` frontmatter and its instructions, and any files beside it. It applies to every conversation you have, from the next piece of work each one starts.",
    inputSchema: z.object({
      name: skillName,
      files: z
        .array(
          z.object({
            path: nonBlank.describe(
              "Relative to the skill's folder: SKILL.md, or a file such as references/guide.md."
            ),
            content: z.string(),
            encoding: z
              .enum(["text", "base64"])
              .optional()
              .describe("base64 for a binary file. Defaults to text.")
          })
        )
        .min(1)
        .describe("Every file of the skill, SKILL.md among them.")
    }),
    run: async (target, by, skill) =>
      done(
        await target.definitionAddSkill(skill, by),
        `The skill "${skill.name}" is saved, from the next piece of work each conversation starts.`
      )
  }),
  identityTool({
    name: "definition_remove_skill",
    description:
      "Remove one of your skills. It is gone from every conversation you have, from the next piece of work each one starts.",
    inputSchema: z.object({ name: skillName }),
    run: async (target, by, { name }) =>
      done(
        await target.definitionRemoveSkill(name, by),
        `The skill "${name}" is removed.`
      )
  }),
  identityTool({
    name: "definition_add_mcp",
    description:
      "Connect to an MCP server, or change the one of the same name. Its tools are yours in every conversation, from the next piece of work each one starts. A URL only: anyone talking to you can read your servers, so never put a credential in one, as a key or token in its query or path any more than as a password.",
    inputSchema: z.object({
      name: z
        .string()
        .describe("What to call it: lowercase letters, digits and hyphens."),
      url: z
        .string()
        .describe(
          "The server's https URL, carrying no key, token or password."
        ),
      transport: z
        .enum(["streamable-http", "sse"])
        .optional()
        .describe("How it speaks MCP. Defaults to streamable-http.")
    }),
    run: async (target, by, { name, url, transport }) =>
      done(
        await target.definitionAddMcp(
          { name, url, transport: transport ?? "streamable-http" },
          by
        ),
        `The MCP server "${name}" is saved, from the next piece of work each conversation starts.`
      )
  }),
  identityTool({
    name: "definition_remove_mcp",
    description: "Disconnect one of your MCP servers, by name.",
    inputSchema: z.object({ name: z.string() }),
    run: async (target, by, { name }) =>
      done(
        await target.definitionRemoveMcp(name, by),
        `The MCP server "${name}" is removed.`
      )
  }),
  identityTool({
    name: "auth_list",
    description:
      "List the subscriptions you run on: each entry's id, label, when it was added and by whom, and whether it is active, spent until a time, or rejected.",
    inputSchema: z.object({}),
    subscriptionOnly: true,
    run: async (target) => {
      const entries = await target.credentialList();
      return entries.length > 0
        ? JSON.stringify(entries)
        : "No subscription is signed in.";
    }
  }),
  identityTool({
    name: "auth_logout",
    description:
      "Remove one subscription you run on, by its id from auth_list. Anyone may ask; confirm which one with them first.",
    inputSchema: z.object({ id: nonBlank.describe("The entry's id.") }),
    subscriptionOnly: true,
    run: async (target, _by, { id }) =>
      done(await target.credentialRemove(id), "That subscription is removed.")
  })
];

/** The tools an agent of this auth kind is offered. */
export function identityToolsFor(subscription: boolean): IdentityTool[] {
  return IDENTITY_TOOLS.filter((t) => subscription || !t.subscriptionOnly);
}
