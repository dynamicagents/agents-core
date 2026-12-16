import type { ArtifactsBinding } from "../artifacts/binding.js";
import { signLink, verifyLink } from "../artifacts/link.js";
import { artifactViewerUrl, labelledLink } from "../artifacts/path.js";
import {
  ARTIFACT_FILES,
  commitEdit,
  createRepo,
  currentApproval,
  deleteRepo,
  readVersion,
  recordApproval,
  repositoryName,
  versionsOf,
  type ArtifactApproval,
  type ArtifactFormat,
  type ArtifactVersion
} from "../artifacts/repo.js";
import type { Sql } from "../ledger.js";

/**
 * The artifacts an identity wrote, and the operations its tools run on them.
 * The rows here are ownership: a repository is this identity's to edit, read
 * and ask approval of because a row names it, and every conversation of the
 * identity shares them, as it shares memory.
 *
 * Each artifact expires when its writer said, from its creation, and edits do
 * not move that: the sweep deletes the repository, and its links, signed to
 * the same time, stop opening with it.
 *
 * `CREATE TABLE IF NOT EXISTS`: the schema may only grow in ways that
 * statement covers (see `./step-jobs.ts`).
 */

export const ARTIFACT_DEFAULT_DAYS = 30;
/** The longest an artifact may be kept, from its creation. */
export const ARTIFACT_MAX_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

export type Refusal = { ok: false; reason: string };

export interface ArtifactCreated {
  ok: true;
  artifact: string;
  version: string;
  /**
   * The link to it as markdown labelled with its title, ready to post, when
   * this deployment's origin is known.
   */
  link?: string;
  expiresAt: number;
}

export interface ArtifactRead {
  ok: true;
  title: string;
  format: ArtifactFormat;
  version: string;
  live: string;
  /** The approval that holds, on whichever version it named. */
  approved: ArtifactApproval | null;
  versions: ArtifactVersion[];
  text: string;
}

export interface ArtifactEditInput {
  artifact: string;
  base_version: string;
  edits: { old_text: string; new_text: string }[];
}

interface Row {
  repo: string;
  title: string;
  format: string;
  link: string;
  expires_at: number;
}

export class IdentityArtifacts {
  #ensured = false;
  /**
   * Each artifact's approvals, recorded one at a time in the order their
   * answers were relayed, so a later answer's commit always lands on an
   * earlier one's. Only this identity writes its artifacts' approvals.
   */
  readonly #approving = new Map<string, Promise<unknown>>();

  constructor(
    private readonly sql: Sql,
    private readonly deps: {
      binding: () => ArtifactsBinding;
      signingKey: () => string;
      /** The deployment's origin, for a link, or `undefined` before it is known. */
      origin: () => string | undefined;
    }
  ) {}

  #ensure(): void {
    if (this.#ensured) return;
    this.sql`CREATE TABLE IF NOT EXISTS da_artifacts (
      repo TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      format TEXT NOT NULL,
      link TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`;
    // `marked` is null from before an answer's push until its outcome is
    // recorded; the rowid orders answers by their first relay.
    this.sql`CREATE TABLE IF NOT EXISTS da_artifact_approvals (
      answer TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      marked INTEGER,
      at INTEGER NOT NULL
    )`;
    this.#ensured = true;
  }

  /** This identity's unexpired artifact of that id, or `null`. */
  #own(repo: string): Row | null {
    this.#ensure();
    return (
      this.sql<Row>`SELECT repo, title, format, link, expires_at
        FROM da_artifacts
        WHERE repo = ${repo} AND expires_at > ${Date.now()}`[0] ?? null
    );
  }

  /** The signed link token of an artifact of this identity's, or `null`. */
  linkToken(repo: string): string | null {
    return this.#own(repo)?.link ?? null;
  }

  async create(
    by: string,
    input: {
      title: string;
      content: string;
      format?: ArtifactFormat;
      expiresInDays?: number;
    }
  ): Promise<ArtifactCreated | Refusal> {
    this.#ensure();
    const format = input.format ?? "markdown";
    if (!(format in ARTIFACT_FILES)) {
      return refuse('a format is "markdown" or "html"');
    }
    const days = input.expiresInDays ?? ARTIFACT_DEFAULT_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > ARTIFACT_MAX_DAYS) {
      return refuse(
        `an artifact is kept for 1 to ${ARTIFACT_MAX_DAYS} whole days`
      );
    }
    const now = Date.now();
    const expiresAt = now + days * DAY_MS;
    const repo = repositoryName();
    const link = await signLink(
      this.deps.signingKey(),
      { kind: "document", repo, format },
      expiresAt
    );
    // The row first: a create that fails after the repository exists leaves a
    // row the sweep deletes it by, never a repository nothing names.
    this.sql`INSERT INTO da_artifacts
        (repo, title, format, link, created_at, created_by, expires_at)
      VALUES (${repo}, ${input.title}, ${format}, ${link}, ${now}, ${by},
        ${expiresAt})`;
    let version: string;
    try {
      version = await createRepo(this.deps.binding(), repo, {
        title: input.title,
        path: ARTIFACT_FILES[format],
        content: input.content
      });
    } catch (err) {
      await this.#forget(repo).catch(() => {});
      throw err;
    }
    const origin = this.deps.origin();
    return {
      ok: true,
      artifact: repo,
      version,
      ...(origin
        ? {
            link: labelledLink(
              input.title,
              artifactViewerUrl(origin, "document", link)
            )
          }
        : {}),
      expiresAt
    };
  }

  async read(input: {
    artifact: string;
    version?: string;
  }): Promise<ArtifactRead | Refusal> {
    const row = this.#own(input.artifact);
    if (!row) return refuse(NOT_OURS);
    const binding = this.deps.binding();
    const versions = await versionsOf(binding, row.repo);
    const live = versions?.[0]?.version;
    if (!versions || !live) return refuse(NOT_OURS);
    const version = input.version ?? live;
    if (!versions.some((v) => v.version === version)) {
      return refuse(`${row.repo} has no version ${version}`);
    }
    const format = row.format as ArtifactFormat;
    const text = await readVersion(
      binding,
      row.repo,
      ARTIFACT_FILES[format],
      version
    );
    if (text === null) return refuse(NOT_OURS);
    return {
      ok: true,
      title: row.title,
      format,
      version,
      live,
      approved: await currentApproval(binding, row.repo),
      versions,
      text
    };
  }

  /**
   * Apply `edits` to the live version and commit the result as the next one.
   * Each `old_text` must occur exactly once in the text as the edits before it
   * left it, so an edit says which passage it changes. A base that is not the
   * live version is refused naming the live one, so a writer never edits text
   * it has not read.
   */
  async edit(
    input: ArtifactEditInput
  ): Promise<{ ok: true; version: string } | Refusal> {
    const row = this.#own(input.artifact);
    if (!row) return refuse(NOT_OURS);
    const binding = this.deps.binding();
    const versions = await versionsOf(binding, row.repo);
    const live = versions?.[0]?.version;
    if (!live) return refuse(NOT_OURS);
    if (input.base_version !== live) return stale(input.base_version, live);
    const path = ARTIFACT_FILES[row.format as ArtifactFormat];
    let text = await readVersion(binding, row.repo, path, live);
    if (text === null) return refuse(NOT_OURS);
    if (input.edits.length === 0) return refuse("there are no edits");
    for (const [i, edit] of input.edits.entries()) {
      if (!edit.old_text) {
        return refuse(`edit ${i + 1}: old_text is empty`);
      }
      const at = text.indexOf(edit.old_text);
      const count =
        at === -1 ? 0 : text.indexOf(edit.old_text, at + 1) === -1 ? 1 : 2;
      if (count !== 1) {
        return refuse(
          `edit ${i + 1}: old_text occurs ${count === 0 ? "nowhere" : "more than once"} in the text, and it must occur exactly once. Include enough of what surrounds it to make it unique.`
        );
      }
      text =
        text.slice(0, at) +
        edit.new_text +
        text.slice(at + edit.old_text.length);
    }
    const committed = await commitEdit(binding, row.repo, {
      path,
      base: live,
      content: text,
      message: row.title
    });
    if (committed === null) return refuse(NOT_OURS);
    if (!committed.ok) {
      return committed.live
        ? stale(input.base_version, committed.live)
        : refuse(NOT_OURS);
    }
    return { ok: true, version: committed.version };
  }

  /**
   * Whether `version` of `repo` is this identity's to ask approval of. One
   * that is has its link signed again when the key has changed since, so the
   * question carries a link that opens.
   */
  async mayAsk(repo: string, version: string): Promise<boolean> {
    const row = this.#own(repo);
    if (!row) return false;
    const versions = await versionsOf(this.deps.binding(), row.repo);
    if (!versions?.some((v) => v.version === version)) return false;
    const key = this.deps.signingKey();
    if ((await verifyLink(key, row.link)) === null) {
      const link = await signLink(
        key,
        {
          kind: "document",
          repo: row.repo,
          format: row.format as ArtifactFormat
        },
        row.expires_at
      );
      this.sql`UPDATE da_artifacts SET link = ${link} WHERE repo = ${row.repo}`;
    }
    return true;
  }

  /**
   * Record that `by` approved `version` with the answer `answer` names, as a
   * commit on the artifact's approvals branch, once: an answer relayed again
   * reads what its first relay did, rather than moving the mark back over a
   * later approval.
   * The answer is recorded before its push, so a relay whose first stopped
   * between the two pushes again only while no later answer of the artifact
   * has been relayed. `false` when its version does not hold the mark: an
   * artifact this identity no longer holds, or a later approval's.
   */
  approveOnce(
    answer: string,
    repo: string,
    version: string,
    by: string | null
  ): Promise<boolean> {
    this.#ensure();
    const held = this.sql<{ marked: number | null }>`
      SELECT marked FROM da_artifact_approvals WHERE answer = ${answer}`[0];
    if (held && held.marked !== null) return Promise.resolve(held.marked === 1);
    // Recorded and queued with nothing awaited between, so its turn is its
    // place in the table.
    if (!held) {
      this.sql`INSERT INTO da_artifact_approvals (answer, repo, marked, at)
        VALUES (${answer}, ${repo}, NULL, ${Date.now()})`;
    }
    return this.#inTurn(repo, async () => {
      // Read again in its turn: a relay of the same answer may have taken
      // the turn before it.
      const row = this.sql<{ order: number; marked: number | null }>`
        SELECT rowid AS "order", marked FROM da_artifact_approvals
        WHERE answer = ${answer}`[0];
      if (!row) return false;
      if (row.marked !== null) return row.marked === 1;
      if (
        held &&
        this.sql<{ order: number }>`SELECT rowid AS "order"
          FROM da_artifact_approvals
          WHERE repo = ${repo} AND rowid > ${row.order} LIMIT 1`.length > 0
      ) {
        this.sql`UPDATE da_artifact_approvals SET marked = 0
          WHERE answer = ${answer}`;
        return false;
      }
      const marked =
        this.#own(repo) !== null &&
        (await recordApproval(this.deps.binding(), repo, {
          version,
          by,
          answer
        }));
      this.sql`UPDATE da_artifact_approvals SET marked = ${marked ? 1 : 0}
        WHERE answer = ${answer} AND marked IS NULL`;
      return marked;
    });
  }

  /** Run `work` once every approval of `repo` queued before it is done. */
  #inTurn<T>(repo: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.#approving.get(repo) ?? Promise.resolve()).then(work);
    const done = turn.catch(() => {});
    this.#approving.set(repo, done);
    void done.then(() => {
      if (this.#approving.get(repo) === done) this.#approving.delete(repo);
    });
    return turn;
  }

  /**
   * Delete every artifact past its expiry, and the record of each approval
   * answered before `answeredBefore`, which no relay reaches once its request
   * is swept. A repository that does not delete keeps its row, so the next
   * sweep tries again.
   */
  async sweep(now: number, answeredBefore: number): Promise<void> {
    this.#ensure();
    this.sql`DELETE FROM da_artifact_approvals WHERE at < ${answeredBefore}`;
    const due = this.sql<{ repo: string }>`
      SELECT repo FROM da_artifacts WHERE expires_at <= ${now}`;
    for (const { repo } of due) {
      await this.#forget(repo).catch((err: unknown) => {
        console.warn("[artifacts] not deleted; the next sweep retries", {
          repo,
          err: String(err)
        });
      });
    }
  }

  async #forget(repo: string): Promise<void> {
    await deleteRepo(this.deps.binding(), repo);
    this.sql`DELETE FROM da_artifacts WHERE repo = ${repo}`;
  }
}

/**
 * An approval question's artifact id: the repository and the version asked
 * about, so the answer marks the version the person saw.
 */
export function approvalId(repo: string, version: string): string {
  return `${repo}@${version}`;
}

/** What {@link approvalId} wrote, or `null` for an id it did not write. */
export function askedVersion(
  id: string
): { artifact: string; version: string } | null {
  const at = id.indexOf("@");
  if (at <= 0 || at === id.length - 1) return null;
  return { artifact: id.slice(0, at), version: id.slice(at + 1) };
}

const NOT_OURS =
  "There is no artifact of yours with that id: it was never made here, or it has expired.";

function refuse(reason: string): Refusal {
  return { ok: false, reason };
}

function stale(base: string, live: string): Refusal {
  return refuse(
    `${base} is not the live version: the live version is ${live}. Read it and make your edits against it.`
  );
}
