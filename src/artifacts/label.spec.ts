import { describe, it, expect } from "vitest";
import { subagentNoteLabel } from "./label.js";

describe("a note's author", () => {
  it("names the sub-agent and its run, both halves always", () => {
    expect(subagentNoteLabel({ type: "Coder", ordinal: 0 })).toBe("Coder 0");
  });
});
