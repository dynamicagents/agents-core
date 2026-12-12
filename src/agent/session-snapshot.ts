import type { HarnessAddress } from "../contract/harness.js";
import {
  MEMORY_FILE,
  type AuthKind,
  type DefinitionSkill,
  type HarnessSnapshot,
  type McpServerEntry
} from "../contract/identity.js";
import type { Sql, Transaction } from "../ledger.js";

/**
 * What a `think` session holds of its identity: the snapshot it took at the
 * start of its latest run. Kept in the session's own storage, so a turn
 * recovered after an eviction reads what its run started with, and a hook Think
 * calls synchronously (the system prompt, a context block) has it at hand.
 *
 * `CREATE TABLE IF NOT EXISTS`: the schema may only grow in ways that
 * statement covers (see `./step-jobs.ts`).
 */

/** A server core connected for the Definition, under the id it chose. */
export interface ConnectedServer extends McpServerEntry {
  id: string;
}

interface StoredSnapshot {
  run_id: string;
  identity_json: string;
  version: string;
  soul: string;
  mcp_json: string;
  auth: string;
  memory_on: number;
  connected_json: string;
}

export class SessionSnapshot {
  #ensured = false;

  constructor(
    private readonly sql: Sql,
    private readonly transaction: Transaction
  ) {}

  #ensure(): void {
    if (this.#ensured) return;
    this.sql`CREATE TABLE IF NOT EXISTS da_session_snapshot (
      k INTEGER PRIMARY KEY CHECK (k = 1),
      run_id TEXT NOT NULL,
      identity_json TEXT NOT NULL,
      version TEXT NOT NULL,
      soul TEXT NOT NULL,
      mcp_json TEXT NOT NULL,
      auth TEXT NOT NULL,
      memory_on INTEGER NOT NULL,
      connected_json TEXT NOT NULL DEFAULT '[]',
      taken_at INTEGER NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_session_skill_files (
      skill TEXT NOT NULL,
      path TEXT NOT NULL,
      content TEXT NOT NULL,
      encoding TEXT NOT NULL,
      PRIMARY KEY (skill, path)
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_session_memory (
      path TEXT PRIMARY KEY,
      content TEXT NOT NULL
    )`;
    this.#ensured = true;
  }

  #row(): StoredSnapshot | undefined {
    this.#ensure();
    return this.sql<StoredSnapshot>`
      SELECT run_id, identity_json, version, soul, mcp_json, auth, memory_on,
        connected_json
      FROM da_session_snapshot WHERE k = 1`[0];
  }

  /** The run the snapshot was taken for. */
  runId(): string | null {
    return this.#row()?.run_id ?? null;
  }

  version(): string | undefined {
    return this.#row()?.version;
  }

  /** The identity the snapshot was read from. */
  identity(): HarnessAddress | null {
    const row = this.#row();
    return row ? (JSON.parse(row.identity_json) as HarnessAddress) : null;
  }

  soul(): string {
    return this.#row()?.soul ?? "";
  }

  auth(): AuthKind {
    return this.#row()?.auth === "subscription" ? "subscription" : "api";
  }

  memoryOn(): boolean {
    return this.#row()?.memory_on === 1;
  }

  mcpServers(): McpServerEntry[] {
    const row = this.#row();
    return row ? (JSON.parse(row.mcp_json) as McpServerEntry[]) : [];
  }

  connected(): ConnectedServer[] {
    const row = this.#row();
    return row ? (JSON.parse(row.connected_json) as ConnectedServer[]) : [];
  }

  setConnected(servers: ConnectedServer[]): void {
    this.#ensure();
    this.sql`UPDATE da_session_snapshot
      SET connected_json = ${JSON.stringify(servers)} WHERE k = 1`;
  }

  skills(): DefinitionSkill[] {
    this.#ensure();
    const skills = new Map<string, DefinitionSkill>();
    for (const row of this.sql<{
      skill: string;
      path: string;
      content: string;
      encoding: string;
    }>`SELECT skill, path, content, encoding FROM da_session_skill_files
      ORDER BY skill, path`) {
      let skill = skills.get(row.skill);
      if (!skill)
        skills.set(row.skill, (skill = { name: row.skill, files: [] }));
      skill.files.push({
        path: row.path,
        content: row.content,
        encoding: row.encoding === "base64" ? "base64" : "text"
      });
    }
    return [...skills.values()];
  }

  /** `think`'s memory: the one file its block reads. */
  memory(): string | null {
    this.#ensure();
    return (
      this.sql<{ content: string }>`
        SELECT content FROM da_session_memory WHERE path = ${MEMORY_FILE}`[0]
        ?.content ?? null
    );
  }

  setMemory(content: string): void {
    this.#ensure();
    this.sql`INSERT INTO da_session_memory (path, content)
      VALUES (${MEMORY_FILE}, ${content})
      ON CONFLICT (path) DO UPDATE SET content = excluded.content`;
  }

  /**
   * Hold what `snapshot` says, for `runId`. A snapshot that left the
   * Definition out was of the version already held, which stays.
   */
  take(
    runId: string,
    identity: HarnessAddress,
    snapshot: HarnessSnapshot
  ): void {
    this.#ensure();
    this.transaction(() => {
      const held = this.#row();
      const definition = snapshot.definition;
      const soul = definition?.soul ?? held?.soul ?? "";
      const mcp = definition
        ? JSON.stringify(definition.mcpServers)
        : (held?.mcp_json ?? "[]");
      this.sql`INSERT INTO da_session_snapshot (k, run_id, identity_json,
          version, soul, mcp_json, auth, memory_on, taken_at)
        VALUES (1, ${runId}, ${JSON.stringify(identity)}, ${snapshot.version},
          ${soul}, ${mcp}, ${snapshot.auth}, ${snapshot.memory ? 1 : 0},
          ${Date.now()})
        ON CONFLICT (k) DO UPDATE SET run_id = excluded.run_id,
          identity_json = excluded.identity_json, version = excluded.version,
          soul = excluded.soul, mcp_json = excluded.mcp_json,
          auth = excluded.auth, memory_on = excluded.memory_on,
          taken_at = excluded.taken_at`;
      if (definition) {
        this.sql`DELETE FROM da_session_skill_files`;
        for (const skill of definition.skills) {
          for (const file of skill.files) {
            this.sql`INSERT INTO da_session_skill_files
                (skill, path, content, encoding)
              VALUES (${skill.name}, ${file.path}, ${file.content},
                ${file.encoding ?? "text"})`;
          }
        }
      }
      this.sql`DELETE FROM da_session_memory`;
      const memory = snapshot.memory?.find((f) => f.path === MEMORY_FILE);
      if (memory) this.setMemory(memory.content);
    });
  }
}
