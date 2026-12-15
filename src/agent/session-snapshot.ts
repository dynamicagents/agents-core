import type { HarnessAddress } from "../contract/harness.js";
import {
  MEMORY_FILE,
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
  /** Registered with the SDK but not connected, and not yet removed. */
  failed?: boolean;
}

interface StoredSnapshot {
  run_id: string;
  identity_json: string;
  version: string;
  memory_on: number;
  prepared: number;
}

export class SessionSnapshot {
  #ensured = false;

  constructor(
    private readonly sql: Sql,
    private readonly transaction: Transaction
  ) {}

  /**
   * Every value large or many enough to fill a row has one of its own: SQLite
   * caps a row, not a value, so a soul beside the server list could be
   * refused where the identity, holding them apart, took both.
   */
  #ensure(): void {
    if (this.#ensured) return;
    this.sql`CREATE TABLE IF NOT EXISTS da_session_snapshot (
      k INTEGER PRIMARY KEY CHECK (k = 1),
      run_id TEXT NOT NULL,
      identity_json TEXT NOT NULL,
      version TEXT NOT NULL,
      memory_on INTEGER NOT NULL,
      prepared INTEGER NOT NULL DEFAULT 0,
      taken_at INTEGER NOT NULL
    )`;
    // A table made while a snapshot carried the agent's auth kind holds that
    // column `NOT NULL`, which every write below would fail.
    if (
      this.sql<{ n: number }>`SELECT COUNT(*) AS n
        FROM pragma_table_info('da_session_snapshot') WHERE name = 'auth'`[0]?.n
    )
      this.sql`ALTER TABLE da_session_snapshot DROP COLUMN auth`;
    this.sql`CREATE TABLE IF NOT EXISTS da_session_soul (
      k INTEGER PRIMARY KEY CHECK (k = 1),
      soul TEXT NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_session_mcp (
      position INTEGER PRIMARY KEY,
      entry_json TEXT NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS da_session_mcp_connected (
      id TEXT PRIMARY KEY,
      server_json TEXT NOT NULL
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
      content TEXT NOT NULL,
      written_at INTEGER NOT NULL
    )`;
    this.#ensured = true;
  }

  #row(): StoredSnapshot | undefined {
    this.#ensure();
    return this.sql<StoredSnapshot>`
      SELECT run_id, identity_json, version, memory_on, prepared
      FROM da_session_snapshot WHERE k = 1`[0];
  }

  /** The run the snapshot was taken for. */
  runId(): string | null {
    return this.#row()?.run_id ?? null;
  }

  /**
   * Whether `runId`'s preparation finished: its snapshot held and its MCP
   * servers reconciled. One cut short by an eviction is done again.
   */
  preparedFor(runId: string): boolean {
    const row = this.#row();
    return row?.run_id === runId && row.prepared === 1;
  }

  markPrepared(runId: string): void {
    this.#ensure();
    this.sql`UPDATE da_session_snapshot SET prepared = 1
      WHERE k = 1 AND run_id = ${runId}`;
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
    this.#ensure();
    return (
      this.sql<{
        soul: string;
      }>`SELECT soul FROM da_session_soul WHERE k = 1`[0]?.soul ?? ""
    );
  }

  memoryOn(): boolean {
    return this.#row()?.memory_on === 1;
  }

  mcpServers(): McpServerEntry[] {
    this.#ensure();
    return this.sql<{ entry_json: string }>`
      SELECT entry_json FROM da_session_mcp ORDER BY position`.map(
      (row) => JSON.parse(row.entry_json) as McpServerEntry
    );
  }

  connected(): ConnectedServer[] {
    this.#ensure();
    return this.sql<{ server_json: string }>`
      SELECT server_json FROM da_session_mcp_connected ORDER BY id`.map(
      (row) => JSON.parse(row.server_json) as ConnectedServer
    );
  }

  setConnected(servers: ConnectedServer[]): void {
    this.#ensure();
    this.transaction(() => {
      this.sql`DELETE FROM da_session_mcp_connected`;
      for (const server of servers) {
        this.sql`INSERT INTO da_session_mcp_connected (id, server_json)
          VALUES (${server.id}, ${JSON.stringify(server)})`;
      }
    });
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
    return this.#memoryRow()?.content ?? null;
  }

  /**
   * When the identity wrote the memory held here, which a write back names
   * as the version it was made from; `null` where none is held.
   */
  memoryWrittenAt(): number | null {
    return this.#memoryRow()?.written_at ?? null;
  }

  /** Hold `content`, written at `writtenAt`; `null` holds none. */
  setMemory(content: string | null, writtenAt: number): void {
    this.#ensure();
    if (content === null) {
      this.sql`DELETE FROM da_session_memory WHERE path = ${MEMORY_FILE}`;
      return;
    }
    this.sql`INSERT INTO da_session_memory (path, content, written_at)
      VALUES (${MEMORY_FILE}, ${content}, ${writtenAt})
      ON CONFLICT (path) DO UPDATE SET content = excluded.content,
        written_at = excluded.written_at`;
  }

  #memoryRow(): { content: string; written_at: number } | undefined {
    this.#ensure();
    return this.sql<{ content: string; written_at: number }>`
      SELECT content, written_at FROM da_session_memory
      WHERE path = ${MEMORY_FILE}`[0];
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
      const definition = snapshot.definition;
      this.sql`INSERT INTO da_session_snapshot (k, run_id, identity_json,
          version, memory_on, prepared, taken_at)
        VALUES (1, ${runId}, ${JSON.stringify(identity)}, ${snapshot.version},
          ${snapshot.memory ? 1 : 0}, 0, ${Date.now()})
        ON CONFLICT (k) DO UPDATE SET run_id = excluded.run_id,
          identity_json = excluded.identity_json, version = excluded.version,
          memory_on = excluded.memory_on,
          prepared = 0, taken_at = excluded.taken_at`;
      if (definition) {
        this.sql`INSERT INTO da_session_soul (k, soul)
          VALUES (1, ${definition.soul})
          ON CONFLICT (k) DO UPDATE SET soul = excluded.soul`;
        this.sql`DELETE FROM da_session_mcp`;
        for (const [position, server] of definition.mcpServers.entries()) {
          this.sql`INSERT INTO da_session_mcp (position, entry_json)
            VALUES (${position}, ${JSON.stringify(server)})`;
        }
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
      if (memory) this.setMemory(memory.content, memory.writtenAt);
    });
  }
}
