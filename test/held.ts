import { runInDurableObject } from "cloudflare:test";

/**
 * Bring the questions a task host holds due now, as the time they are held for
 * would. `false` while it holds none yet.
 */
export function dueNow(host: DurableObjectStub): Promise<boolean> {
  return runInDurableObject(host, async (_, state) => {
    const now = Date.now();
    const { rowsWritten } = state.storage.sql.exec(
      "UPDATE cf_agents_jobs SET time = ? WHERE fn = 'deliverTask' AND time > ?",
      now,
      now
    );
    if (rowsWritten > 0) await state.storage.setAlarm(now);
    return rowsWritten > 0;
  });
}
