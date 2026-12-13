/**
 * The routes under an artifact link, as one delegation a Worker's `fetch` can
 * make.
 *
 * ```ts
 * export default {
 *   async fetch(request: Request, env: Env) {
 *     return (await handleArtifactRoute(request, env)) ?? a2a(request, env);
 *   }
 * };
 * ```
 *
 * It is a helper rather than a mount because an agent Worker already has a
 * router ({@link file://../worker/index.ts createA2AWorker}) and these paths
 * have nothing to do with A2A: they are not gate-authenticated, they carry no
 * tenant, and they answer whoever holds the link. The link's token is signed
 * ({@link file://./link.ts verifyLink}), so it is the whole of what a route
 * needs to know what it may read.
 */

import { getAgentByName, type Agent } from "agents";
import type { ArtifactsEnv } from "../env.js";
import { assertArtifactsBound, type ArtifactsBinding } from "./binding.js";
import { ARTIFACT_EVENTS, resumeFrom, sseFrame } from "./events.js";
import { verifyLink, type LinkClaims } from "./link.js";
import { parseArtifactPath, type ArtifactRoute } from "./path.js";
import { ARTIFACT_FILES, describeRepo, readVersion } from "./repo.js";
import {
  documentMarkdown,
  markdownResponse,
  notFoundResponse,
  transcriptMarkdown,
  UNCACHED_AND_UNINDEXED,
  wantsHtml
} from "./text.js";
import {
  transcriptEntry,
  transcriptStatus,
  type TranscriptPage
} from "./transcript.js";
import { artifactViewerResponse } from "./viewer.js";

/** How often a transcript's stream asks the identity for what is new. */
const POLL_MS = 2_000;

/**
 * How long one stream stays open before it closes with `resume`. Each poll is
 * a subrequest of the request holding the stream open, so a window bounds
 * them, and the reader's reconnect opens the next.
 */
const STREAM_WINDOW_MS = 60_000;

/** How soon a reader reconnects, written as the stream's `retry`. */
const RECONNECT_MS = 1_000;

/**
 * The most a markdown transcript reads: past it, the document ends where it
 * stopped. Each read is a subrequest, and a paid plan allows ten thousand.
 */
const MARKDOWN_READS = 200;

/** The identity a transcript link names, as the route calls it. */
interface TranscriptSource {
  transcript(
    session: string,
    runId: string,
    after: number
  ): Promise<TranscriptPage>;
}

type TranscriptClaims = Extract<LinkClaims, { kind: "transcript" }>;
type DocumentClaims = Extract<LinkClaims, { kind: "artifact" }>;

/**
 * Serve `/a/<token>` and the routes under it, or `null` for anything else,
 * including a path under the prefix carrying something that is not a token.
 *
 * `null`, not a 404: a path this does not claim belongs to whatever the Worker
 * would have done with it, and answering for it would make mounting this an
 * act with consequences elsewhere.
 *
 * **One link, two representations.** `/a/<token>` answers the viewer page to a
 * client that asked for HTML and the text as markdown to one that did not, so
 * the same URL serves a person and an agent: see
 * {@link file://./text.ts wantsHtml}.
 *
 * Throws {@link file://./binding.ts ArtifactsNotBoundError} without the
 * binding, for any request it would answer and before reading the token, so a
 * deployment that mounted the helper and wired nothing answers 500 rather than
 * a page that blames the link.
 */
export async function handleArtifactRoute(
  request: Request,
  env: ArtifactsEnv
): Promise<Response | null> {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  const matched = parseArtifactPath(url.pathname);
  if (matched === null) return null;
  const binding = assertArtifactsBound(env);
  const claims = await verifyLink(env.A2A_SIGNING_KEY, matched.token);
  if (claims === null) return notFoundResponse();

  if (matched.route === "page" && wantsHtml(request.headers.get("accept"))) {
    // The same bytes for every link: the page reads what it opens from the
    // routes below, and says so when they answer 404.
    return artifactViewerResponse();
  }
  if (claims.kind === "artifact") {
    return documentRoute(
      binding,
      claims,
      matched.route,
      url.searchParams.get("version")
    );
  }
  const ns = (env as unknown as Record<string, unknown>)[claims.agent.binding];
  if (!ns) return notFoundResponse();
  const identity = (await getAgentByName(
    ns as DurableObjectNamespace<Agent>,
    claims.agent.name
  )) as unknown as TranscriptSource;
  if (matched.route === "events") {
    return transcriptStream(request, identity, claims);
  }
  if (matched.route === "page") return transcriptDocument(identity, claims);
  return notFoundResponse();
}

/**
 * A document's routes: its text as markdown, its versions as JSON, and one
 * version's file as it was written. `version` names one; left out, the live
 * one. A version the repository does not hold is a 404, not the live one.
 */
async function documentRoute(
  binding: ArtifactsBinding,
  claims: DocumentClaims,
  route: ArtifactRoute["route"],
  asked: string | null
): Promise<Response> {
  if (route === "events") return notFoundResponse();
  const repo = await describeRepo(binding, claims.repo);
  if (repo === null) return notFoundResponse();
  const live = repo.versions[0]!.version;
  if (route === "versions") {
    return Response.json(
      {
        title: repo.title,
        format: claims.format,
        live,
        approved: repo.approved,
        versions: repo.versions
      },
      { headers: UNCACHED_AND_UNINDEXED }
    );
  }
  const version = asked ?? live;
  if (!repo.versions.some((v) => v.version === version)) {
    return notFoundResponse();
  }
  const path = ARTIFACT_FILES[claims.format];
  const text = await readVersion(binding, claims.repo, path, version);
  if (text === null) return notFoundResponse();
  if (route === "raw") {
    return new Response(text, {
      headers: {
        ...UNCACHED_AND_UNINDEXED,
        "content-type": `${claims.format === "html" ? "text/html" : "text/markdown"}; charset=utf-8`,
        // Opened on its own or in the page's frame, a document's scripts run
        // in an opaque origin: no cookie, no storage and no request as this
        // one, no form, no popup and no navigating its viewer away.
        "content-security-policy": "sandbox allow-scripts",
        "x-content-type-options": "nosniff"
      }
    });
  }
  return markdownResponse(
    documentMarkdown({
      title: repo.title,
      format: claims.format,
      version,
      live,
      approved: repo.approved,
      text
    })
  );
}

/** A transcript as markdown: every note read so far, and how it settled. */
async function transcriptDocument(
  identity: TranscriptSource,
  claims: TranscriptClaims
): Promise<Response> {
  const entries = [];
  let ended = null;
  let cursor = claims.from;
  for (let read = 0; read < MARKDOWN_READS; read++) {
    const page = await identity.transcript(
      claims.session,
      claims.runId,
      cursor
    );
    if (page.gone) {
      if (read === 0) return notFoundResponse();
      break;
    }
    entries.push(...page.notes.map(transcriptEntry));
    ended ??= page.ended;
    cursor = page.cursor;
    if (!page.more) break;
  }
  return markdownResponse(
    transcriptMarkdown({
      status: ended ? transcriptStatus(ended) : null,
      entries
    })
  );
}

/**
 * A transcript's stream: its notes as `entry` frames, read every
 * {@link POLL_MS} from the identity, `settled` once the run's end is read and
 * nothing after it is left, and `resume` when the window closes first.
 *
 * Polled rather than pushed, so nothing holds a reader between reads: the
 * stream survives the session's eviction and a deploy, and a reconnect from
 * `Last-Event-ID` reads on from there. The id advances through the session's
 * other events too, by a frame carrying the id alone, which the reader keeps
 * without dispatching, so a reconnect does not read them again.
 *
 * The first read is made before answering, so a link whose session is gone is
 * a 404, which the page tells from a dropped connection.
 */
async function transcriptStream(
  request: Request,
  identity: TranscriptSource,
  claims: TranscriptClaims
): Promise<Response> {
  let cursor = Math.max(
    claims.from,
    resumeFrom(request.headers.get("last-event-id"))
  );
  const first = await identity.transcript(claims.session, claims.runId, cursor);
  if (first.gone) return notFoundResponse();

  const { readable, writable } = new TransformStream<Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const write = (frame: string) => writer.write(encoder.encode(frame));

  const stream = async () => {
    let page: TranscriptPage = first;
    let ended = first.ended;
    await write(`retry: ${RECONNECT_MS}\n\n`);
    // A run already ended opens as ended, though `settled` waits for the rest
    // of the session, where a late note of the run may still be.
    await write(
      sseFrame(ARTIFACT_EVENTS.ready, {
        kind: "transcript",
        status: ended ? transcriptStatus(ended) : null,
        now: Date.now()
      })
    );
    const closeAt = Date.now() + STREAM_WINDOW_MS;
    for (;;) {
      // Swept while streaming: the reconnect answers 404, and the page says so.
      if (page.gone) return;
      ended ??= page.ended;
      // Past the run's end, no frame moves the reader's last id, and `settled`
      // carries none: a reconnect from beyond the end would never read it, so
      // one before `settled` arrives reads the end again instead.
      for (const note of page.notes) {
        await write(
          sseFrame(
            ARTIFACT_EVENTS.entry,
            transcriptEntry(note),
            ended ? undefined : note.seq
          )
        );
      }
      if (page.cursor > cursor) {
        cursor = page.cursor;
        if (!ended) await write(`id: ${cursor}\n\n`);
      }
      if (ended && !page.more) {
        await write(
          sseFrame(ARTIFACT_EVENTS.settled, { status: transcriptStatus(ended) })
        );
        return;
      }
      if (!page.more) {
        if (Date.now() >= closeAt) {
          await write(sseFrame(ARTIFACT_EVENTS.resume, {}));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        await write(": ping\n\n");
      }
      page = await identity.transcript(claims.session, claims.runId, cursor);
    }
  };
  // A reader that left fails the next write, which ends the loop.
  void stream()
    .catch(() => {})
    .finally(() => writer.close().catch(() => {}));

  return new Response(readable, {
    headers: {
      ...UNCACHED_AND_UNINDEXED,
      "content-type": "text/event-stream; charset=utf-8"
    }
  });
}
