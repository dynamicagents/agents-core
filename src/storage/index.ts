/**
 * `@dynamicagents/agents-core/storage` — how a Durable Object keeps tables:
 * plain SQL on its own SQLite, through a tagged template, and an ordered list
 * of steps per owner that creates them and later changes them.
 *
 * Core's ledgers, a harness's session and a deployment's own object all keep
 * theirs so, and share one object's storage while they do.
 *
 * `@dynamicagents/gates-core` ships the same module at its own `/storage`: a
 * gate never imports the agent runtime, and no object is opened by both.
 */

/**
 * What a column holds and a statement binds. A Durable Object's SQLite binds no
 * boolean, so one is stored as 0 or 1.
 */
export type SqlValue = string | number | null;

/** Runs one statement, each `${value}` bound rather than spliced. */
export type Sql = <T = Record<string, SqlValue>>(
  strings: TemplateStringsArray,
  ...values: SqlValue[]
) => T[];

/** The {@link Sql} of an object's storage. */
export function sqlOf(storage: DurableObjectStorage): Sql {
  return <T>(strings: TemplateStringsArray, ...values: SqlValue[]) =>
    storage.sql.exec(strings.join("?"), ...values).toArray() as T[];
}

/** One change to an owner's tables. */
export type TableStep = (sql: Sql) => void;

/**
 * Bring `owner`'s tables up to date: run the steps this object has not run yet,
 * in order, and record how many it has. Call it in the object's constructor, or
 * a field initializer of an `Agent`, before anything reads the tables.
 *
 * - **A released step is never edited**, because an object that ran it will not
 *   run it again. A change to a table is a new step at the end of the list.
 * - **The owner is the name of its main table, and is never renamed once
 *   released.** Core, a harness and a deployment's subclass can all keep tables
 *   in one object, where a table's name is already unique. Two owners of one
 *   name would share a version, and the second's tables would never be created.
 *   A renamed owner starts over at step one.
 * - All in one transaction, so a step that throws leaves the tables and the
 *   recorded version as they were, and the object fails to start.
 * - An object can have run more steps than this code knows, after a rollback or
 *   while old and new code overlap in a deploy. It is left as it is, so a step
 *   has to leave the tables usable by the release before it.
 * - **Tables an object already holds with no version** are at version 0, as a
 *   new object's are. An owner that made its tables before it had steps keeps
 *   that statement, `IF NOT EXISTS` included, as its first step.
 *
 * The version is a row per owner, in `da_schema`, because a Durable Object's
 * SQLite refuses `PRAGMA user_version` and one object can hold several owners.
 */
export function applySteps(
  storage: DurableObjectStorage,
  owner: string,
  steps: readonly TableStep[]
): void {
  const sql = sqlOf(storage);
  storage.transactionSync(() => {
    sql`CREATE TABLE IF NOT EXISTS da_schema (
      owner TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    )`;
    const version =
      sql<{ version: number }>`
        SELECT version FROM da_schema WHERE owner = ${owner}`[0]?.version ?? 0;
    if (version >= steps.length) return;
    for (const step of steps.slice(version)) step(sql);
    sql`INSERT INTO da_schema (owner, version) VALUES (${owner}, ${steps.length})
      ON CONFLICT (owner) DO UPDATE SET version = excluded.version`;
  });
}
