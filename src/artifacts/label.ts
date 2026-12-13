/**
 * How a sub-agent's note is attributed to the run that wrote it.
 *
 * Everything a task posts arrives in one thread in one voice, and nothing in a
 * `working` snapshot says who wrote a sentence: a sub-agent reporting what it
 * ran reads exactly like the agent the user is talking to.
 */

/** Who is speaking: the sub-agent class and the run's per-parent ordinal. */
export interface NoteSource {
  type: string;
  ordinal: number;
}

/**
 * The author, as the transcript's column shows it. `type` and `ordinal`
 * together, always: two runs of one sub-agent class share no memory, and a
 * type alone cannot tell them apart.
 */
export function subagentNoteLabel(source: NoteSource): string {
  return `${source.type} ${source.ordinal}`;
}
