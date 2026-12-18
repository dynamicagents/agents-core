/**
 * The identity contract: what every harness shares, held on the identity's
 * object (core's step agent) and read by each of its sessions. A session's
 * `reportTo` answers it beside its events
 * ({@link file://./harness.ts HarnessEventSink}).
 *
 * - **The Definition** is what the agent *is*: its soul, its skills and its MCP
 *   servers. Anyone talking to the agent may change it, and a change applies
 *   from the next run of any of its sessions. The tenant's defaults in code are
 *   its base, and an edit is stored over them: an unedited part follows each
 *   deploy.
 * - **Memory** is one set of files for every session of the identity, kept
 *   file by file: the newest write wins, and a write that names the version
 *   it was made from is applied only over that version.
 */

import type { HarnessEventSink } from "./harness.js";

/** One file of a skill, at a path relative to the skill's folder. */
export interface SkillFile {
  path: string;
  /** UTF-8 text, or base64 for a binary file. */
  content: string;
  encoding?: "text" | "base64";
}

/**
 * A skill in Agent Skills format: its folder's name, and the files in it, a
 * `SKILL.md` among them.
 */
export interface DefinitionSkill {
  name: string;
  files: SkillFile[];
}

export type McpTransport = "streamable-http" | "sse";

/**
 * An MCP server the agent's sessions connect to. A URL and a transport and
 * nothing else: the Definition is readable by anyone talking to the agent, so
 * it holds no credential.
 */
export interface McpServerEntry {
  name: string;
  url: string;
  transport: McpTransport;
}

export interface Definition {
  soul: string;
  skills: DefinitionSkill[];
  mcpServers: McpServerEntry[];
}

/** A tenant's Definition in code: the base every edit is stored over. */
export interface DefinitionDefaults {
  soul: string;
  skills?: DefinitionSkill[];
  mcpServers?: McpServerEntry[];
}

/** A memory file as the identity holds it. */
export interface MemoryFile {
  path: string;
  content: string;
  writtenAt: number;
  /** The session that wrote it. */
  writtenBy: string;
}

/** A session's write to memory. `content: null` deletes the file. */
export interface MemoryWrite {
  path: string;
  content: string | null;
  /** When the session wrote it, in epoch ms. */
  writtenAt: number;
  /**
   * The `writtenAt` of the file this write was made from, or `null` for a
   * file the writer saw absent. Given, the write applies only to that version,
   * so one built on a copy another conversation has since changed is refused
   * rather than erasing that change. Left out, the newest write wins.
   */
  basedOn?: number | null;
}

/** What became of one {@link MemoryWrite}. */
export interface MemoryWriteResult {
  path: string;
  applied: boolean;
  /** Why it was not applied. */
  reason?: string;
  /** The time it was stored under, capped at the identity's clock. */
  writtenAt?: number;
  /**
   * What the file holds now, when the write was refused for being made from
   * an older version: `null` for a file now absent.
   */
  current?: { content: string; writtenAt: number } | null;
}

/** What a session reads of its identity before a run. */
export interface HarnessSnapshot {
  /** Changes on every edit, and on a deploy that changes the defaults. */
  version: string;
  /** Left out when the caller already holds this version. */
  definition?: Definition;
  /** `null` when the agent keeps no memory. */
  memory: MemoryFile[] | null;
}

/** A write's verdict: refused with the reason, which a model can read. */
export type Outcome = { ok: true } | { ok: false; reason: string };

/**
 * What a session's `reportTo` answers beside its events. A refusal is a value
 * carrying its reason, never a throw.
 */
export interface HarnessIdentity extends HarnessEventSink {
  /**
   * The Definition and memory, for a run that is starting. `known`
   * is the version the session already holds.
   */
  harnessSnapshot(known?: string): Promise<HarnessSnapshot>;
  /**
   * Write memory files: each applies only if newer than what is held. Every
   * write is refused when the agent keeps no memory.
   */
  memoryCommit(
    session: string,
    writes: MemoryWrite[]
  ): Promise<MemoryWriteResult[]>;
  /**
   * The questions of `asked` whose artifact version the model may not put to
   * the person, for a harness that checks an `ask_user` call before it runs.
   */
  harnessMayAskApproval(
    asked: { artifact: string; version: string }[]
  ): Promise<{ artifact: string; version: string }[]>;
}
