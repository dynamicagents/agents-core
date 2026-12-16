/**
 * The URLs under an artifact link, and the one parser that reads them.
 *
 * Dependency-free on purpose: the Worker edge matches these paths before it has
 * verified anything ({@link file://./route.ts handleArtifactRoute}), and the
 * agent builds the links a thread is given from the same prefix.
 */

/** Path prefix every artifact URL sits under. */
export const ARTIFACT_PATH_PREFIX = "/a/";

/**
 * What a token is allowed to look like before it is verified: a compact JWS,
 * three base64url segments (see {@link file://./link.ts verifyLink}).
 */
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** What a link opens, as its path names it: its token's `kind`. */
export const ARTIFACT_KINDS = ["document", "transcript"] as const;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** The routes under a link, beside the page itself. */
const SUBROUTES = ["events", "raw", "versions"] as const;

/** What may stand where the kind does, before the token says which it is. */
const WORD = /^[a-z][a-z-]*$/;

/** A matched artifact URL. */
export interface ArtifactRoute {
  /**
   * The kind the path names, or `null` for a path that names none. The route
   * sends any other than its token's on to the link the token names.
   */
  kind: string | null;
  token: string;
  /**
   * `page` is the viewer, or the markdown for a reader that is not a browser;
   * `events` a transcript's stream; `raw` a document's file; `versions` a
   * document's versions.
   */
  route: "page" | (typeof SUBROUTES)[number];
}

/**
 * Match `/a/<kind>/<token>` and the routes under it, or `null` for anything
 * else, including a path whose token is not shaped as one. A path with no
 * kind, or a word that is not its token's, still matches, so the route can
 * send it on rather than answer 404 for a link that opens something.
 */
export function parseArtifactPath(pathname: string): ArtifactRoute | null {
  if (!pathname.startsWith(ARTIFACT_PATH_PREFIX)) return null;
  const parts = pathname.slice(ARTIFACT_PATH_PREFIX.length).split("/");
  if (parts.length > 1 && parts.at(-1) === "") parts.pop();
  const at = TOKEN.test(parts[0]!) ? 0 : TOKEN.test(parts[1] ?? "") ? 1 : -1;
  if (at === -1) return null;
  const kind = at === 1 ? parts[0]! : null;
  if (kind !== null && !WORD.test(kind)) return null;
  const token = parts[at]!;
  const tail = parts.slice(at + 1);
  if (tail.length === 0) return { kind, token, route: "page" };
  const sub = SUBROUTES.find((r) => tail.length === 1 && tail[0] === r);
  return sub ? { kind, token, route: sub } : null;
}

/** The path of a link, or of a route under it, for a token of `kind`. */
export function artifactPath(
  kind: ArtifactKind,
  token: string,
  route: ArtifactRoute["route"] = "page"
): string {
  const path = `${ARTIFACT_PATH_PREFIX}${kind}/${token}`;
  return route === "page" ? path : `${path}/${route}`;
}

/** The shareable link for one artifact, on the origin serving its route. */
export function artifactViewerUrl(
  origin: string,
  kind: ArtifactKind,
  token: string
): string {
  return `${origin}${artifactPath(kind, token)}`;
}

/**
 * A link as a thread is given it: markdown, labelled, since its token is long
 * and a gate renders the label in its place. The label stays on one line and
 * cannot close the brackets around it.
 */
export function labelledLink(label: string, url: string): string {
  const text = label
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\[\]]/g, "\\$&");
  return `[${text}](${url})`;
}
