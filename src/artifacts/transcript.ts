/**
 * A run's transcript: the notes its work filed, such as a sub-agent's, kept as the session's
 * own `note` events and read through the identity behind a link. Nothing
 * stores a transcript apart from the session that ran it, so it lives exactly
 * as long as the session keeps its events.
 */

import {
  RUN_ABORTED,
  type HarnessEvent,
  type OperationResult
} from "../contract/harness.js";
import type { ArtifactEntry } from "./events.js";

export type TranscriptNote = Extract<HarnessEvent, { type: "note" }>;

/**
 * One read of a run's transcript, as the identity answers the route. `gone`
 * for a session the identity does not hold, or one that no longer keeps the
 * events read from.
 */
export type TranscriptPage =
  | { gone: true }
  | {
      gone: false;
      /** The run's notes in the events read. */
      notes: TranscriptNote[];
      /** The last event read, the run's or not: where the next read starts. */
      cursor: number;
      /** Whether events were left unread. */
      more: boolean;
      /** How the run ended, once its end was read. */
      ended: OperationResult | null;
    };

/** How many of a session's events one read of a transcript takes. */
export const TRANSCRIPT_PAGE = 100;

/** What a run's link reads as in the thread it is posted to. */
export const TRANSCRIPT_LINK_LABEL = "Transcript";

/** The event key a run's link goes to the thread under, once. */
export function transcriptLinkKey(runId: string): string {
  return `transcript:${runId}`;
}

/** The status a transcript settles in, as the page shows it. */
export function transcriptStatus(outcome: OperationResult): string {
  if (outcome.status === "done") return "completed";
  return outcome.reason === RUN_ABORTED ? "stopped" : "failed";
}

/** A note as the stream and the markdown carry it. */
export function transcriptEntry(note: TranscriptNote): ArtifactEntry {
  return {
    sequence: note.seq,
    label: note.label,
    text: note.text,
    at: note.at,
    ...(note.detail ? { detail: note.detail } : {})
  };
}
