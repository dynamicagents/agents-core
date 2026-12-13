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
 * and an `approvals` branch with a commit for each approval a person gave. The
 * binding reads and cannot write, so a write is a push from isomorphic-git in
 * memory, with a write token minted for it and revoked after.
 *
 * **A write holds only what it makes.** It writes its objects on the branch's
 * tip without fetching it, and the push sends those objects alone:
 * isomorphic-git commits on a parent it does not hold, and stops its walk at a
 * tip the remote advertises. The push is guarded by the remote branch still
 * being on that tip, so two writes from one tip cannot both land. An approval
 * names its version in its message rather than pointing at it, so nothing ever
 * fetches.
 */

/** What an artifact's one file is called, by its format. */
export const ARTIFACT_FILES = {
  markdown: "index.md",
  html: "index.html"
} as const;

export type ArtifactFormat = keyof typeof ARTIFACT_FILES;

/**
 * The branch each approval is a commit on, newest first: the newest is the
 * approval that holds, and the rest are its history.
 */
export const APPROVALS_BRANCH = "approvals";

/** One approval, as its commit on {@link APPROVALS_BRANCH} records it. */
export interface ArtifactApproval {
  version: string;
  /**
   * Who approved it, as the gate that relayed the answer names them, or
   * `null` for an answer that came without a name.
   */
  by: string | null;
  /** When it was recorded, in epoch milliseconds. */
  at: number;
}

/** The trailers an approval's commit message carries. */
const TRAILERS = {
  version: "Approved-Version",
  by: "Approved-By",
  answer: "Answer"
} as const;

/** One version, newest first where a list is returned. */
export interface ArtifactVersion {
  version: string;
  /** Epoch milliseconds. */
  at: number;
}

/** How long a write token lives: the floor the binding accepts. */
const WRITE_TOKEN_TTL_SECONDS = 60;

const DIR = "/repo";

/** git's id for no commit at all. */
const NO_COMMIT = "0".repeat(40);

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
  return commitOn(fs, "main", {
    tree,
    message: input.message,
    parent: input.parent
  });
}

/** Write a commit of `tree` on `parent`, and point `branch` at it. */
async function commitOn(
  fs: ReturnType<typeof memoryFs>,
  branch: string,
  input: { tree: string; message: string; parent: string[] }
): Promise<string> {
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
      tree: input.tree,
      parent: input.parent,
      author: signature,
      committer: signature
    }
  });
  await git.writeRef({
    fs,
    dir: DIR,
    ref: `refs/heads/${branch}`,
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
 * Every commit on a branch, `main` unless named, newest first, read in pages
 * from the tip as the first read found it, so a write landing meanwhile does
 * not shift a page.
 */
export async function historyOf(
  handle: ArtifactsRepoHandle,
  { ref = "main", page = LOG_PAGE }: { ref?: string; page?: number } = {}
): Promise<ArtifactsCommit[]> {
  const tip = latest(await handle.log({ ref, limit: 1 }));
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
 * every version is committed under, its versions and its approvals, each
 * newest first. `null` for no repository.
 */
export async function describeRepo(
  binding: ArtifactsBinding,
  repo: string
): Promise<{
  title: string;
  versions: ArtifactVersion[];
  approvals: ArtifactApproval[];
} | null> {
  const read = await withRepo(binding, repo, async (handle) => ({
    log: await historyOf(handle),
    approvals: await approvalsOf(handle)
  }));
  if (!read?.log.length) return null;
  return {
    title: read.log[0]!.message.trim(),
    versions: read.log.map(toVersion),
    approvals: read.approvals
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
 * Every approval, newest first. The binding answers a branch that does not
 * exist yet with an empty log, so what it throws is a fault, and is thrown on.
 */
async function approvalsOf(
  handle: ArtifactsRepoHandle
): Promise<ArtifactApproval[]> {
  return (await historyOf(handle, { ref: APPROVALS_BRANCH })).flatMap(
    (commit) => {
      const approval = approvalOf(commit);
      return approval ? [approval] : [];
    }
  );
}

/**
 * The approval that holds, or `null` when none was given or no repository.
 * It reads the branch's newest commit alone: every commit on it is one
 * {@link recordApproval} wrote.
 */
export async function currentApproval(
  binding: ArtifactsBinding,
  repo: string
): Promise<ArtifactApproval | null> {
  return (
    (await withRepo(binding, repo, async (handle) => {
      const [newest] = await handle.log({ ref: APPROVALS_BRANCH, limit: 1 });
      return newest ? approvalOf(newest) : null;
    })) ?? null
  );
}

/** An approval's commit as a reader is given it, without its answer. */
function approvalOf(commit: ArtifactsCommit): ArtifactApproval | null {
  const approval = readApproval(commit);
  return approval
    ? { version: approval.version, by: approval.by, at: approval.at }
    : null;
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
 * Record that `by` approved `version`, as `answer`, by a commit on
 * {@link APPROVALS_BRANCH}: an empty tree, and a message naming all three.
 * An answer the branch's newest commit already records is not recorded
 * again, so a call that stopped after its push landed is safe to repeat.
 * `false` for no repository.
 */
export async function recordApproval(
  binding: ArtifactsBinding,
  repo: string,
  input: { version: string; by: string | null; answer: string }
): Promise<boolean> {
  const done = await withRepo(binding, repo, async (handle) => {
    const { remote: url } = await handle.info();
    for (;;) {
      const newest = (await handle.log({ ref: APPROVALS_BRANCH, limit: 1 }))[0];
      if (newest && readApproval(newest)?.answer === oneLine(input.answer)) {
        return true;
      }
      const tip = newest?.hash;
      const fs = await scratch();
      const tree = await git.writeTree({ fs, dir: DIR, tree: [] });
      await commitOn(fs, APPROVALS_BRANCH, {
        tree,
        message: approvalMessage(input),
        parent: tip ? [tip] : []
      });
      const refused = await withWriteToken(handle, (token) =>
        git
          .push({
            fs,
            http,
            dir: DIR,
            url,
            ref: APPROVALS_BRANCH,
            onAuth: auth(token),
            // isomorphic-git names a branch the remote lacks by the zero id.
            onPrePush: ({ remoteRef }) => remoteRef?.oid === (tip ?? NO_COMMIT)
          })
          .then(
            () => null,
            (err: unknown) => {
              if (isStalePush(err)) return err;
              throw err;
            }
          )
      );
      if (!refused) return true;
      // Refused with the branch still on its tip: not a race, so a fault.
      const moved = latest(
        await handle.log({ ref: APPROVALS_BRANCH, limit: 1 })
      );
      if (moved === (tip ?? null)) throw refused;
    }
  });
  return done ?? false;
}

function approvalMessage(input: {
  version: string;
  by: string | null;
  answer: string;
}): string {
  return [
    `Approve ${input.version}`,
    "",
    `${TRAILERS.version}: ${input.version}`,
    ...(input.by ? [`${TRAILERS.by}: ${oneLine(input.by)}`] : []),
    `${TRAILERS.answer}: ${oneLine(input.answer)}`,
    ""
  ].join("\n");
}

/**
 * A value as a trailer holds it. A trailer is one line: a name the gate sent
 * with a line break in it would otherwise end the trailer and start another.
 */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** An approval's commit read back, or `null` for one that records none. */
function readApproval(
  commit: ArtifactsCommit
): (ArtifactApproval & { answer: string | null }) | null {
  const trailer = (name: string) =>
    new RegExp(`^${name}: (.+)$`, "m").exec(commit.message)?.[1]?.trim() ??
    null;
  const version = trailer(TRAILERS.version);
  if (!version) return null;
  return {
    version,
    by: trailer(TRAILERS.by),
    at: commit.committedAt * 1000,
    answer: trailer(TRAILERS.answer)
  };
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
