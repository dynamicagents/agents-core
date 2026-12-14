import type { Sql } from "../ledger.js";

/**
 * The harness an identity is pinned to: the kind of the first one that opened
 * a session of it. Its memory and every session's state are in that harness's
 * format, and no harness reads another's, so the identity never opens a
 * session of any other kind. Running an agent on another harness is a new
 * agent, never a conversion.
 *
 * `CREATE TABLE IF NOT EXISTS`: the schema may only grow in ways that
 * statement covers (see `./step-jobs.ts`).
 */
export class HarnessPin {
  #ensured = false;

  constructor(private readonly sql: Sql) {}

  #ensure(): void {
    if (this.#ensured) return;
    this.sql`CREATE TABLE IF NOT EXISTS da_harness_pin (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      kind TEXT NOT NULL,
      pinned_at INTEGER NOT NULL
    )`;
    this.#ensured = true;
  }

  /** The kind pinned, or `null` while no session has opened. */
  kind(): string | null {
    this.#ensure();
    return (
      this.sql<{ kind: string }>`SELECT kind FROM da_harness_pin`[0]?.kind ??
      null
    );
  }

  /** The kind pinned, pinning `kind` when none is. */
  claim(kind: string): string {
    this.#ensure();
    this.sql`INSERT INTO da_harness_pin (id, kind, pinned_at)
      VALUES (1, ${kind}, ${Date.now()}) ON CONFLICT (id) DO NOTHING`;
    return this.kind()!;
  }
}

/** What an identity pinned to `pinned` says when deployed on `kind`. */
export function harnessChanged(pinned: string, kind: string): string {
  return (
    `This agent's memory and conversations are kept by the "${pinned}" ` +
    `harness, and it is now deployed on "${kind}", which cannot read them. ` +
    `It runs again once deployed on "${pinned}"; to use "${kind}", create a new agent.`
  );
}
