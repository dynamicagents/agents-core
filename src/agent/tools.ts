import { tool, type Tool } from "ai";
import {
  HITL_APPROVE_OPTION_ID,
  HITL_REJECT_OPTION_ID,
  type HitlAnswer,
  type HitlApprovalQuestion,
  type HitlRequestData
} from "@dynamicagents/g2a-protocol";
import { z } from "zod";

/**
 * The tools core gives every agent. None of them is prompt copy: each is a
 * protocol fact (asking the caller), described once.
 */

const nonBlank = (label: string) =>
  z
    .string()
    .min(1)
    .regex(/\S/, { error: `${label} must not be blank` });

// --- ask_user ----------------------------------------------------------------

export const ASK_USER_TOOL_NAME = "ask_user";

/**
 * The most answers one question may offer. Past a handful a question is a
 * form, and the person is better served typing what they mean.
 */
export const MAX_ASK_OPTIONS = 6;

const askOptionSchema = z.object({
  label: nonBlank("label").describe("What they pick, in a few words."),
  description: nonBlank("description")
    .optional()
    .describe("What picking it means, when the label alone does not say."),
  example: nonBlank("example")
    .optional()
    .describe(
      "A concrete sample of what picking it produces — a snippet, a draft, a layout — in Markdown, when seeing it helps them choose."
    )
});

const askQuestionSchema = z.object({
  question: nonBlank("question").describe(
    "The question, as the person will read it. Say what you need to know and why, briefly — they read it away from everything you have looked at."
  ),
  header: nonBlank("header")
    .optional()
    .describe("A word or two naming the question, shown where room is short."),
  options: z
    .array(askOptionSchema)
    .min(2)
    .max(MAX_ASK_OPTIONS)
    .optional()
    .describe(
      "Answers they can pick from, when the question has a short list of them. They can always write an answer of their own beside them, so list no 'Other' option. Leave out to have them type an answer."
    ),
  multiple: z
    .boolean()
    .optional()
    .describe("Whether they may pick more than one of `options`."),
  artifact: nonBlank("artifact")
    .optional()
    .describe(
      "The id of an artifact you made for them to approve, such as a plan, with the version they approve in `version`. They get its link with your question, and answer Approve, Reject, or with a comment, so leave `options` out. Approving marks that version approved; an edit after it makes a new version, which needs approving again."
    ),
  version: nonBlank("version")
    .optional()
    .describe(
      "The version of `artifact` to approve: the one artifact_create or artifact_edit gave you last, so they approve what you mean them to."
    )
});

export const askUserInputSchema = z
  .object({
    prompt: nonBlank("prompt")
      .optional()
      .describe(
        "Why you are asking, when the questions need it: what they read before them."
      ),
    questions: z
      .array(askQuestionSchema)
      .min(1)
      .describe(
        "Every question you need answered now. They answer them together, and you get every answer in one message."
      )
  })
  .superRefine(({ questions }, ctx) => {
    const seen = new Set<string>();
    questions.forEach((q, i) => {
      if ((q.artifact === undefined) !== (q.version === undefined)) {
        ctx.addIssue({
          code: "custom",
          path: [
            "questions",
            i,
            q.artifact === undefined ? "artifact" : "version"
          ],
          message:
            "An approval names its artifact and the version of it to approve, both."
        });
      }
      if (q.artifact === undefined) return;
      if (q.options) {
        ctx.addIssue({
          code: "custom",
          path: ["questions", i, "options"],
          message:
            "An approval is answered Approve or Reject: leave `options` out."
        });
      }
      if (seen.has(q.artifact)) {
        ctx.addIssue({
          code: "custom",
          path: ["questions", i, "artifact"],
          message: "Ask to approve each artifact once."
        });
      }
      seen.add(q.artifact);
    });
  });

export type AskUserInput = z.infer<typeof askUserInputSchema>;

/** What `ask_user` tells the model, on every harness. */
export const ASK_USER_DESCRIPTION =
  "Ask the person you are working for. Ask as soon as you know what you need, and carry on with whatever does not depend on the answer: asking stops nothing, and the answers arrive as a message of their own. Put every question you need answered now in this one call: they answer them together. When nothing is left to do until they answer, end with your closing message: the questions appear right below it, so do not repeat them there. Give each option a short label, say what it means in its description, and show it in an example when seeing it helps. Use it for a decision or a fact the work needs and only they have, not to announce what you are about to do, and not to confirm what you already know.";

/**
 * Ask the person the task is for. The definition alone: a harness offers it
 * with an `execute` that records the question, and answers {@link ASKED}.
 */
export const askUserTool: Tool<AskUserInput> = tool({
  description: ASK_USER_DESCRIPTION,
  inputSchema: askUserInputSchema
});

/**
 * The result an answered `ask_user` call carries in the history: the call was
 * made, and the answer is a message of its own rather than this result. It says
 * where the question reads because the model always writes once more after it:
 * those words go out first, and the question below them (`SessionRuns.ask`).
 */
export const ASKED =
  "Asked. Their answer arrives as a message of its own. Carry on with what does not depend on it. If nothing is left, end with your closing message: the question appears right below it.";

/** An approval's verdict, from its option ids: a typed answer with neither is a comment. */
function approvalVerdict(
  answer: HitlAnswer
): "approved" | "rejected" | "comment" {
  const picked = answer.optionIds?.[0];
  if (picked === HITL_APPROVE_OPTION_ID) return "approved";
  if (picked === HITL_REJECT_OPTION_ID) return "rejected";
  return "comment";
}

/**
 * What the model reads of an approval after the person's words: what took
 * effect, from the option ids, whatever the words say. An approval marks the
 * version asked about; a rejection or a comment marks nothing.
 *
 * One whose version does not hold the mark says why only as far as the agent
 * can tell, as {@link UNAPPROVABLE_ARTIFACT} does: the artifact is gone or not
 * this identity's, the question named no version, or a later approval of the
 * artifact holds the mark.
 */
export function approvalNote(
  question: HitlApprovalQuestion,
  answer: HitlAnswer,
  version: string | null,
  marked: boolean
): string {
  const which = `The answer to "${question.prompt}"`;
  const verdict = approvalVerdict(answer);
  if (verdict === "rejected") {
    return `${which} was a rejection: no version is marked approved by it.`;
  }
  if (verdict === "comment") {
    return `${which} was a comment, neither approving nor rejecting: no version is marked approved by it.`;
  }
  if (!marked || version === null) {
    return `${which} was an approval, but its version does not hold the mark: the artifact is gone or not yours, or a later approval of it holds the mark.`;
  }
  return `${which} marked version ${version} approved. An edit after it makes a new version, which needs approving again.`;
}

/**
 * What the model reads when it names an artifact version the agent will not
 * put to the person. It says why only as far as the agent can know.
 */
export const UNAPPROVABLE_ARTIFACT =
  "Not an artifact version you can ask the person to approve: the artifact is unknown here, not yours, expired, or has no such version. Ask with the id and a version artifact_create or artifact_edit gave you, or ask without one.";

/**
 * What the model reads of an answer, with other requests still open: which one
 * it answers. Beside two open questions, a bare "Yes" is the model's guess.
 */
export function answeredRequestNote(request: HitlRequestData): string {
  return `This answers "${requestTitle(request)}".`;
}

/**
 * An answer's turn: the person's words as the gate sent them, then what only
 * this agent knows about them. The words are the gate's because the gate says
 * who is speaking in every turn it sends, in its own terms, and an answer is a
 * turn like any other; the notes follow them so whatever the gate puts first
 * stays first.
 */
export function answerTurnText(words: string, notes: string[]): string {
  return notes.length ? `${words}\n\n${notes.join("\n")}` : words;
}

/** What the model reads when nobody answered a request before it expired. */
export function expiredRequestText(request: HitlRequestData): string {
  return `Nobody answered "${requestTitle(request)}" before it expired. Go on without the answer, or ask again.`;
}

/** What a request asks, in a line: its prompt, or its first question. */
function requestTitle(request: HitlRequestData): string {
  return request.prompt ?? request.questions[0]?.prompt ?? "";
}
