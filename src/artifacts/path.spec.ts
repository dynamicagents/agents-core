import { describe, it, expect } from "vitest";
import { artifactViewerUrl, parseArtifactPath } from "./path.js";

/**
 * The grammar the route and the links share. What is worth pinning is the
 * refusals: the route verifies only what this admits, so a path it declines
 * is a request the Worker's other routes answer.
 */

/** A compact JWS's shape; the route verifies the signature itself. */
const TOKEN = "eyJhbGciOiJFZERTQSJ9.eyJraW5kIjoiYXJ0aWZhY3QifQ.c2ln-_x";

describe("parseArtifactPath", () => {
  it("matches the page and each route under it", () => {
    expect(parseArtifactPath(`/a/${TOKEN}`)).toEqual({
      token: TOKEN,
      route: "page"
    });
    expect(parseArtifactPath(`/a/${TOKEN}/`)).toEqual({
      token: TOKEN,
      route: "page"
    });
    for (const route of ["events", "raw", "versions"]) {
      expect(parseArtifactPath(`/a/${TOKEN}/${route}`)).toEqual({
        token: TOKEN,
        route
      });
    }
  });

  it.each([
    ["another path entirely", "/.well-known/agent-card.json"],
    ["the prefix alone", "/a/"],
    ["a token of two segments", "/a/abc.def"],
    ["a token carrying punctuation", `/a/${TOKEN}=`],
    ["a traversal attempt", "/a/../../etc/passwd"],
    ["a route nothing serves", `/a/${TOKEN}/edit`],
    ["a deeper path", `/a/${TOKEN}/events/extra`]
  ])("declines %s", (_label, pathname) => {
    expect(parseArtifactPath(pathname)).toBeNull();
  });
});

describe("artifactViewerUrl", () => {
  it("is the origin and the path the route matches", () => {
    const url = artifactViewerUrl("https://agent.example", TOKEN);
    expect(url).toBe(`https://agent.example/a/${TOKEN}`);
    expect(parseArtifactPath(new URL(url).pathname)).toEqual({
      token: TOKEN,
      route: "page"
    });
  });
});
