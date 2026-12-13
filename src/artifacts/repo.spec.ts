import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import type { ArtifactsEnv } from "../env.js";
import type { ArtifactsBinding } from "./binding.js";
import {
  approveVersion,
  approvedVersion,
  commitEdit,
  createRepo,
  deleteRepo,
  historyOf,
  readVersion,
  repositoryName,
  versionsOf
} from "./repo.js";

/**
 * One artifact's repository, against miniflare's Artifacts simulator, whose
 * remote is real git over HTTP. So what is proven here is git's own
 * compare-and-swap on `main` and the push isomorphic-git makes of a commit
 * whose parent it never fetched; the service's own behaviour behind the
 * binding is the simulator's.
 */

const binding = (env as unknown as ArtifactsEnv).ARTIFACTS as ArtifactsBinding;
const PATH = "index.md";

async function created(content = "one") {
  const repo = repositoryName();
  const version = await createRepo(binding, repo, {
    title: "Plan",
    path: PATH,
    content
  });
  return { repo, version };
}

const edit = (repo: string, base: string, content: string) =>
  commitEdit(binding, repo, { path: PATH, base, content, message: "Plan" });

describe("an artifact's repository", () => {
  it("is created, then edited into a second version on the first", async () => {
    const { repo, version: first } = await created();
    const second = await edit(repo, first, "two");

    expect(second).toEqual({ ok: true, version: expect.any(String) });
    const versions = await versionsOf(binding, repo);
    expect(versions?.map((v) => v.version)).toEqual([
      second?.ok ? second.version : "",
      first
    ]);
    expect(await readVersion(binding, repo, PATH, first)).toBe("one");
    expect(await readVersion(binding, repo, PATH, versions![0]!.version)).toBe(
      "two"
    );
  });

  /**
   * Two writers holding the same version: the first lands, and the second is
   * refused naming what `main` moved to, rather than written over it.
   */
  it("refuses a second edit from the same base, naming the first's version", async () => {
    const { repo, version: base } = await created();
    const first = await edit(repo, base, "mine");
    const second = await edit(repo, base, "theirs");

    expect(first?.ok).toBe(true);
    expect(second).toEqual({
      ok: false,
      live: first?.ok ? first.version : ""
    });
    expect(
      (await versionsOf(binding, repo))?.map((v) => v.version)
    ).toHaveLength(2);
  });

  it("marks a version approved that is no longer the live one", async () => {
    const { repo, version: first } = await created();
    await edit(repo, first, "two");
    expect(await approvedVersion(binding, repo)).toBeNull();

    expect(await approveVersion(binding, repo, first)).toBe(true);
    expect(await approvedVersion(binding, repo)).toBe(first);
    // Approving does not move what is live.
    expect((await versionsOf(binding, repo))?.[0]?.version).not.toBe(first);
  });

  it("marks the live version approved, then a later one over it", async () => {
    const { repo, version: first } = await created();
    expect(await approveVersion(binding, repo, first)).toBe(true);
    expect(await approvedVersion(binding, repo)).toBe(first);

    const second = await edit(repo, first, "two");
    const live = second?.ok ? second.version : "";
    expect(await approveVersion(binding, repo, live)).toBe(true);
    expect(await approvedVersion(binding, repo)).toBe(live);
  });

  /** The binding returns at most a page of the log per call. */
  it("lists every version, across pages of the log", async () => {
    const { repo, version: first } = await created();
    const second = await edit(repo, first, "two");
    const third = await edit(repo, second?.ok ? second.version : "", "three");
    expect(third?.ok).toBe(true);

    const paged = await historyOf(await binding.get(repo), 2);
    expect(paged.map((commit) => commit.hash)).toEqual([
      third?.ok ? third.version : "",
      second?.ok ? second.version : "",
      first
    ]);
    expect((await versionsOf(binding, repo))?.map((v) => v.version)).toEqual(
      paged.map((commit) => commit.hash)
    );
  });

  it("reads nothing for a file or a repository that is not there", async () => {
    const { repo, version } = await created();
    expect(await readVersion(binding, repo, "index.html", version)).toBeNull();
    expect(
      await readVersion(binding, repositoryName(), PATH, version)
    ).toBeNull();
    expect(await versionsOf(binding, repositoryName())).toBeNull();
  });

  it("is deleted, and deleting it again is not a failure", async () => {
    const { repo } = await created();
    expect(await deleteRepo(binding, repo)).toBe(true);
    expect(await versionsOf(binding, repo)).toBeNull();
    expect(await deleteRepo(binding, repo)).toBe(true);
  });
});
