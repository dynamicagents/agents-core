import { describe, it, expect } from "vitest";
import {
  artifactPath,
  artifactViewerUrl,
  labelledLink,
  parseArtifactPath
} from "./path.js";

/**
 * The grammar the route and the links share. What is worth pinning is the
 * refusals: the route verifies only what this admits, so a path it declines
 * is a request the Worker's other routes answer.
 */

/** A compact JWS's shape; the route verifies the signature itself. */
const TOKEN = "eyJhbGciOiJFZERTQSJ9.eyJraW5kIjoiZG9jdW1lbnQifQ.c2ln-_x";

describe("parseArtifactPath", () => {
  it("matches the page and each route under it, with the kind it names", () => {
    for (const path of [`/a/document/${TOKEN}`, `/a/document/${TOKEN}/`]) {
      expect(parseArtifactPath(path)).toEqual({
        kind: "document",
        token: TOKEN,
        route: "page"
      });
    }
    for (const route of ["events", "raw", "versions"]) {
      expect(parseArtifactPath(`/a/transcript/${TOKEN}/${route}`)).toEqual({
        kind: "transcript",
        token: TOKEN,
        route
      });
    }
  });

  /** The route sends these on to the kind the token names. */
  it("matches a path naming no kind, or another word in its place", () => {
    expect(parseArtifactPath(`/a/${TOKEN}`)).toEqual({
      kind: null,
      token: TOKEN,
      route: "page"
    });
    expect(parseArtifactPath(`/a/${TOKEN}/versions`)).toEqual({
      kind: null,
      token: TOKEN,
      route: "versions"
    });
    expect(parseArtifactPath(`/a/doc/${TOKEN}`)).toEqual({
      kind: "doc",
      token: TOKEN,
      route: "page"
    });
  });

  it.each([
    ["another path entirely", "/.well-known/agent-card.json"],
    ["the prefix alone", "/a/"],
    ["a kind alone", "/a/document"],
    ["a token of two segments", "/a/document/abc.def"],
    ["a token carrying punctuation", `/a/document/${TOKEN}=`],
    ["a kind that is not a word", `/a/Doc_1/${TOKEN}`],
    ["an empty kind", `/a//${TOKEN}`],
    ["a traversal attempt", "/a/../../etc/passwd"],
    ["a route nothing serves", `/a/document/${TOKEN}/edit`],
    ["a deeper path", `/a/transcript/${TOKEN}/events/extra`],
    ["two words before the token", `/a/x/document/${TOKEN}`]
  ])("declines %s", (_label, pathname) => {
    expect(parseArtifactPath(pathname)).toBeNull();
  });
});

describe("artifactViewerUrl", () => {
  it("is the origin and the path the route matches", () => {
    const url = artifactViewerUrl("https://agent.example", "document", TOKEN);
    expect(url).toBe(`https://agent.example/a/document/${TOKEN}`);
    expect(parseArtifactPath(new URL(url).pathname)).toEqual({
      kind: "document",
      token: TOKEN,
      route: "page"
    });
    expect(artifactPath("transcript", TOKEN, "events")).toBe(
      `/a/transcript/${TOKEN}/events`
    );
  });
});

describe("labelledLink", () => {
  const url = `https://agent.example/a/document/${TOKEN}`;

  it("reads as its label", () => {
    expect(labelledLink("Release plan", url)).toBe(`[Release plan](${url})`);
  });

  /** A title is the model's: it may hold anything a label cannot. */
  it("keeps a label on one line, inside its brackets", () => {
    expect(labelledLink("  Plan [v2]\n for \\ review ", url)).toBe(
      `[Plan \\[v2\\] for \\\\ review](${url})`
    );
  });
});
