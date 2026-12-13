import type {
  MemoryFile,
  MemoryWrite,
  MemoryWriteResult
} from "../contract/identity.js";
import { isTooBig, ROW_LIMIT, type Sql, type Transaction } from "../ledger.js";
import { jsonBytes, SNAPSHOT_LIMIT } from "./definition.js";

/** What a file's path, stamps and author add to it in a snapshot, at most. */
const FILE_OVERHEAD_BYTES = 1024;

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
 * file back. A write that names the version it was made from is applied only
 * over that version, so a session holding a stale copy cannot erase a write
 * another session made after it.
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
   * Apply each write newer than what is held, and made from the version held
   * where it says which it was made from. A path that is not a plain relative
   * one is refused, unwritten, and so is a write that would take memory past
   * `room`, the bytes a session's snapshot has left for it beside the
   * Definition. Each write is its own transaction, so the ones before a
   * refusal stay applied and the caller hears about every one.
   */
  commit(
    session: string,
    writes: MemoryWrite[],
    now: number,
    room: number
  ): MemoryWriteResult[] {
    this.#ensure();
    let total = this.bytes();
    return writes.map((write): MemoryWriteResult => {
      const path = write.path;
      const problem = pathProblem(path);
      if (problem) return { path, applied: false, reason: problem };
      let at = Math.min(write.writtenAt, now);
      try {
        return this.transaction((): MemoryWriteResult => {
          const held = this.sql<{ content: string | null; written_at: number }>`
            SELECT content, written_at FROM da_memory WHERE path = ${path}`[0];
          // A tombstone reads as no file, as `files` leaves it out.
          const current =
            held?.content != null
              ? { content: held.content, writtenAt: held.written_at }
              : null;
          if (
            write.basedOn !== undefined &&
            write.basedOn !== (current?.writtenAt ?? null)
          ) {
            return {
              path,
              applied: false,
              reason:
                "another conversation changed this file after the copy this write was made from",
              current
            };
          }
          if (write.basedOn !== undefined) {
            // Made from what is held, so newer than it whatever the two
            // clocks say.
            if (held) at = Math.max(at, held.written_at + 1);
          } else if (held && held.written_at >= at) {
            return {
              path,
              applied: false,
              reason: "a newer write of this file is held"
            };
          }
          const after =
            total -
            fileBytes(current?.content ?? null) +
            fileBytes(write.content);
          if (after > room) {
            return {
              path,
              applied: false,
              reason: `memory would be larger than the ${SNAPSHOT_LIMIT} a session reads it in, beside the Definition`
            };
          }
          this.sql`INSERT INTO da_memory (path, content, written_at, written_by)
            VALUES (${path}, ${write.content}, ${at}, ${session})
            ON CONFLICT (path) DO UPDATE SET content = excluded.content,
              written_at = excluded.written_at, written_by = excluded.written_by`;
          total = after;
          return { path, applied: true, writtenAt: at };
        });
      } catch (err) {
        if (!isTooBig(err)) throw err;
        return {
          path,
          applied: false,
          reason: `the file is larger than ${ROW_LIMIT}`
        };
      }
    });
  }

  /** What every file takes of a session's snapshot. */
  bytes(): number {
    this.#ensure();
    let total = 0;
    for (const row of this.sql<{ content: string }>`
      SELECT content FROM da_memory WHERE content IS NOT NULL`) {
      total += fileBytes(row.content);
    }
    return total;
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

function fileBytes(content: string | null): number {
  return content === null ? 0 : jsonBytes(content) + FILE_OVERHEAD_BYTES;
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
