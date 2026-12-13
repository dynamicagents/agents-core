import { z } from "zod";
import type {
  CredentialEntry,
  Definition,
  DefinitionSkill,
  McpServerEntry,
  Outcome
} from "../contract/identity.js";
import {
  ARTIFACT_DEFAULT_DAYS,
  ARTIFACT_MAX_DAYS,
  type ArtifactCreated,
  type ArtifactEditInput,
  type ArtifactRead,
  type Refusal
} from "./artifacts.js";

/**
 * The tools over the identity's shared state, defined once: a `think`
 * session offers them as its own tools, and the tool server offers them to a
 * CLI harness over MCP. Each runs on the identity, by RPC. A refusal throws its
 * reason, which the model reads as the call's error and can act on.
 *
 * The Definition has no owner: anyone talking to the agent may change it, and
 * the change applies from the next run of any of its conversations. An
 * artifact is the identity's, so every conversation of it may edit one.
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
  artifactCreate(
    by: string,
    input: {
      title: string;
      content: string;
      format?: "markdown" | "html";
      expiresInDays?: number;
    }
  ): Promise<ArtifactCreated | Refusal>;
  artifactEdit(
    by: string,
    input: ArtifactEditInput
  ): Promise<{ ok: true; version: string } | Refusal>;
  artifactRead(
    by: string,
    input: { artifact: string; version?: string }
  ): Promise<ArtifactRead | Refusal>;
}

/**
 * Reads a file of the conversation's workspace as its agent would: the bytes,
 * or why not (missing, a directory, outside the workspace, over `maxBytes`).
 */
export type ToolFileReader = (
  path: string,
  maxBytes: number
) => Promise<{ ok: true; bytes: Uint8Array } | Refusal>;

/**
 * The most a file given to `artifact_create` may hold. A document a person
 * reads, and the read crosses the workspace's RPC whole, so a build output or
 * a log named by mistake is refused rather than carried.
 */
export const ARTIFACT_FILE_MAX_BYTES = 1024 * 1024;

const ARTIFACT_CREATE = "artifact_create";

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

/** A result, or its refusal as the call's error. */
function held<T extends { ok: true }>(result: T | Refusal): Omit<T, "ok"> {
  if (!result.ok) throw new Error(result.reason);
  const { ok: _, ...rest } = result;
  return rest;
}

function identityTool<Input>(tool: IdentityTool<Input>): IdentityTool {
  return tool as IdentityTool;
}

const artifactFormat = z
  .enum(["markdown", "html"])
  .optional()
  .describe("markdown, the default, or html.");

const artifactExpiry = z
  .number()
  .int()
  .min(1)
  .max(ARTIFACT_MAX_DAYS)
  .optional()
  .describe(
    `How many days to keep it, ${ARTIFACT_DEFAULT_DAYS} unless the person needs it longer.`
  );

const ARTIFACT_CREATE_DESCRIPTION = `Make a document for the person, such as a plan or a report: you get its id, its first version and a link to give them. Markdown unless you say html; an HTML document's scripts run sandboxed, with no access to the page or the person's session. It is kept ${ARTIFACT_DEFAULT_DAYS} days unless you say otherwise, up to ${ARTIFACT_MAX_DAYS}, counted from now: edits do not extend it.`;

/**
 * `artifact_create`, whose document is `content`; with `files`, it is
 * `content` or the `path` of a file in the workspace, exactly one of them.
 */
function artifactCreate(files?: ToolFileReader): IdentityTool {
  const create = async (
    target: IdentityToolTarget,
    by: string,
    input: {
      title: string;
      content: string;
      format?: "markdown" | "html";
      expires_in_days?: number;
    }
  ) => {
    const created = held(
      await target.artifactCreate(by, {
        title: input.title,
        content: input.content,
        ...(input.format ? { format: input.format } : {}),
        ...(input.expires_in_days !== undefined
          ? { expiresInDays: input.expires_in_days }
          : {})
      })
    );
    return JSON.stringify({
      ...created,
      expiresAt: new Date(created.expiresAt).toISOString()
    });
  };
  if (!files) {
    return identityTool({
      name: ARTIFACT_CREATE,
      description: ARTIFACT_CREATE_DESCRIPTION,
      inputSchema: z.object({
        title: nonBlank.describe("What it is, in a few words."),
        content: nonBlank.describe("The whole document."),
        format: artifactFormat,
        expires_in_days: artifactExpiry
      }),
      run: create
    });
  }
  return identityTool({
    name: ARTIFACT_CREATE,
    description: `${ARTIFACT_CREATE_DESCRIPTION} Give the document as content, or as the path of a file in your workspace that holds it.`,
    inputSchema: z.object({
      title: nonBlank.describe("What it is, in a few words."),
      content: nonBlank
        .optional()
        .describe("The whole document. Give this or path."),
      path: nonBlank
        .optional()
        .describe(
          `A file in your workspace holding the whole document, as UTF-8 text of at most ${ARTIFACT_FILE_MAX_BYTES} bytes. Give this or content.`
        ),
      format: artifactFormat,
      expires_in_days: artifactExpiry
    }),
    run: async (target, by, { content, path, ...rest }) => {
      if ((content === undefined) === (path === undefined)) {
        throw new Error("give the document as content or as path, not both");
      }
      return create(target, by, {
        ...rest,
        content: content ?? (await fileText(files, path!))
      });
    }
  });
}

/** The file's text, or why it cannot be a document. */
async function fileText(files: ToolFileReader, path: string): Promise<string> {
  const read = await files(path, ARTIFACT_FILE_MAX_BYTES);
  if (!read.ok) throw new Error(read.reason);
  if (read.bytes.byteLength > ARTIFACT_FILE_MAX_BYTES) {
    throw new Error(`${path} is over ${ARTIFACT_FILE_MAX_BYTES} bytes`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      read.bytes
    );
  } catch {
    throw new Error(`${path} is not UTF-8 text`);
  }
  if (!/\S/.test(text)) throw new Error(`${path} is empty`);
  return text;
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
  artifactCreate(),
  identityTool({
    name: "artifact_edit",
    description:
      "Change an artifact you made by replacing text in its live version, which makes the next version. Each old_text must occur exactly once in the text as the edits before it leave it: include enough of what surrounds it to make it unique. base_version is the live version, as your last create, edit or read gave it; if another conversation edited it since, the edit is refused naming the live one, so read that and edit again. A version approved stays approved, and the new one needs approving again.",
    inputSchema: z.object({
      artifact: nonBlank.describe("The artifact's id."),
      base_version: nonBlank.describe("The live version you are editing."),
      edits: z
        .array(
          z.object({
            old_text: nonBlank.describe("Text to replace, exactly as it is."),
            new_text: z.string().describe("What replaces it; empty deletes it.")
          })
        )
        .min(1)
        .describe("Applied in order.")
    }),
    run: async (target, by, input) => {
      const { version } = held(await target.artifactEdit(by, input));
      return `Saved as version ${version}.`;
    }
  }),
  identityTool({
    name: "artifact_read",
    description:
      "Read an artifact you made: its text, its versions newest first, the live one and the approved one. Read the live version before you edit it.",
    inputSchema: z.object({
      artifact: nonBlank.describe("The artifact's id."),
      version: nonBlank
        .optional()
        .describe("A version to read instead of the live one.")
    }),
    run: async (target, by, { artifact, version }) =>
      JSON.stringify(
        held(
          await target.artifactRead(by, {
            artifact,
            ...(version ? { version } : {})
          })
        )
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

/**
 * The tools an agent of this auth kind is offered. With `files`, the
 * conversation has a workspace, and `artifact_create` may take a file from it.
 */
export function identityToolsFor(
  subscription: boolean,
  files?: ToolFileReader
): IdentityTool[] {
  return IDENTITY_TOOLS.filter((t) => subscription || !t.subscriptionOnly).map(
    (t) => (files && t.name === ARTIFACT_CREATE ? artifactCreate(files) : t)
  );
}
