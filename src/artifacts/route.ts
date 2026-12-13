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
import type { OperationResult } from "../contract/harness.js";
import type { ArtifactsEnv } from "../env.js";
import { assertArtifactsBound, type ArtifactsBinding } from "./binding.js";
import { ARTIFACT_EVENTS, resumeFrom, sseFrame } from "./events.js";
import { verifyLink, type LinkClaims } from "./link.js";
import { artifactPath, parseArtifactPath, type ArtifactRoute } from "./path.js";
import { ARTIFACT_FILES, describeRepo, readVersion } from "./repo.js";
import {
  documentMarkdown,
  documentSummary,
  isLinkPreview,
  markdownResponse,
  notFoundResponse,
  transcriptMarkdown,
  UNCACHED_AND_UNINDEXED,
  wantsHtml
} from "./text.js";
import {
  transcriptEntry,
  transcriptStatus,
  type TranscriptNote,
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
 * The most a transcript's markdown, or its page's summary, reads: past it, the
 * document ends where it stopped. Each read is a subrequest, and a paid plan
 * allows ten thousand.
 */
const TRANSCRIPT_READS = 200;

/** The identity a transcript link names, as the route calls it. */
interface TranscriptSource {
  transcript(
    session: string,
    runId: string,
    after: number
  ): Promise<TranscriptPage>;
}

type TranscriptClaims = Extract<LinkClaims, { kind: "transcript" }>;
type DocumentClaims = Extract<LinkClaims, { kind: "document" }>;

/** What a page says of a link that opens nothing. */
const GONE_PAGE = {
  title: "Not found",
  description: "This link opens nothing. It may have expired, or been mistyped."
};

/**
 * Serve `/a/<kind>/<token>` and the routes under it, or `null` for anything
 * else, including a path under the prefix carrying something that is not a
 * token. A path that names another kind than its token's, or none, is
 * redirected to the one its token names.
 *
 * `null`, not a 404: a path this does not claim belongs to whatever the Worker
 * would have done with it, and answering for it would make mounting this an
 * act with consequences elsewhere.
 *
 * **One link, two representations.** A link answers the viewer page to a
 * client that asked for HTML, or that previews links, and the text as markdown
 * to one that did not, so the same URL serves a person and an agent: see
 * {@link file://./text.ts wantsHtml}. The page carries the link's own title
 * and a line about it, for whatever shows a preview of the link.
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
  if (matched.kind !== claims.kind) {
    return Response.redirect(
      `${url.origin}${artifactPath(claims.kind, matched.token, matched.route)}${url.search}`,
      301
    );
  }

  const page =
    matched.route === "page" &&
    (wantsHtml(request.headers.get("accept")) ||
      isLinkPreview(request.headers.get("user-agent")));
  const asked = url.searchParams.get("version");
  if (claims.kind === "document") {
    return page
      ? documentPage(binding, claims, asked)
      : documentRoute(binding, claims, matched.route, asked);
  }
  const ns = (env as unknown as Record<string, unknown>)[claims.agent.binding];
  if (!ns)
    return page ? artifactViewerResponse(GONE_PAGE, 404) : notFoundResponse();
  const identity = (await getAgentByName(
    ns as DurableObjectNamespace<Agent>,
    claims.agent.name
  )) as unknown as TranscriptSource;
  if (page) return transcriptPage(identity, claims);
  if (matched.route === "events") {
    return transcriptStream(request, identity, claims);
  }
  if (matched.route === "page") return transcriptDocument(identity, claims);
  return notFoundResponse();
}

/**
 * The viewer for a document, titled with it and summed up in a line: what it
 * is, which version the link opens, and its approval. It reads the rest from
 * the routes below.
 */
async function documentPage(
  binding: ArtifactsBinding,
  claims: DocumentClaims,
  asked: string | null
): Promise<Response> {
  const repo = await describeRepo(binding, claims.repo);
  if (repo === null) return artifactViewerResponse(GONE_PAGE, 404);
  const version = asked ?? repo.versions[0]!.version;
  const index = repo.versions.findIndex((v) => v.version === version);
  if (index === -1) {
    return artifactViewerResponse(
      { title: repo.title, description: "This artifact has no such version." },
      404
    );
  }
  return artifactViewerResponse({
    title: repo.title,
    description: documentSummary({
      format: claims.format,
      version,
      number: repo.versions.length - index,
      count: repo.versions.length,
      approval: repo.approvals[0] ?? null
    })
  });
}

/** The viewer for a transcript, summed up by how its run ended. */
async function transcriptPage(
  identity: TranscriptSource,
  claims: TranscriptClaims
): Promise<Response> {
  const read = await readTranscript(identity, claims);
  if (read === null) return artifactViewerResponse(GONE_PAGE, 404);
  return artifactViewerResponse({
    title: "Run transcript",
    description: read.ended
      ? `The run ${transcriptStatus(read.ended)}.`
      : read.more
        ? "A run's notes, as it works."
        : "The run is live."
  });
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
        approved: repo.approvals[0] ?? null,
        approvals: repo.approvals,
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
      approval: repo.approvals[0] ?? null,
      text
    })
  );
}

/** A transcript as markdown: every note read so far, and how it settled. */
async function transcriptDocument(
  identity: TranscriptSource,
  claims: TranscriptClaims
): Promise<Response> {
  const read = await readTranscript(identity, claims);
  if (read === null) return notFoundResponse();
  return markdownResponse(
    transcriptMarkdown({
      status: read.ended ? transcriptStatus(read.ended) : null,
      entries: read.notes.map(transcriptEntry)
    })
  );
}

/**
 * A transcript from its start, read page by page up to
 * {@link TRANSCRIPT_READS}: its notes, how its run ended if that was read, and
 * whether more was left. `null` when its session is gone.
 */
async function readTranscript(
  identity: TranscriptSource,
  claims: TranscriptClaims
): Promise<{
  notes: TranscriptNote[];
  ended: OperationResult | null;
  more: boolean;
} | null> {
  const notes: TranscriptNote[] = [];
  let ended: OperationResult | null = null;
  let more = true;
  let cursor = claims.from;
  for (let read = 0; read < TRANSCRIPT_READS && more; read++) {
    const page = await identity.transcript(
      claims.session,
      claims.runId,
      cursor
    );
    if (page.gone) {
      if (read === 0) return null;
      break;
    }
    notes.push(...page.notes);
    ended ??= page.ended;
    cursor = page.cursor;
    more = page.more;
  }
  return { notes, ended, more };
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
