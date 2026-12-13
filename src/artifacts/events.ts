/**
 * What a transcript's event stream carries, and how a frame is spelled.
 * The stream is a window: it closes after a while with `resume`, and the
 * reader's reconnect, from its `Last-Event-ID`, opens the next.
 *
 * Its own module because both ends read it: the route writes these frames
 * ({@link file://./route.ts handleArtifactRoute}) and the page parses them
 * ({@link file://./viewer.ts ARTIFACT_VIEWER_HTML}), and a wire format with two
 * independent spellings is a wire format that drifts.
 */

import type { ArtifactEntryDetail } from "./detail.js";

/** One note on a transcript, as the stream and the markdown carry it. */
export interface ArtifactEntry {
  /**
   * The session event's number, by which the page keeps a note once however
   * often it is sent.
   */
  sequence: number;
  /** Who wrote it, as the viewer prints it beside the text. */
  label: string;
  /** The note, or for a card its one-line summary. */
  text: string;
  /** When it was recorded, in epoch milliseconds. */
  at: number;
  /** What opening it shows: see {@link file://./detail.ts ArtifactEntryDetail}. */
  detail?: ArtifactEntryDetail;
}

/**
 * The event names on the wire.
 *
 * `ready` rather than `open`: a server-sent event named `open` arrives through
 * the same `EventSource` listener slot as the native connection-opened event,
 * and the two then cannot be told apart.
 */
export const ARTIFACT_EVENTS = {
  /** The transcript itself: its kind, and its status if the run has already ended. */
  ready: "ready",
  /**
   * One appended note. Carries the sequence as the SSE event id until the
   * run's end is read: see {@link file://./route.ts transcriptStream}.
   */
  entry: "entry",
  /** The status the transcript finished in. The last frame on the stream. */
  settled: "settled",
  /**
   * The stream closes here, on purpose, and a reconnect picks up where it
   * left off: nothing ended, so a reader does not say it lost the connection.
   */
  resume: "resume"
} as const;

/** The first frame on every stream. `status` is non-null for a replay. */
export interface ReadyEvent {
  kind: "transcript";
  status: string | null;
  /**
   * The server's clock as the stream opened, in epoch milliseconds. A reader
   * timing a card still running measures against it rather than its own,
   * which can be minutes off.
   */
  now: number;
}

/** The terminal frame. Nothing follows it; the stream closes. */
export interface SettledEvent {
  status: string;
}

/** One frame, ready to write. `id` is what a reconnect resumes from. */
export function sseFrame(
  event: string,
  data: ReadyEvent | ArtifactEntry | SettledEvent | Record<string, never>,
  id?: number
): string {
  // `JSON.stringify` cannot emit a raw newline inside a string, which is what
  // would otherwise split one `data:` line into two frames.
  const head = id === undefined ? "" : `id: ${id}\n`;
  return `${head}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * What a whole `Last-Event-ID` may say, and nothing else.
 *
 * Anchored both ends because the alternative — `parseInt` — reads a numeric
 * *prefix*: `2garbage` and `2.5` both come back as 2, so a mangled header would
 * be honoured as a resume point and silently cost the reader every entry before
 * it. The ids this stream writes are decimal sequences, so anything else is not
 * a value to salvage.
 */
const SEQUENCE = /^\d+$/;

/**
 * The sequence a reconnecting reader already has, from its `Last-Event-ID`.
 *
 * Anything unreadable means "from the start": a header a proxy mangled must
 * cost a reader duplicates, never a gap.
 */
export function resumeFrom(lastEventId: string | null): number {
  if (lastEventId === null || !SEQUENCE.test(lastEventId)) return 0;
  const parsed = Number(lastEventId);
  // Enough digits to leave the safe range is not a sequence this stream wrote.
  return Number.isSafeInteger(parsed) ? parsed : 0;
}
