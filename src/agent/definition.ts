import {
  parseSkill,
  parseSkillName,
  parseSkillResourcePath
} from "agents/skills";
import type {
  Definition,
  DefinitionDefaults,
  DefinitionSkill,
  McpServerEntry,
  Outcome,
  SkillFile
} from "../contract/identity.js";
import {
  isTooBig,
  ROW_LIMIT,
  ROW_LIMIT_BYTES,
  type Sql,
  type Transaction
} from "../ledger.js";

/**
 * The identity's Definition: the edits people made, stored over the tenant's
 * defaults in code. The defaults are read on every resolve and never copied,
 * so an unedited soul, skill or server follows each deploy; an edited one is
 * a row here and keeps its edit; a removed default is a tombstone, and stays
 * removed whatever a later deploy says.
 *
 * `CREATE TABLE IF NOT EXISTS`, and storage outlives a deploy: the schema may
 * only grow in ways that statement covers (see `./step-jobs.ts`).
 */

/**
 * Room in a row for what is not the value. A session keeps the soul and each
 * skill file in a row of its own, beside a key and short columns.
 */
const ROW_OVERHEAD_BYTES = 4 * 1024;

/**
 * What one RPC may carry, and a session reads the whole Definition in one:
 * past it, no run of any session could start.
 */
export const SNAPSHOT_LIMIT_BYTES = 32 * 1024 * 1024;

/** How a refusal names {@link SNAPSHOT_LIMIT_BYTES}. */
export const SNAPSHOT_LIMIT = "32 MiB";

const SKILL_FILE = "SKILL.md";

/** An MCP server's name: what the agent and the person call it by. */
const MCP_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

type Kind = "soul" | "skill" | "mcp";

interface StoredEdit {
  kind: string;
  name: string;
  state: string;
  value: string | null;
}

export class DefinitionStore {
  #ensured = false;

  constructor(
    private readonly sql: Sql,
    private readonly transaction: Transaction
  ) {}

  #ensure(): void {
    if (this.#ensured) return;
    // `value` is the soul's text or a server's JSON; a skill's files are rows
    // of their own, and a tombstone has none.
    this.sql`CREATE TABLE IF NOT EXISTS da_definition (
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      state TEXT NOT NULL,
      value TEXT,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      PRIMARY KEY (kind, name)
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_definition_files (
      skill TEXT NOT NULL,
      path TEXT NOT NULL,
      content TEXT NOT NULL,
      encoding TEXT NOT NULL,
      PRIMARY KEY (skill, path)
    )`;
    this.#ensured = true;
  }

  /** The Definition: the defaults, with every edit over them. */
  resolve(defaults: DefinitionDefaults): Definition {
    this.#ensure();
    const edits = new Map<string, StoredEdit>();
    for (const row of this.sql<StoredEdit>`
      SELECT kind, name, state, value FROM da_definition ORDER BY name`) {
      edits.set(`${row.kind}:${row.name}`, row);
    }
    const soul = edits.get("soul:");
    return {
      soul:
        soul?.state === "set" && soul.value !== null
          ? soul.value
          : defaults.soul,
      skills: this.#merge("skill", defaults.skills ?? [], edits, (name) => ({
        name,
        files: this.#files(name)
      })),
      mcpServers: this.#merge(
        "mcp",
        defaults.mcpServers ?? [],
        edits,
        (_name, value) => JSON.parse(value ?? "null") as McpServerEntry
      )
    };
  }

  /** The defaults in their order, each edit applied, then the additions by name. */
  #merge<T extends { name: string }>(
    kind: Kind,
    defaults: T[],
    edits: Map<string, StoredEdit>,
    read: (name: string, value: string | null) => T
  ): T[] {
    const out: T[] = [];
    const named = new Set<string>();
    for (const item of defaults) {
      named.add(item.name);
      const edit = edits.get(`${kind}:${item.name}`);
      if (!edit) out.push(item);
      else if (edit.state === "set") out.push(read(item.name, edit.value));
    }
    for (const edit of edits.values()) {
      if (edit.kind !== kind || edit.state !== "set" || named.has(edit.name)) {
        continue;
      }
      out.push(read(edit.name, edit.value));
    }
    return out;
  }

  #files(skill: string): SkillFile[] {
    return this.sql<{ path: string; content: string; encoding: string }>`
      SELECT path, content, encoding FROM da_definition_files
      WHERE skill = ${skill} ORDER BY path`.map((row) => ({
      path: row.path,
      content: row.content,
      encoding: row.encoding === "base64" ? "base64" : "text"
    }));
  }

  /**
   * `reserved` is what memory takes of a session's snapshot, here and in the
   * other edits: the Definition has the rest.
   */
  setSoul(
    soul: string,
    by: string,
    defaults: DefinitionDefaults,
    reserved: number
  ): Outcome {
    if (!soul.trim()) return refuse("a soul cannot be empty");
    const tooBig = this.#tooBig(defaults, reserved, (d) => ({ ...d, soul }));
    if (tooBig) return refuse(tooBig);
    return this.#write(() => this.#upsert("soul", "", "set", soul, by));
  }

  /** Add a skill, or replace the one of that name, the default's included. */
  addSkill(
    skill: DefinitionSkill,
    by: string,
    defaults: DefinitionDefaults,
    reserved: number
  ): Outcome {
    const invalid = skillProblem(skill);
    if (invalid) return refuse(invalid);
    const tooBig = this.#tooBig(defaults, reserved, (d) => ({
      ...d,
      skills: [...d.skills.filter((s) => s.name !== skill.name), skill]
    }));
    if (tooBig) return refuse(tooBig);
    return this.#write(() => {
      this.#upsert("skill", skill.name, "set", null, by);
      this.sql`DELETE FROM da_definition_files WHERE skill = ${skill.name}`;
      for (const file of skill.files) {
        this
          .sql`INSERT INTO da_definition_files (skill, path, content, encoding)
          VALUES (${skill.name}, ${file.path}, ${file.content},
            ${file.encoding ?? "text"})`;
      }
    });
  }

  removeSkill(name: string, by: string, defaults: DefinitionDefaults): Outcome {
    return this.#remove("skill", name, by, defaults.skills ?? [], () => {
      this.sql`DELETE FROM da_definition_files WHERE skill = ${name}`;
    });
  }

  /** Add an MCP server, or replace the one of that name. */
  addMcp(
    server: McpServerEntry,
    by: string,
    defaults: DefinitionDefaults,
    reserved: number
  ): Outcome {
    const invalid = mcpProblem(server);
    if (invalid) return refuse(invalid);
    const entry: McpServerEntry = {
      name: server.name,
      url: server.url,
      transport: server.transport
    };
    const tooBig = this.#tooBig(defaults, reserved, (d) => ({
      ...d,
      mcpServers: [...d.mcpServers.filter((m) => m.name !== entry.name), entry]
    }));
    if (tooBig) return refuse(tooBig);
    const value = JSON.stringify(entry);
    return this.#write(() =>
      this.#upsert("mcp", server.name, "set", value, by)
    );
  }

  removeMcp(name: string, by: string, defaults: DefinitionDefaults): Outcome {
    return this.#remove("mcp", name, by, defaults.mcpServers ?? []);
  }

  /**
   * A default is tombstoned, so a deploy does not bring it back; an addition
   * is deleted. Removing what is not there is refused, by name.
   */
  #remove(
    kind: "skill" | "mcp",
    name: string,
    by: string,
    defaults: { name: string }[],
    clear?: () => void
  ): Outcome {
    this.#ensure();
    const isDefault = defaults.some((d) => d.name === name);
    const row = this.sql<{ state: string }>`
      SELECT state FROM da_definition WHERE kind = ${kind} AND name = ${name}`[0];
    const present = row ? row.state === "set" : isDefault;
    if (!present) {
      return refuse(
        `there is no ${kind === "skill" ? "skill" : "MCP server"} named "${name}"`
      );
    }
    return this.#write(() => {
      clear?.();
      if (isDefault) this.#upsert(kind, name, "removed", null, by);
      else {
        this
          .sql`DELETE FROM da_definition WHERE kind = ${kind} AND name = ${name}`;
      }
    });
  }

  /**
   * Why the Definition `edit` makes could not reach a session, or `null`:
   * checked before the write, since past either limit no run of any session
   * could start, and a write that fits SQLite here may not fit a session's row.
   */
  #tooBig(
    defaults: DefinitionDefaults,
    reserved: number,
    edit: (definition: Definition) => Definition
  ): string | null {
    return sizeProblem(edit(this.resolve(defaults)), reserved);
  }

  #upsert(
    kind: Kind,
    name: string,
    state: "set" | "removed",
    value: string | null,
    by: string
  ): void {
    this
      .sql`INSERT INTO da_definition (kind, name, state, value, updated_at, updated_by)
      VALUES (${kind}, ${name}, ${state}, ${value}, ${Date.now()}, ${by})
      ON CONFLICT (kind, name) DO UPDATE SET state = excluded.state,
        value = excluded.value, updated_at = excluded.updated_at,
        updated_by = excluded.updated_by`;
  }

  /** One edit, all or nothing; a value over SQLite's limit is a refusal. */
  #write(edit: () => void): Outcome {
    this.#ensure();
    try {
      this.transaction(edit);
      return { ok: true };
    } catch (err) {
      if (isTooBig(err)) return refuse(`it is larger than ${ROW_LIMIT}`);
      throw err;
    }
  }
}

/** Why a set of defaults cannot be the base of a Definition, or `null`. */
export function defaultsProblem(defaults: DefinitionDefaults): string | null {
  if (typeof defaults.soul !== "string" || !defaults.soul.trim()) {
    return "the soul is empty";
  }
  for (const [kind, items, check] of [
    ["skill", defaults.skills ?? [], skillProblem],
    ["MCP server", defaults.mcpServers ?? [], mcpProblem]
  ] as const) {
    const seen = new Set<string>();
    for (const item of items) {
      const problem = (check as (i: typeof item) => string | null)(item);
      if (problem) return `${kind} "${item.name}": ${problem}`;
      if (seen.has(item.name)) return `two ${kind}s are named "${item.name}"`;
      seen.add(item.name);
    }
  }
  return sizeProblem(
    {
      soul: defaults.soul,
      skills: defaults.skills ?? [],
      mcpServers: defaults.mcpServers ?? []
    },
    0
  );
}

/**
 * Why a Definition could not reach a session, or `null`: a soul, skill file or
 * server entry past one row, or the whole, beside the `reserved` bytes memory
 * takes, past the RPC a session reads it in.
 */
function sizeProblem(definition: Definition, reserved: number): string | null {
  const row = ROW_LIMIT_BYTES - ROW_OVERHEAD_BYTES;
  if (bytes(definition.soul) > row) {
    return `the soul is larger than ${ROW_LIMIT}`;
  }
  for (const skill of definition.skills) {
    for (const file of skill.files) {
      if (bytes(file.content) > row) {
        return `skill "${skill.name}": "${file.path}" is larger than ${ROW_LIMIT}`;
      }
    }
  }
  for (const server of definition.mcpServers) {
    if (jsonBytes(server) > row) {
      return `MCP server "${server.name}" is larger than ${ROW_LIMIT}`;
    }
  }
  if (jsonBytes(definition) + reserved > SNAPSHOT_LIMIT_BYTES) {
    return `the Definition would be larger than the ${SNAPSHOT_LIMIT} a session reads it in, beside its memory`;
  }
  return null;
}

/**
 * Why a skill is not one the Agent Skills spec reads, or `null`: the checks
 * `agents/skills` names for storing one. Its `SKILL.md` parses with no
 * warning under the skill's folder name, and every other path stays inside
 * the folder.
 */
export function skillProblem(skill: DefinitionSkill): string | null {
  const name = parseSkillName(skill.name);
  if (!name.ok) return name.error.message;
  const paths = new Set<string>();
  let markdown: string | undefined;
  for (const file of skill.files ?? []) {
    if (paths.has(file.path)) return `two files are at "${file.path}"`;
    paths.add(file.path);
    if (
      file.encoding !== undefined &&
      file.encoding !== "text" &&
      file.encoding !== "base64"
    ) {
      return `"${file.path}" has an encoding that is neither text nor base64`;
    }
    // Checked here, once: a harness decodes it into every session's disk, and
    // one it cannot decode fails each run that renders the skill.
    if (file.encoding === "base64" && !decodes(file.content)) {
      return `"${file.path}" is not base64`;
    }
    if (file.path === SKILL_FILE) {
      if (file.encoding === "base64") return `${SKILL_FILE} must be text`;
      markdown = file.content;
      continue;
    }
    const path = parseSkillResourcePath(file.path);
    if (!path.ok) return path.error.message;
  }
  if (markdown === undefined) return `a skill needs a ${SKILL_FILE}`;
  const parsed = parseSkill(markdown, { directory: skill.name });
  if (!parsed.ok) return parsed.error.message;
  if (parsed.warnings.length > 0) {
    return parsed.warnings.map((w) => w.message).join("; ");
  }
  return null;
}

/** Whether `content` decodes by `atob`, the decoder Workers and Node share. */
function decodes(content: string): boolean {
  try {
    atob(content);
    return true;
  } catch {
    return false;
  }
}

/** Why an MCP server entry cannot be stored, or `null`. */
export function mcpProblem(server: McpServerEntry): string | null {
  if (!MCP_NAME.test(server.name ?? "")) {
    return "a server's name is 1 to 64 lowercase letters, digits and hyphens, not starting or ending with a hyphen";
  }
  if (server.transport !== "streamable-http" && server.transport !== "sse") {
    return 'a transport is "streamable-http" or "sse"';
  }
  let url: URL;
  try {
    url = new URL(server.url);
  } catch {
    return "a server's URL does not parse";
  }
  if (url.protocol !== "https:") return "a server's URL is https";
  // Every conversation of the identity reads the Definition back, so a
  // credential in it would reach all of them. No refusal here echoes the URL,
  // for the same reason. A secret elsewhere in it, a query key, cannot be told
  // from any other value, so the tool that adds a server says not to.
  if (url.username || url.password) {
    return "a server's URL carries no username or password: the Definition holds no credentials";
  }
  return null;
}

function bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** A value's size as JSON, the way an RPC carries it. */
export function jsonBytes(value: unknown): number {
  return bytes(JSON.stringify(value));
}

function refuse(reason: string): Outcome {
  return { ok: false, reason };
}
