import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import type {
  ArtifactsBinding,
  ArtifactsCommit,
  ArtifactsRepoHandle
} from "./binding.js";
import { memoryFs } from "./memory-fs.js";

/**
 * One artifact's repository: a single file on `main`, each version a commit,
 * and an `approved` branch on the version a person approved. The binding reads
 * and cannot write, so a write is a push from isomorphic-git in memory, with a
 * write token minted for it and revoked after.
 *
 * **A write holds only what it makes.** An edit writes its blob, tree and
 * commit on the base version without fetching it, and the push sends those
 * objects alone: isomorphic-git commits on a parent it does not hold, and stops
 * its walk at a tip the remote advertises. The push is guarded by the remote's
 * `main` still being the base, so two edits from one base cannot both land.
 * Only an approval of a version that is no longer a tip fetches first, since a
 * branch moved onto a commit is walked from that commit.
 */

/** What an artifact's one file is called, by its format. */
export const ARTIFACT_FILES = {
  markdown: "index.md",
  html: "index.html"
} as const;

export type ArtifactFormat = keyof typeof ARTIFACT_FILES;

/** The branch a person's approval moves onto the version they approved. */
export const APPROVED_BRANCH = "approved";

/** One version, newest first where a list is returned. */
export interface ArtifactVersion {
  version: string;
  /** Epoch milliseconds. */
  at: number;
}

/** How long a write token lives: the floor the binding accepts. */
const WRITE_TOKEN_TTL_SECONDS = 60;

const DIR = "/repo";

const AUTHOR = { name: "agent", email: "agent@dynamicagents.invalid" };

/** A token as git's Basic auth takes it: without its `?expires=` suffix. */
function secretOf(token: string): string {
  return token.split("?expires=")[0]!;
}

/** A repository's name: random, so it says nothing about what it holds. */
export function repositoryName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `a-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Whether the binding refused because the repository is not there. */
function isMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "NOT_FOUND";
}

async function withRepo<T>(
  binding: ArtifactsBinding,
  repo: string,
  use: (handle: ArtifactsRepoHandle) => Promise<T>
): Promise<T | null> {
  let handle: ArtifactsRepoHandle;
  try {
    handle = await binding.get(repo);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  try {
    return await use(handle);
  } finally {
    handle[Symbol.dispose]?.();
  }
}

/** A fresh repository in memory, holding nothing but what is written to it. */
async function scratch(): Promise<ReturnType<typeof memoryFs>> {
  const fs = memoryFs();
  await git.init({ fs, dir: DIR, defaultBranch: "main" });
  return fs;
}

/** Write the one file as a commit on `parent`, and point `main` at it. */
async function commitFile(
  fs: ReturnType<typeof memoryFs>,
  input: { path: string; content: string; message: string; parent: string[] }
): Promise<string> {
  const blob = await git.writeBlob({
    fs,
    dir: DIR,
    blob: new TextEncoder().encode(input.content)
  });
  const tree = await git.writeTree({
    fs,
    dir: DIR,
    tree: [{ mode: "100644", path: input.path, oid: blob, type: "blob" }]
  });
  const signature = {
    ...AUTHOR,
    timestamp: Math.floor(Date.now() / 1000),
    timezoneOffset: 0
  };
  const commit = await git.writeCommit({
    fs,
    dir: DIR,
    commit: {
      message: input.message,
      tree,
      parent: input.parent,
      author: signature,
      committer: signature
    }
  });
  await git.writeRef({
    fs,
    dir: DIR,
    ref: "refs/heads/main",
    value: commit,
    force: true
  });
  return commit;
}

function auth(token: string) {
  return () => ({ username: "x", password: secretOf(token) });
}

/**
 * A write token for one push, revoked after it whatever happened: no token
 * outlives the call that needed it.
 */
async function withWriteToken<T>(
  handle: ArtifactsRepoHandle,
  use: (token: string) => Promise<T>
): Promise<T> {
  const { plaintext } = await handle.createToken(
    "write",
    WRITE_TOKEN_TTL_SECONDS
  );
  try {
    return await use(plaintext);
  } finally {
    await handle.revokeToken(plaintext).catch(() => false);
  }
}

/**
 * Create a repository and its first version. Its creation token pushes that
 * version and is revoked in the same call, push or no push.
 */
export async function createRepo(
  binding: ArtifactsBinding,
  repo: string,
  input: { title: string; path: string; content: string }
): Promise<string> {
  const created = await binding.create(repo, { description: input.title });
  try {
    const fs = await scratch();
    const version = await commitFile(fs, {
      path: input.path,
      content: input.content,
      message: input.title,
      parent: []
    });
    await git.push({
      fs,
      http,
      dir: DIR,
      url: created.remote,
      ref: "main",
      onAuth: auth(created.token)
    });
    return version;
  } finally {
    await withRepo(binding, repo, (handle) =>
      handle.revokeToken(created.token)
    ).catch(() => null);
  }
}

/** The most commits one `log` call returns: the binding's cap. */
const LOG_PAGE = 1000;

/**
 * Every commit on `main`, newest first, read in pages from the tip as the
 * first read found it, so an edit landing meanwhile does not shift a page.
 */
export async function historyOf(
  handle: ArtifactsRepoHandle,
  page = LOG_PAGE
): Promise<ArtifactsCommit[]> {
  const tip = latest(await handle.log({ ref: "main", limit: 1 }));
  if (!tip) return [];
  const commits: ArtifactsCommit[] = [];
  for (;;) {
    const read = await handle.log({
      ref: tip,
      limit: page,
      offset: commits.length
    });
    commits.push(...read);
    if (read.length < page) return commits;
  }
}

/** Every version on `main`, newest first, or `null` for no repository. */
export async function versionsOf(
  binding: ArtifactsBinding,
  repo: string
): Promise<ArtifactVersion[] | null> {
  return withRepo(binding, repo, async (handle) =>
    (await historyOf(handle)).map(toVersion)
  );
}

/**
 * What a reader of the repository is shown about it: its title, the message
 * every version is committed under, its versions newest first, and the
 * approved one. `null` for no repository.
 */
export async function describeRepo(
  binding: ArtifactsBinding,
  repo: string
): Promise<{
  title: string;
  versions: ArtifactVersion[];
  approved: string | null;
} | null> {
  const log = await withRepo(binding, repo, (handle) => historyOf(handle));
  if (!log?.length) return null;
  return {
    title: log[0]!.message.trim(),
    versions: log.map(toVersion),
    approved: await approvedVersion(binding, repo)
  };
}

/** The live version, or `null` for no repository. */
export async function liveVersion(
  binding: ArtifactsBinding,
  repo: string
): Promise<string | null> {
  return withRepo(binding, repo, async (handle) =>
    latest(await handle.log({ ref: "main", limit: 1 }))
  );
}

/**
 * The approved version, or `null` when nothing was approved. The binding
 * answers a ref it cannot resolve with an empty log, so what it throws is a
 * fault, and is thrown on.
 */
export async function approvedVersion(
  binding: ArtifactsBinding,
  repo: string
): Promise<string | null> {
  return (
    (await withRepo(binding, repo, async (handle) =>
      latest(await handle.log({ ref: APPROVED_BRANCH, limit: 1 }))
    )) ?? null
  );
}

/** The file at `version`, or `null` when the repository or version is not. */
export async function readVersion(
  binding: ArtifactsBinding,
  repo: string,
  path: string,
  version: string
): Promise<string | null> {
  return (
    (await withRepo(binding, repo, async (handle) => {
      // `null` from the binding is a ref or path that does not resolve: what
      // it throws is a fault, which must not read as a deleted artifact.
      const blob = await handle.readFile({ ref: version, path });
      return blob ? await blob.text() : null;
    })) ?? null
  );
}

/**
 * Commit `content` as the version after `base`. `stale` when `main` is no
 * longer `base`, naming what it is; `null` for no repository.
 */
export async function commitEdit(
  binding: ArtifactsBinding,
  repo: string,
  input: { path: string; base: string; content: string; message: string }
): Promise<
  { ok: true; version: string } | { ok: false; live: string | null } | null
> {
  return withRepo(binding, repo, async (handle) => {
    const fs = await scratch();
    const version = await commitFile(fs, {
      path: input.path,
      content: input.content,
      message: input.message,
      parent: [input.base]
    });
    const { remote: url } = await handle.info();
    const refused = await withWriteToken(handle, (token) =>
      git
        .push({
          fs,
          http,
          dir: DIR,
          url,
          ref: "main",
          onAuth: auth(token),
          onPrePush: ({ remoteRef }) => remoteRef?.oid === input.base
        })
        .then(
          () => null,
          (err: unknown) => {
            if (isStalePush(err)) return err;
            throw err;
          }
        )
    );
    if (!refused) return { ok: true as const, version };
    const live = latest(await handle.log({ ref: "main", limit: 1 }));
    // Refused with `main` still on the base: not a race, so not a stale base.
    if (live === input.base) throw refused;
    return { ok: false as const, live };
  });
}

/**
 * Move `approved` onto `version`. The live version is a tip the remote
 * advertises, so its push sends no objects and needs none here. One that is
 * no longer a tip is fetched first, with the history before it, so the push
 * can walk from it; so is the live one when an edit lands before its push.
 * `false` for no repository.
 */
export async function approveVersion(
  binding: ArtifactsBinding,
  repo: string,
  version: string
): Promise<boolean> {
  const done = await withRepo(binding, repo, async (handle) => {
    const { remote: url } = await handle.info();
    const tip = latest(await handle.log({ ref: "main", limit: 1 }));
    await withWriteToken(handle, async (token) => {
      const mark = async (fs: ReturnType<typeof memoryFs>) => {
        await git.writeRef({
          fs,
          dir: DIR,
          ref: `refs/heads/${APPROVED_BRANCH}`,
          value: version,
          force: true
        });
        await git.push({
          fs,
          http,
          dir: DIR,
          url,
          ref: APPROVED_BRANCH,
          force: true,
          onAuth: auth(token)
        });
      };
      if (version === tip) {
        const fs = memoryFs();
        await git.init({ fs, dir: DIR });
        try {
          return await mark(fs);
        } catch (err) {
          // An edit moved `main` since it was read: the remote no longer
          // advertises this version, so the walk needs it here.
          if ((err as { code?: unknown } | null)?.code !== "NotFoundError") {
            throw err;
          }
        }
      }
      const fs = memoryFs();
      await git.clone({
        fs,
        http,
        dir: DIR,
        url,
        ref: "main",
        singleBranch: true,
        noCheckout: true,
        onAuth: auth(token)
      });
      await mark(fs);
    });
    return true;
  });
  return done ?? false;
}

/** Delete a repository; `true` when it is gone, whether or not it was there. */
export async function deleteRepo(
  binding: ArtifactsBinding,
  repo: string
): Promise<boolean> {
  try {
    await binding.delete(repo);
    return true;
  } catch (err) {
    if (isMissing(err)) return true;
    throw err;
  }
}

/**
 * A push refused because `main` moved: the pre-push guard, which compares the
 * advertised tip with the base, or the server's refused update when a push
 * landed between that advertisement and this one.
 */
function isStalePush(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "UserCanceledError" || code === "GitPushError";
}

function latest(commits: ArtifactsCommit[]): string | null {
  return commits[0]?.hash ?? null;
}

function toVersion(commit: ArtifactsCommit): ArtifactVersion {
  return { version: commit.hash, at: commit.committedAt * 1000 };
}
