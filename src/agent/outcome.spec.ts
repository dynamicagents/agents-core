import { describe, it, expect } from "vitest";
import type { UIMessage } from "ai";
import { latestRunId, readRunSummary, readTurn } from "./outcome.js";

const user = (id: string, runId: string, turn = 1, text = "go"): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
  metadata: { turnMetadata: { taskId: "task", runId, turn } }
});

const assistant = (id: string, parts: UIMessage["parts"]): UIMessage => ({
  id,
  role: "assistant",
  parts
});

const text = (t: string) => ({ type: "text" as const, text: t });

const toolPart = (
  name: string,
  state: string,
  input: unknown = {}
): UIMessage["parts"][number] =>
  ({
    type: `tool-${name}`,
    toolCallId: `call-${name}`,
    state,
    input,
    ...(state === "output-available" ? { output: "ok" } : {})
  }) as UIMessage["parts"][number];

describe("reading a turn", () => {
  it("reads every assistant message after the turn's input — a continuation is one of its own", () => {
    const outcome = readTurn(
      [
        user("u1", "run:1"),
        assistant("a1", [text("Looking. ")]),
        assistant("a2", [text("Found it.")])
      ],
      "run:1",
      1
    );
    expect(outcome.reply).toBe("Looking. Found it.");
  });

  it("answers with what was said after the last tool, not the narration before it", () => {
    const outcome = readTurn(
      [
        user("u1", "run:1"),
        assistant("a1", [
          text("Let me check."),
          toolPart("lookup", "output-available"),
          text("It is 4.")
        ])
      ],
      "run:1",
      1
    );
    expect(outcome.reply).toBe("It is 4.");
    expect(outcome.text).toBe("Let me check.It is 4.");
  });

  it("starts after the turn's last input, not an earlier turn's", () => {
    const outcome = readTurn(
      [
        user("u1", "run:1", 1),
        assistant("a1", [text("first answer")]),
        user("u2", "run:1", 2),
        user("u3", "run:1", 2),
        assistant("a2", [text("second answer")])
      ],
      "run:1",
      2
    );
    expect(outcome.reply).toBe("second answer");
  });

  it("is empty for a turn that ended on a tool, as one a steer cut does", () => {
    const outcome = readTurn(
      [
        user("u1", "run:1"),
        assistant("a1", [
          text("Reading."),
          toolPart("read", "output-available")
        ])
      ],
      "run:1",
      1
    );
    expect(outcome.reply).toBe("");
  });

  it("names the run a recovery is about from the latest user message", () => {
    expect(latestRunId([user("u1", "run:2"), assistant("a1", [])])).toBe(
      "run:2"
    );
    expect(latestRunId([])).toBeUndefined();
  });
});

describe("reading a sub-agent run's result", () => {
  it("reads a run whole across a continuation written as its own message", () => {
    const summary = readRunSummary([
      user("u1", "t1", 1, "fix the tests"),
      assistant("a1", [
        text("I'll read the tests first."),
        toolPart("read", "output-error")
      ]),
      assistant("a2", [
        toolPart("read", "output-available"),
        text("Fixed: the fixture was stale.")
      ])
    ]);
    expect(summary).toBe(
      "I'll read the tests first.\nFixed: the fixture was stale."
    );
  });

  it("reads only the latest run", () => {
    expect(
      readRunSummary([
        user("u1", "t1"),
        assistant("a1", [text("first run")]),
        user("u2", "t1"),
        assistant("a2", [text("second run")])
      ])
    ).toBe("second run");
  });

  it("is empty for a run that said nothing, so Think's own fallback applies", () => {
    expect(
      readRunSummary([
        user("u1", "t1"),
        assistant("a1", [toolPart("lookup", "output-available")])
      ])
    ).toBe("");
  });
});
