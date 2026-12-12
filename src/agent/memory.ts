import type { MemoryFile, MemoryWrite } from "../contract/identity.js";
import { isTooBig, ROW_LIMIT, type Sql, type Transaction } from "../ledger.js";

/**
 * The identity's memory: one set of files every session of it shares, kept
 * file by file. A session takes a copy before a run and writes back what
 * changed; for each file the newest write wins, so two sessions writing
 * different files both keep theirs. A whole-directory copy could not do this:
 * the later of two would erase the other's files.
 *
 * Newest by the session's own clock, capped at this object's: a write
 * stamped in the future would otherwise win against everything after it.
 * A delete is a tombstone, so an older write arriving late does not bring the
 * file back.
 *
 * `CREATE TABLE IF NOT EXISTS`: the schema may only grow in ways that
 * statement covers (see `./step-jobs.ts`).
 */
export class MemoryStore {
  #ensured = false;

  constructor(
    private readonly sql: Sql,
    private readonly transaction: Transaction
  ) {}

  #ensure(): void {
    if (this.#ensured) return;
    this.sql`CREATE TABLE IF NOT EXISTS da_memory (
      path TEXT PRIMARY KEY,
      content TEXT,
      written_at INTEGER NOT NULL,
      written_by TEXT NOT NULL
    )`;
    this.#ensured = true;
  }

  /** Every file, deleted ones left out. */
  files(): MemoryFile[] {
    this.#ensure();
    return this.sql<{
      path: string;
      content: string;
      written_at: number;
      written_by: string;
    }>`SELECT path, content, written_at, written_by FROM da_memory
      WHERE content IS NOT NULL ORDER BY path`.map((row) => ({
      path: row.path,
      content: row.content,
      writtenAt: row.written_at,
      writtenBy: row.written_by
    }));
  }

  /**
   * Apply each write newer than what is held. A path that is not a plain
   * relative one is refused, unwritten.
   */
  commit(
    session: string,
    writes: MemoryWrite[],
    now: number
  ): { path: string; applied: boolean; reason?: string }[] {
    this.#ensure();
    return writes.map((write) => {
      const problem = pathProblem(write.path);
      if (problem) return { path: write.path, applied: false, reason: problem };
      const at = Math.min(write.writtenAt, now);
      try {
        const applied = this.transaction(() => {
          const held = this.sql<{ written_at: number }>`
            SELECT written_at FROM da_memory WHERE path = ${write.path}`[0];
          if (held && held.written_at >= at) return false;
          this.sql`INSERT INTO da_memory (path, content, written_at, written_by)
            VALUES (${write.path}, ${write.content}, ${at}, ${session})
            ON CONFLICT (path) DO UPDATE SET content = excluded.content,
              written_at = excluded.written_at, written_by = excluded.written_by`;
          return true;
        });
        return { path: write.path, applied };
      } catch (err) {
        // Each write is its own transaction, so the ones before it stay
        // applied and the caller hears about every one.
        if (!isTooBig(err)) throw err;
        return {
          path: write.path,
          applied: false,
          reason: `the file is larger than ${ROW_LIMIT}`
        };
      }
    });
  }

  /**
   * Drop tombstones older than `before`: a write older than one of those is
   * no longer in flight.
   */
  sweep(before: number): void {
    this.#ensure();
    this.sql`DELETE FROM da_memory
      WHERE content IS NULL AND written_at < ${before}`;
  }
}

/** Why `path` is not a file inside the memory folder, or `null`. */
function pathProblem(path: string): string | null {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0")
  ) {
    return "a memory path is relative to the memory folder";
  }
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return "a memory path has no empty, `.` or `..` segment";
  }
  return null;
}
