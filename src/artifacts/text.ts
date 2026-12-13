/**
 * A link's answer as markdown, for a reader that is not a browser.
 *
 * The page under a link is a script that fills itself from the routes behind
 * it ({@link file://./viewer.ts artifactViewerHtml}), with no more than a title
 * and a line about the link in its head, so a client that runs no script gets
 * markup carrying none of the artifact: `curl`, a shell in a container,
 * anything piping a link into a file. The same URL answers it with the text instead. Nothing new is
 * published: the routes under the link already serve all of it to whoever
 * holds the token.
 *
 * ## Every heading in the document was written by its writer
 *
 * A document's text, and a note's, goes in byte-identical, its own headings
 * included, so what a reader greps, quotes back or pipes into a file is what a
 * writer wrote. The answer's own words stay out of the heading namespace: what
 * the link opens is front matter, and each note of a transcript is introduced
 * by a thematic rule and a bold frame line, constructs other than a heading.
 *
 * The invariant holds for a reader that knows front matter: a parser without
 * it reads the opening `---` as a rule and the fields under it as a setext
 * heading, which is CommonMark working as specified. No frame is unforgeable
 * either: a note may carry a `---` line, and fencing each note to close that
 * would cost every note its formatting.
 */

import type { ArtifactApproval, ArtifactFormat } from "./repo.js";
import type { ArtifactEntry } from "./events.js";

/** What a client has to ask for to be served the viewer page. */
const HTML = "text/html";

/**
 * Whether this request's `Accept` asks for the page.
 *
 * **HTML is the opt-in, and everything else is the text.** A browser always
 * lists `text/html`; `curl` and a bare `fetch` send the wildcard range, and a
 * request with no `Accept` at all asks for nothing in particular. Reading a
 * wildcard as "the page" would leave every non-browser reader with the markup
 * it cannot use, which is the whole failure this answers.
 *
 * Media ranges only: a range's parameters are ignored, so a client that lists
 * `text/html` and then refuses it with `q=0` still gets the page. Nothing sends
 * that, and honouring it would mean carrying a quality-value parser for a
 * two-representation route.
 */
export function wantsHtml(accept: string | null): boolean {
  if (!accept) return false;
  return accept
    .split(",")
    .some((range) => range.split(";")[0]!.trim().toLowerCase() === HTML);
}

/**
 * Fetchers that show a preview of a link where it was posted, by user agent:
 * they read the page's title and Open Graph tags, and what they send as
 * `Accept` is undocumented, so {@link wantsHtml} cannot be relied on for them.
 * Slack's is the one a gate posts links where.
 */
const LINK_PREVIEWERS = /\bSlackbot-LinkExpanding\b/;

/** Whether this request is a link preview's, which is served the page. */
export function isLinkPreview(userAgent: string | null): boolean {
  return userAgent !== null && LINK_PREVIEWERS.test(userAgent);
}

/**
 * A document in a line, for a preview of its link: its format, the version the
 * link opens, and its approval: that version's, with who and when, or which
 * version holds it, or none.
 */
export function documentSummary(input: {
  format: ArtifactFormat;
  version: string;
  /** The version's place in the history, the first being 1. */
  number: number;
  count: number;
  approval: ArtifactApproval | null;
}): string {
  const kind = input.format === "html" ? "HTML document" : "Markdown document";
  const which = `version ${input.number} of ${input.count}`;
  const approval = input.approval;
  let state = "not approved";
  if (approval?.version === input.version) {
    const at = new Date(approval.at)
      .toISOString()
      .slice(0, 16)
      .replace("T", " ");
    state = `approved ${at} UTC${approval.by ? ` by ${approval.by}` : ""}`;
  } else if (approval) {
    state = "another version is approved";
  }
  return `${kind} · ${which} · ${state}`;
}

/**
 * What every answer under a link carries beside its content type: the token
 * is in the address, and what is behind it changes while a run is going, with
 * each edit, and ages out.
 *
 * **No `Vary: Accept` beside them.** A representation chosen by a request
 * header needs one so that a cache keys on it, and `no-store` already says the
 * stronger thing: neither answer may be stored, so none can be served back to
 * the reader that asked for the other.
 */
export const UNCACHED_AND_UNINDEXED = {
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow"
};

/**
 * The characters a YAML double-quoted scalar spells with a named escape. `NEL`,
 * `LINE SEPARATOR` and `PARAGRAPH SEPARATOR` are among them because they are
 * breaks under YAML 1.1 and printable under 1.2, so writing one out raw would
 * make the field's value depend on which version read it.
 */
const YAML_ESCAPES: Record<string, string> = {
  "\\": "\\\\",
  '"': '\\"',
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\u0085": "\\N",
  "\u2028": "\\L",
  "\u2029": "\\P"
};

/**
 * A writer's string as a YAML double-quoted scalar.
 *
 * **Quoted always.** A title is a writer's string and nothing validates it:
 * `title: Plan: v2` is not YAML at all, so there is no value for which leaving
 * the quotes off is worth deciding. What is escaped is what a double-quoted
 * scalar cannot carry raw: the quote and the backslash themselves, every line
 * break, and the control characters YAML excludes from its printable set.
 */
function yamlString(value: string): string {
  let out = '"';
  for (const character of value) {
    if (character in YAML_ESCAPES) {
      out += YAML_ESCAPES[character];
    } else if (character < " " || character === "\u007f") {
      // Every other non-printable, by code point. YAML's `\x` takes exactly two
      // hex digits, which is all a C0 control or `DEL` needs.
      out += `\\x${character.codePointAt(0)!.toString(16).padStart(2, "0")}`;
    } else {
      out += character;
    }
  }
  return `${out}"`;
}

/** A run's transcript, as the markdown writes it. */
export interface TranscriptContents {
  /** The status the run settled in, or `null` while it runs. */
  status: string | null;
  entries: ArtifactEntry[];
}

/**
 * A transcript written out: the status it settled in as front matter, then
 * each note under a rule and a frame line naming who wrote it and when.
 *
 * The frame line carries the label and the ISO time because a reader has to
 * tell one note's text from the next one's. A card contributes its title and
 * status to the frame and no section: a section is behind a disclosure on the
 * page, and a document has none, so every body would be in front of every
 * reader. A tool call therefore reads as which tool ran and how it ended, not
 * what it answered. A call and its result are two frames here, in the order
 * recorded, where the page folds them into one card.
 *
 * **The front matter's closing `---` is the first note's rule**, so only the
 * notes after it carry one. A transcript with no notes says so.
 */
export function transcriptMarkdown(contents: TranscriptContents): string {
  const fields = [`artifact: ${yamlString("transcript")}`];
  if (contents.status !== null) {
    fields.push(`status: ${yamlString(contents.status)}`);
  }
  const parts = [["---", ...fields, "---"].join("\n")];
  if (contents.entries.length === 0) {
    parts.push("Nothing has been recorded on this transcript.");
  }
  contents.entries.forEach((entry, index) => {
    const frame = [
      `**${entry.label}**`,
      entry.detail?.title,
      entry.detail?.status
    ]
      .filter(Boolean)
      .concat(new Date(entry.at).toISOString())
      .join(" · ");
    if (index > 0) parts.push("---");
    parts.push(frame, entry.text);
  });
  // A trailing newline: a document somebody pipes into a file or reads in a
  // terminal.
  return `${parts.join("\n\n")}\n`;
}

/** A document's version, as the markdown writes it. */
export interface DocumentContents {
  title: string;
  format: ArtifactFormat;
  /** The version written out. */
  version: string;
  live: string;
  /** The approval that holds, on whichever version it named, or `null`. */
  approval: ArtifactApproval | null;
  text: string;
}

/**
 * A document's version written out: its title, which version this is, and
 * whether it is the live one or the approved one, with the approval that holds
 * wherever it is, as front matter, then the text. A markdown document's text follows as written; an HTML one's in a
 * fence longer than any run of backticks in it, so none of it closes the
 * fence.
 */
export function documentMarkdown(contents: DocumentContents): string {
  const fields = [
    `title: ${yamlString(contents.title)}`,
    `version: ${yamlString(contents.version)}`,
    `live: ${contents.version === contents.live}`,
    `approved: ${contents.version === contents.approval?.version}`,
    ...(contents.approval
      ? [
          `approved_version: ${yamlString(contents.approval.version)}`,
          ...(contents.approval.by
            ? [`approved_by: ${yamlString(contents.approval.by)}`]
            : []),
          `approved_at: ${yamlString(new Date(contents.approval.at).toISOString())}`
        ]
      : [])
  ];
  const head = ["---", ...fields, "---"].join("\n");
  if (contents.format === "markdown") {
    return `${head}\n\n${contents.text.replace(/\n?$/, "\n")}`;
  }
  const longest = Math.max(
    2,
    ...[...contents.text.matchAll(/`+/g)].map((m) => m[0].length)
  );
  const fence = "`".repeat(longest + 1);
  return `${head}\n\n${fence}html\n${contents.text.replace(/\n?$/, "\n")}${fence}\n`;
}

/** Markdown as the response. */
export function markdownResponse(markdown: string): Response {
  return new Response(markdown, {
    headers: {
      ...UNCACHED_AND_UNINDEXED,
      "content-type": "text/markdown; charset=utf-8"
    }
  });
}

/**
 * The answer to a link that opens nothing. The sentence names both reasons,
 * because a reader cannot tell them apart and they lead opposite places: a
 * wrong link is worth re-reading, and an expired one is gone. Plain text,
 * since a sentence is not a document.
 */
export function notFoundResponse(): Response {
  return new Response(
    "No such artifact. Either the link is wrong, or what it opened has " +
      "expired and been deleted.\n",
    {
      status: 404,
      headers: {
        ...UNCACHED_AND_UNINDEXED,
        "content-type": "text/plain; charset=utf-8"
      }
    }
  );
}
