import type {
  CredentialEntry,
  CredentialLead,
  Outcome
} from "../contract/identity.js";
import type { Sql, Transaction } from "../ledger.js";

/**
 * The identity's credential pool: the subscriptions people signed in with,
 * shared by every session of the identity. Egress leases the first entry that
 * is neither spent nor rejected, and reports each refusal back here, so every
 * session learns of a spent entry from the first that met it.
 *
 * - **A refusal names the credential, not its entry.** `id` is the
 *   fingerprint of the secret egress was handed, so a refusal of a secret
 *   since replaced in place (a refreshed token) leaves the new one alone.
 *   The entry has its own id, which a person removes it by.
 * - **Adding never replaces.** A secret already held is the entry holding it.
 * - **Entries lead in the order they were added**, by rowid: an update keeps a
 *   row's, so a replaced secret keeps its entry's place.
 * - **Every change is one synchronous write**, and the object runs one at a
 *   time, so two sessions spending at once cannot both miss the other.
 *
 * `CREATE TABLE IF NOT EXISTS`: the schema may only grow in ways that
 * statement covers (see `./step-jobs.ts`).
 */

interface StoredEntry {
  entry_id: string;
  label: string;
  secret: string;
  fingerprint: string;
  added_at: number;
  added_by: string;
  spent_until: number;
  rejected_at: number | null;
}

export class CredentialPool {
  #ensured = false;

  constructor(
    private readonly sql: Sql,
    private readonly transaction: Transaction
  ) {}

  #ensure(): void {
    if (this.#ensured) return;
    this.sql`CREATE TABLE IF NOT EXISTS da_credentials (
      entry_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      secret TEXT NOT NULL,
      fingerprint TEXT NOT NULL UNIQUE,
      added_at INTEGER NOT NULL,
      added_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      spent_until INTEGER NOT NULL DEFAULT 0,
      rejected_at INTEGER
    )`;
    this.#ensured = true;
  }

  #entries(): StoredEntry[] {
    this.#ensure();
    return this.sql<StoredEntry>`
      SELECT entry_id, label, secret, fingerprint, added_at, added_by,
        spent_until, rejected_at
      FROM da_credentials ORDER BY rowid`;
  }

  /** The first usable credential, or when the earliest spent one resets. */
  lead(now: number): CredentialLead {
    const entries = this.#entries();
    const index = entries.findIndex(
      (e) => e.rejected_at === null && e.spent_until <= now
    );
    if (index >= 0) {
      const entry = entries[index];
      return { ok: true, index, id: entry.fingerprint, token: entry.secret };
    }
    const resets = entries
      .filter((e) => e.rejected_at === null)
      .map((e) => e.spent_until);
    return resets.length > 0
      ? { ok: false, retryAt: Math.min(...resets) }
      : { ok: false };
  }

  /** The credential `id` is spent until `resetAt`: a mark only moves later. */
  spend(id: string, resetAt: number, now: number): CredentialLead {
    this.#ensure();
    this.sql`UPDATE da_credentials
      SET spent_until = MAX(spent_until, ${resetAt}), updated_at = ${now}
      WHERE fingerprint = ${id}`;
    return this.lead(now);
  }

  /** The credential `id` was refused for good. */
  reject(id: string, now: number): CredentialLead {
    this.#ensure();
    this.sql`UPDATE da_credentials
      SET rejected_at = ${now}, updated_at = ${now}
      WHERE fingerprint = ${id} AND rejected_at IS NULL`;
    return this.lead(now);
  }

  /** Clear every mark: what a person who fixed the pool by hand asks. */
  reopen(now: number): CredentialLead {
    this.#ensure();
    this.sql`UPDATE da_credentials
      SET spent_until = 0, rejected_at = NULL, updated_at = ${now}`;
    return this.lead(now);
  }

  /** Add an entry, or find the one already holding this secret. */
  add(input: {
    secret: string;
    fingerprint: string;
    label: string;
    addedBy: string;
    now: number;
  }): { id: string; added: boolean } {
    this.#ensure();
    return this.transaction(() => {
      const held = this.sql<{ entry_id: string }>`
        SELECT entry_id FROM da_credentials
        WHERE fingerprint = ${input.fingerprint}`[0];
      if (held) return { id: held.entry_id, added: false };
      const id = crypto.randomUUID();
      this.sql`INSERT INTO da_credentials (entry_id, label, secret, fingerprint,
          added_at, added_by, updated_at)
        VALUES (${id}, ${input.label}, ${input.secret}, ${input.fingerprint},
          ${input.now}, ${input.addedBy}, ${input.now})`;
      return { id, added: true };
    });
  }

  /**
   * Put a new secret in an entry's place, keeping its place and label and
   * clearing its marks: a refreshed token is the same subscription.
   */
  replace(
    entryId: string,
    secret: string,
    fingerprint: string,
    now: number
  ): Outcome {
    this.#ensure();
    return this.transaction((): Outcome => {
      const other = this.sql<{ entry_id: string }>`
        SELECT entry_id FROM da_credentials
        WHERE fingerprint = ${fingerprint} AND entry_id != ${entryId}`[0];
      if (other) {
        return {
          ok: false,
          reason: "another entry already holds that credential"
        };
      }
      const changed = this.sql<{ entry_id: string }>`UPDATE da_credentials
        SET secret = ${secret}, fingerprint = ${fingerprint}, spent_until = 0,
          rejected_at = NULL, updated_at = ${now}
        WHERE entry_id = ${entryId} RETURNING entry_id`;
      return changed.length > 0
        ? { ok: true }
        : { ok: false, reason: `there is no entry ${entryId}` };
    });
  }

  remove(entryId: string): Outcome {
    this.#ensure();
    const removed = this.sql<{ entry_id: string }>`
      DELETE FROM da_credentials WHERE entry_id = ${entryId}
      RETURNING entry_id`;
    return removed.length > 0
      ? { ok: true }
      : { ok: false, reason: `there is no entry ${entryId}` };
  }

  /** Every entry, as anyone may see it. */
  list(now: number): CredentialEntry[] {
    return this.#entries().map((e) => ({
      id: e.entry_id,
      label: e.label,
      addedAt: e.added_at,
      addedBy: e.added_by,
      status:
        e.rejected_at !== null
          ? { state: "rejected" }
          : e.spent_until > now
            ? { state: "spent", until: e.spent_until }
            : { state: "active" }
    }));
  }
}
