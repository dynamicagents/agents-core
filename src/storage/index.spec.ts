import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { applySteps, sqlOf, type Sql, type TableStep } from "./index.js";

/** Runs `use` on the SQLite of a plain object nothing else has opened. */
function onStorage<T>(use: (storage: DurableObjectStorage, sql: Sql) => T) {
  const objects = (env as unknown as Record<string, DurableObjectNamespace>)
    .PLAIN_SCHEDULED!;
  return runInDurableObject(
    objects.get(objects.idFromName(`storage:${crypto.randomUUID()}`)),
    (_instance, { storage }) => use(storage, sqlOf(storage))
  );
}

const create: TableStep = (sql) => {
  sql`CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)`;
};
const addAuthor: TableStep = (sql) => {
  sql`ALTER TABLE notes ADD COLUMN author TEXT NOT NULL DEFAULT 'nobody'`;
};

function columns(sql: Sql): string[] {
  return sql<{ name: string }>`SELECT name FROM pragma_table_info('notes')`.map(
    ({ name }) => name
  );
}

function version(sql: Sql, owner: string): number | undefined {
  return sql<{ version: number }>`
    SELECT version FROM da_schema WHERE owner = ${owner}`[0]?.version;
}

describe("applySteps", () => {
  it("runs every step on a fresh object, once", async () => {
    await onStorage((storage, sql) => {
      applySteps(storage, "notes", [create, addAuthor]);
      expect(columns(sql)).toEqual(["id", "body", "author"]);
      expect(version(sql, "notes")).toBe(2);

      // The next start of the same object: `CREATE TABLE` would throw if it ran.
      applySteps(storage, "notes", [create, addAuthor]);
      expect(version(sql, "notes")).toBe(2);
    });
  });

  it("runs only the new step on an object that is behind, keeping its rows", async () => {
    await onStorage((storage, sql) => {
      applySteps(storage, "notes", [create]);
      sql`INSERT INTO notes (id, body) VALUES ('n1', 'kept')`;

      applySteps(storage, "notes", [create, addAuthor]);
      expect(sql`SELECT * FROM notes`).toEqual([
        { id: "n1", body: "kept", author: "nobody" }
      ]);
    });
  });

  it("takes in tables made before their owner had steps", async () => {
    await onStorage((storage, sql) => {
      const first: TableStep = (run) => {
        run`CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT)`;
      };
      first(sql);
      sql`INSERT INTO notes (id, body) VALUES ('n1', 'kept')`;

      applySteps(storage, "notes", [first, addAuthor]);
      expect(version(sql, "notes")).toBe(2);
      expect(sql`SELECT * FROM notes`).toEqual([
        { id: "n1", body: "kept", author: "nobody" }
      ]);
    });
  });

  it("leaves the tables and the version as they were when a step throws", async () => {
    await onStorage((storage, sql) => {
      applySteps(storage, "notes", [create]);
      const broken: TableStep = () => {
        throw new Error("broken step");
      };

      expect(() =>
        applySteps(storage, "notes", [create, addAuthor, broken])
      ).toThrow("broken step");
      expect(columns(sql)).toEqual(["id", "body"]);
      expect(version(sql, "notes")).toBe(1);
    });
  });

  it("leaves alone an object that newer code has already changed", async () => {
    await onStorage((storage, sql) => {
      applySteps(storage, "notes", [create, addAuthor]);

      applySteps(storage, "notes", [create]);
      expect(columns(sql)).toEqual(["id", "body", "author"]);
      expect(version(sql, "notes")).toBe(2);
    });
  });

  it("counts each owner's steps on its own", async () => {
    await onStorage((storage, sql) => {
      applySteps(storage, "notes", [create, addAuthor]);
      applySteps(storage, "labels", [
        (run) => void run`CREATE TABLE labels (id TEXT PRIMARY KEY)`
      ]);
      expect(version(sql, "notes")).toBe(2);
      expect(version(sql, "labels")).toBe(1);
    });
  });
});
