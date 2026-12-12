/**
 * What the task host's ledger (`src/task/tasks.ts`) and a step agent's job
 * ledger (`src/agent/step-jobs.ts`) share: both keep A2A's task states, on the
 * object's own SQLite.
 */

/** The tagged-template `sql` every `Agent` exposes. */
export type Sql = <T = Record<string, string | number | boolean | null>>(
  strings: TemplateStringsArray,
  ...values: (string | number | boolean | null)[]
) => T[];

/**
 * The object's `ctx.storage.transactionSync`: the writes a transition owes
 * commit with it or not at all.
 */
export type Transaction = <T>(fn: () => T) => T;

/** The states a task or a job never leaves. */
const TERMINAL = new Set(["completed", "failed", "canceled", "rejected"]);

export function isTerminalState(state: string): boolean {
  return TERMINAL.has(state);
}

/** Rows older than this are swept by the retention task. */
export const TASK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * What one SQLite row may hold in a Durable Object, its strings together:
 * documented as 8 MB, and refused locally past 8,388,608 bytes.
 */
export const ROW_LIMIT_BYTES = 8 * 1024 * 1024;

/** How a refusal names {@link ROW_LIMIT_BYTES}. */
export const ROW_LIMIT = "the 8 MiB one stored row may hold";

/** SQLite refusing a string or row over {@link ROW_LIMIT_BYTES}. */
export function isTooBig(err: unknown): boolean {
  return /too big|TOOBIG/i.test(String(err));
}
