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
import type { Sql, Transaction } from "../ledger.js";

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

/** What a stored value may hold: the SQLite limit on one string or row. */
const VALUE_LIMIT = "2 MB";

/**
 * What one RPC may carry, and a session reads the whole Definition in one:
 * past it, no run of any session could start.
 */
const SNAPSHOT_LIMIT_BYTES = 32 * 1024 * 1024;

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

  setSoul(soul: string, by: string): Outcome {
    if (!soul.trim()) return refuse("a soul cannot be empty");
    return this.#write(() => this.#upsert("soul", "", "set", soul, by));
  }

  /** Add a skill, or replace the one of that name, the default's included. */
  addSkill(
    skill: DefinitionSkill,
    by: string,
    defaults: DefinitionDefaults
  ): Outcome {
    const invalid = skillProblem(skill);
    if (invalid) return refuse(invalid);
    const resolved = this.resolve(defaults);
    const others = resolved.skills.filter((s) => s.name !== skill.name);
    if (
      definitionBytes({ ...resolved, skills: [...others, skill] }) >
      SNAPSHOT_LIMIT_BYTES
    ) {
      return refuse(
        "the Definition would be larger than the 32 MiB a session reads it in"
      );
    }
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
  addMcp(server: McpServerEntry, by: string): Outcome {
    const invalid = mcpProblem(server);
    if (invalid) return refuse(invalid);
    const value = JSON.stringify({
      name: server.name,
      url: server.url,
      transport: server.transport
    });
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
      if (/too big|TOOBIG/i.test(String(err))) {
        return refuse(
          `a file is larger than the ${VALUE_LIMIT} one value may hold`
        );
      }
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
    return `"${server.url}" is not a URL`;
  }
  if (url.protocol !== "https:") return "a server's URL is https";
  return null;
}

/** The Definition's size as a session reads it. */
function definitionBytes(definition: Definition): number {
  return new TextEncoder().encode(JSON.stringify(definition)).byteLength;
}

function refuse(reason: string): Outcome {
  return { ok: false, reason };
}
