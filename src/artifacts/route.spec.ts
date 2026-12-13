import { describe, it, expect } from "vitest";
// From `cloudflare:workers`, not `cloudflare:test`: the latter's `env` is
// deprecated, and the repo's type-aware `no-deprecated` rule fails the build on it.
import { env } from "cloudflare:workers";
import { decodeJwt, decodeProtectedHeader, importJWK, SignJWT } from "jose";
import { TEST_GATE_PRIVATE_JWK } from "../testing/fixtures.js";
import type { ArtifactsEnv } from "../env.js";
import { ArtifactsNotBoundError, type ArtifactsBinding } from "./binding.js";
import { signLink, type LinkClaims } from "./link.js";
import {
  commitEdit,
  createRepo,
  recordApproval,
  repositoryName
} from "./repo.js";
import { handleArtifactRoute } from "./route.js";
import type { TranscriptNote, TranscriptPage } from "./transcript.js";

/**
 * The delegation a Worker's `fetch` makes, driven directly rather than
 * through `test/worker.ts`, because the answer that matters most is `null`:
 * the difference between a helper a router can sit in front of and a mount
 * that changes what that router answers. The real binding is passed, so a
 * document is served end to end from the simulator. A transcript's routes are
 * driven through a real run in `../agent/agent.spec.ts`, and below over pages
 * a spec writes.
 */

const artifactsEnv = env as unknown as ArtifactsEnv;
const binding = artifactsEnv.ARTIFACTS as ArtifactsBinding;
const ORIGIN = "https://agent.example";

const serve = (url: string, init?: RequestInit) =>
  handleArtifactRoute(new Request(url, init), artifactsEnv);

const link = (claims: LinkClaims, expiresAt = Date.now() + 60_000) =>
  signLink(artifactsEnv.A2A_SIGNING_KEY, claims, expiresAt);

/** A document with two versions, its link, and the versions oldest first. */
async function twoVersions(format: "markdown" | "html" = "markdown") {
  const repo = repositoryName();
  const path = format === "html" ? "index.html" : "index.md";
  const first = await createRepo(binding, repo, {
    title: "Plan",
    path,
    content: "the first"
  });
  const edited = await commitEdit(binding, repo, {
    path,
    base: first,
    content: "the second",
    message: "Plan"
  });
  if (!edited?.ok) throw new Error("the edit did not land");
  const token = await link({ kind: "document", repo, format });
  return {
    repo,
    token,
    url: `${ORIGIN}/a/document/${token}`,
    first,
    second: edited.version
  };
}

describe("a document's link", () => {
  it("lists its versions and its approvals, newest first, with the live one and the one that holds", async () => {
    const { repo, url, first, second } = await twoVersions();
    await recordApproval(binding, repo, {
      version: second,
      by: "U02",
      answer: "a1"
    });
    await recordApproval(binding, repo, {
      version: first,
      by: "U01",
      answer: "a2"
    });

    const response = await serve(`${url}/versions`);
    expect(response?.status).toBe(200);
    const approval = (version: string, by: string) => ({
      version,
      by,
      at: expect.any(Number)
    });
    expect(await response!.json()).toEqual({
      title: "Plan",
      format: "markdown",
      live: second,
      approved: approval(first, "U01"),
      approvals: [approval(first, "U01"), approval(second, "U02")],
      versions: [
        { version: second, at: expect.any(Number) },
        { version: first, at: expect.any(Number) }
      ]
    });
  });

  it("says who approved it and when, in the front matter", async () => {
    const { repo, url, first } = await twoVersions();
    await recordApproval(binding, repo, {
      version: first,
      by: "U01",
      answer: "a1"
    });

    const earlier = await (await serve(`${url}?version=${first}`))!.text();
    expect(earlier).toMatch(
      new RegExp(
        `approved: true\napproved_version: "${first}"\napproved_by: "U01"\napproved_at: "\\d{4}-`
      )
    );
    const live = await (await serve(url))!.text();
    expect(live).toContain(`approved: false\napproved_version: "${first}"`);
  });

  it("serves both versions as markdown, the live one unless another is named", async () => {
    const { url, first, second } = await twoVersions();

    const live = await (await serve(url))!.text();
    expect(live).toContain(`version: "${second}"\nlive: true`);
    expect(live).toContain("the second");

    const earlier = await (await serve(`${url}?version=${first}`))!.text();
    expect(earlier).toContain(`version: "${first}"\nlive: false`);
    expect(earlier).toContain("the first");
  });

  it("serves a version's file raw, its scripts sandboxed to an opaque origin", async () => {
    const { url, first } = await twoVersions("html");

    const response = await serve(`${url}/raw?version=${first}`);
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe("the first");
    expect(Object.fromEntries(response!.headers)).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "sandbox allow-scripts",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store"
    });
  });

  it("serves the viewer to a browser, titled and summed up for a preview", async () => {
    const { repo, url, second } = await twoVersions();
    await recordApproval(binding, repo, {
      version: second,
      by: "U01",
      answer: "a1"
    });
    const response = await serve(url, {
      headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" }
    });
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toContain("text/html");
    const page = await response!.text();
    expect(page).toContain("<title>Plan</title>");
    expect(page).toContain('<meta property="og:title" content="Plan">');
    expect(page).toMatch(
      /<meta property="og:description" content="Markdown document · version 2 of 2 · approved \d{4}-\d\d-\d\d \d\d:\d\d UTC by U01">/
    );
  });

  /** Its preview fetcher's `Accept` is its own; its user agent is documented. */
  it("serves the viewer to Slack's link expander", async () => {
    const { url } = await twoVersions();
    const response = await serve(url, {
      headers: {
        "user-agent":
          "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)"
      }
    });
    expect(response?.headers.get("content-type")).toContain("text/html");
    expect(await response!.text()).toContain("version 2 of 2 · not approved");
  });

  it.each([
    ["names no kind", (token: string) => `/a/${token}`],
    ["names another kind", (token: string) => `/a/transcript/${token}`],
    ["names a kind nothing is", (token: string) => `/a/doc/${token}`]
  ])("sends a link whose path %s on to its own", async (_label, path) => {
    const { token } = await twoVersions();
    const response = await serve(`${ORIGIN}${path(token)}/versions?version=x`);
    expect(response?.status).toBe(301);
    expect(response?.headers.get("location")).toBe(
      `${ORIGIN}/a/document/${token}/versions?version=x`
    );
  });

  /** The title is the writer's text, and lands in the page's head. */
  it("escapes the title in the page", async () => {
    const repo = repositoryName();
    await createRepo(binding, repo, {
      title: 'Plan"><script>alert(1)</script>',
      path: "index.md",
      content: "x"
    });
    const token = await link({ kind: "document", repo, format: "markdown" });
    const page = await (await serve(`${ORIGIN}/a/document/${token}`, {
      headers: { accept: "text/html" }
    }))!.text();
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain(
      "<title>Plan&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>"
    );
  });

  it("serves a page that says so for a link whose repository is gone", async () => {
    const { repo, url } = await twoVersions();
    await binding.delete(repo);
    const response = await serve(url, { headers: { accept: "text/html" } });
    expect(response?.status).toBe(404);
    expect(await response!.text()).toContain("<title>Not found</title>");
  });

  it.each([
    [
      "a version it does not have",
      (u: string) => `${u}?version=${"0".repeat(40)}`
    ],
    ["a stream, which a document has none of", (u: string) => `${u}/events`]
  ])("is a 404 for %s", async (_label, at) => {
    const { url } = await twoVersions();
    expect((await serve(at(url)))?.status).toBe(404);
  });

  it("is a 404 once its repository is gone", async () => {
    const { repo, url } = await twoVersions();
    await binding.delete(repo);
    expect((await serve(`${url}/versions`))?.status).toBe(404);
  });
});

/**
 * A transcript's stream over an identity whose pages a spec writes, for what a
 * real run is too short to show: a session read across more than one page.
 */
describe("a transcript's stream", () => {
  it("opens a run that already ended as ended, while it reads the rest of the session", async () => {
    const note = {
      type: "note",
      runId: "run-1",
      key: "k",
      label: "child 0",
      text: "done it",
      at: Date.now(),
      seq: 5
    } as TranscriptNote;
    const pages: TranscriptPage[] = [
      {
        gone: false,
        notes: [note],
        cursor: 100,
        more: true,
        ended: { status: "done", text: "done" }
      },
      { gone: false, notes: [], cursor: 150, more: false, ended: null }
    ];
    const identity = {
      __unsafe_ensureInitialized: async () => {},
      transcript: async () => pages.shift() ?? pages[0]
    };
    const ns = { idFromName: (name: string) => name, get: () => identity };
    const token = await link({
      kind: "transcript",
      agent: { binding: "PAGED_IDENTITY", name: "identity" },
      session: "session",
      runId: "run-1",
      from: 0
    });

    const response = await handleArtifactRoute(
      new Request(`${ORIGIN}/a/transcript/${token}/events`),
      { ...artifactsEnv, PAGED_IDENTITY: ns } as unknown as ArtifactsEnv
    );
    const frames = (await response!.text()).split("\n\n");
    const ready = frames.find((frame) => frame.startsWith("event: ready"));
    expect(ready).toContain('"status":"completed"');
    expect(frames.some((frame) => frame.startsWith("event: settled"))).toBe(
      true
    );
  });

  it("sums up a run that ended in its page, however far on its end is", async () => {
    const pages: TranscriptPage[] = [
      { gone: false, notes: [], cursor: 100, more: true, ended: null },
      {
        gone: false,
        notes: [],
        cursor: 120,
        more: false,
        ended: { status: "done", text: "done" }
      }
    ];
    const identity = {
      __unsafe_ensureInitialized: async () => {},
      transcript: async () => pages.shift()!
    };
    const ns = { idFromName: (name: string) => name, get: () => identity };
    const token = await link({
      kind: "transcript",
      agent: { binding: "PAGED_IDENTITY", name: "identity" },
      session: "session",
      runId: "run-1",
      from: 0
    });
    const response = await handleArtifactRoute(
      new Request(`${ORIGIN}/a/transcript/${token}`, {
        headers: { accept: "text/html" }
      }),
      { ...artifactsEnv, PAGED_IDENTITY: ns } as unknown as ArtifactsEnv
    );
    const page = await response!.text();
    expect(page).toContain("<title>Run transcript</title>");
    expect(page).toContain(
      '<meta property="og:description" content="The run completed.">'
    );
  });
});

describe("a link's token", () => {
  /**
   * The key that signs links also signs the agent's caller tokens, which a
   * gate requires to carry `jku`, `kid` and `aud`. A link carries none of
   * those and its own `typ`, so neither can pass for the other.
   */
  it("cannot pass for a caller token", async () => {
    const token = await link({
      kind: "document",
      repo: "a-x",
      format: "markdown"
    });
    expect(decodeProtectedHeader(token)).toEqual({
      alg: "EdDSA",
      typ: "da-link+jwt"
    });
    const claims = decodeJwt(token);
    expect(claims).not.toHaveProperty("aud");
    expect(claims).not.toHaveProperty("iss");
  });

  /** A token this agent's key did not sign, or signed for something else. */
  async function signed(
    header: Record<string, unknown>,
    payload: Record<string, unknown>,
    key: Parameters<typeof importJWK>[0] = JSON.parse(
      artifactsEnv.A2A_SIGNING_KEY
    ) as Parameters<typeof importJWK>[0]
  ): Promise<string> {
    return new SignJWT(payload)
      .setProtectedHeader({ alg: "EdDSA", ...header })
      .sign(await importJWK(key, "EdDSA"));
  }

  it.each([
    [
      "an expired one",
      async (repo: string) =>
        link({ kind: "document", repo, format: "markdown" }, Date.now() - 1_000)
    ],
    [
      "one signed by another key",
      async (repo: string) =>
        signed(
          { typ: "da-link+jwt" },
          { kind: "document", repo, format: "markdown", exp: 9e9 },
          TEST_GATE_PRIVATE_JWK
        )
    ],
    [
      "one shaped as a caller token",
      async (repo: string) =>
        signed(
          { typ: "JWT", jku: "https://agent.example/.well-known/jwks.json" },
          { kind: "document", repo, format: "markdown", exp: 9e9 }
        )
    ],
    [
      "one this key signed for something other than a link",
      async (repo: string) =>
        signed(
          { typ: "JWT" },
          { kind: "document", repo, format: "markdown", exp: 9e9 }
        )
    ],
    [
      "one carrying a jku",
      async (repo: string) =>
        signed(
          { typ: "da-link+jwt", jku: "https://agent.example/jwks" },
          { kind: "document", repo, format: "markdown", exp: 9e9 }
        )
    ],
    [
      "one with no expiry",
      async (repo: string) =>
        signed(
          { typ: "da-link+jwt" },
          { kind: "document", repo, format: "markdown" }
        )
    ]
  ])("opens nothing for %s", async (_label, make) => {
    const { repo } = await twoVersions();
    const token = await make(repo);
    // A path naming no kind is sent on only once its token holds.
    for (const path of [`/a/${token}`, `/a/document/${token}`]) {
      for (const route of ["", "/versions", "/raw"]) {
        const response = await serve(`${ORIGIN}${path}${route}`);
        expect(response?.status).toBe(404);
      }
    }
  });
});

describe("handleArtifactRoute", () => {
  it.each([
    ["another path entirely", `${ORIGIN}/.well-known/agent-card.json`],
    ["a token that is not a JWS", `${ORIGIN}/a/short`],
    ["a route nothing serves", `${ORIGIN}/a/a.b.c/edit`]
  ])("declines %s", async (_label, url) => {
    // `null`, not a 404: sitting in front of a router must not change what
    // that router answers.
    expect(await serve(url)).toBeNull();
  });

  it("declines everything that is not a GET", async () => {
    expect(await serve(`${ORIGIN}/a/a.b.c`, { method: "POST" })).toBeNull();
  });

  it("throws when nothing is bound, before reading the token", async () => {
    const unbound = {} as unknown as ArtifactsEnv;
    await expect(
      handleArtifactRoute(new Request(`${ORIGIN}/a/a.b.c`), unbound)
    ).rejects.toThrow(ArtifactsNotBoundError);
  });

  it("still declines a path it does not claim when nothing is bound", async () => {
    // The `null` contract outranks the check: a helper sitting in front of a
    // router must not start answering for paths that were never its business,
    // however badly the deployment is wired.
    const unbound = {} as unknown as ArtifactsEnv;
    const request = new Request(`${ORIGIN}/.well-known/jwks.json`);
    expect(await handleArtifactRoute(request, unbound)).toBeNull();
  });
});
