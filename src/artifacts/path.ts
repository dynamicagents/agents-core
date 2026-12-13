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

/** The routes under a link, beside the page itself. */
const SUBROUTES = ["events", "raw", "versions"] as const;

/** A matched artifact URL. */
export interface ArtifactRoute {
  token: string;
  /**
   * `page` is the viewer, or the markdown for a reader that is not a browser;
   * `events` a transcript's stream; `raw` a document's file; `versions` a
   * document's versions.
   */
  route: "page" | (typeof SUBROUTES)[number];
}

/**
 * Match `/a/<token>` and the routes under it, or `null` for anything else,
 * including a path whose token is not shaped as one.
 */
export function parseArtifactPath(pathname: string): ArtifactRoute | null {
  if (!pathname.startsWith(ARTIFACT_PATH_PREFIX)) return null;
  const rest = pathname.slice(ARTIFACT_PATH_PREFIX.length);
  const slash = rest.indexOf("/");
  const token = slash === -1 ? rest : rest.slice(0, slash);
  const tail = slash === -1 ? "" : rest.slice(slash);
  if (!TOKEN.test(token)) return null;
  if (tail === "" || tail === "/") return { token, route: "page" };
  const sub = SUBROUTES.find((r) => tail === `/${r}`);
  return sub ? { token, route: sub } : null;
}

/** The shareable link for one artifact, on the origin serving its route. */
export function artifactViewerUrl(origin: string, token: string): string {
  return `${origin}${ARTIFACT_PATH_PREFIX}${token}`;
}
