import type { UIMessage } from "ai";

/**
 * What a finished turn amounts to, read back out of the session.
 *
 * Think has no "final reply" tool: a turn ends when the model stops calling
 * tools, and what the caller gets is what the assistant said. Which messages
 * count is the part worth writing down. A recovery extends the interrupted
 * assistant message, but when an eviction cuts that recovery's continuation
 * too, Think's `_persistOrphanedStream` rebuilds what it streamed under a new
 * id — a continuation's stream does not carry the id of the message it extends
 * — and the next recovery extends that one instead. So a turn cut during its
 * recovery is several assistant messages, and the turn is every assistant
 * message after the user messages that started it.
 */

export interface TurnOutcome {
  /** Everything the assistant said this turn. */
  text: string;
  /**
   * The text after the last tool part: what the run ends on. The sentences
   * before a tool call were said as they were written.
   */
  reply: string;
}

type Part = UIMessage["parts"][number];

/** Where a user message was stamped: the run and the turn that took it in. */
export interface TurnStampKeys {
  runId: string;
  turn: number;
}

/**
 * Read one turn of a run: every assistant message after the last user message
 * stamped with it. Think persists `metadata.turnMetadata` on each submitted
 * message, so a recovered turn resolves the same way.
 */
export function readTurn(
  messages: UIMessage[],
  runId: string,
  turn: number
): TurnOutcome {
  let start = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const stamp = stampOf(messages[i]);
    if (
      messages[i].role === "user" &&
      stamp?.runId === runId &&
      stamp.turn === turn
    ) {
      start = i;
      break;
    }
  }
  const parts = messages
    .slice(start + 1)
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.parts);
  return {
    text: textOf(parts),
    reply: textOf(parts.slice(lastToolIndex(parts) + 1))
  };
}

/**
 * A sub-agent run's result, as its parent receives it: Think's own summary
 * rule — every text part, a line apart — read across the whole turn. Think's
 * `getAgentToolSummary` stops at the first assistant message with text, which
 * for a run cut during its recovery is the partial the first cut left.
 */
export function readRunSummary(messages: UIMessage[]): string {
  let start = messages.length;
  while (start > 0 && messages[start - 1].role !== "user") start--;
  return messages
    .slice(start)
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.parts)
    .filter((part) => part.type === "text")
    .map((part) => (part as { text: string }).text)
    .filter((text) => text.length > 0)
    .join("\n");
}

/** The run and turn a message was submitted for, from its `turnMetadata`. */
export function stampOf(message: UIMessage): TurnStampKeys | undefined {
  const metadata = message.metadata as
    { turnMetadata?: { runId?: unknown; turn?: unknown } } | undefined;
  const runId = metadata?.turnMetadata?.runId;
  const turn = metadata?.turnMetadata?.turn;
  return typeof runId === "string" && typeof turn === "number"
    ? { runId, turn }
    : undefined;
}

/** The run of the latest user message: the turn a recovery is about. */
export function latestRunId(messages: UIMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return stampOf(messages[i])?.runId;
  }
  return undefined;
}

function textOf(parts: Part[]): string {
  return parts
    .filter((part) => part.type === "text")
    .map((part) => (part as { text: string }).text)
    .join("")
    .trim();
}

function lastToolIndex(parts: Part[]): number {
  let index = -1;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].type.startsWith("tool-") || parts[i].type === "dynamic-tool")
      index = i;
  }
  return index;
}
