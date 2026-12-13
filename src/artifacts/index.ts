/**
 * `@dynamicagents/agents-core/artifacts`: what an agent wrote, behind a link.
 *
 * An artifact is a document in Cloudflare Artifacts, one repository each, a
 * version per commit, written through the identity's tools
 * ({@link file://../agent/artifacts.ts IdentityArtifacts}). A transcript is a
 * run's notes, kept as its session's own events. Both are opened by a link
 * whose token is signed with the agent's `A2A_SIGNING_KEY`
 * ({@link file://./link.ts signLink}), which is the whole of what a reader
 * needs.
 *
 * What a deployment wires:
 *
 * - **The binding**: an `artifacts` stanza bound as `ARTIFACTS`. A deployment
 *   without it fails at start with the lines it is missing: see
 *   {@link file://./binding.ts ArtifactsNotBoundError}.
 * - **The routes**: {@link handleArtifactRoute}, one delegation from a
 *   Worker's `fetch`.
 *
 * The card types are here too, for a writer filing notes with one.
 */

export {
  ARTIFACTS_BINDING,
  ArtifactsNotBoundError,
  assertArtifactsBound,
  type ArtifactsBinding,
  type ArtifactsCommit,
  type ArtifactsRepoHandle
} from "./binding.js";

export type { ArtifactsEnv } from "../env.js";

export { handleArtifactRoute } from "./route.js";

export {
  ARTIFACT_KINDS,
  ARTIFACT_PATH_PREFIX,
  artifactPath,
  artifactViewerUrl,
  parseArtifactPath,
  type ArtifactKind,
  type ArtifactRoute
} from "./path.js";

export {
  APPROVALS_BRANCH,
  ARTIFACT_FILES,
  type ArtifactApproval,
  type ArtifactFormat,
  type ArtifactVersion
} from "./repo.js";

export { LINK_TYP, type LinkClaims } from "./link.js";

export {
  ENTRY_DETAIL_MAX_CHARS,
  ENTRY_SECTION_MAX_CHARS,
  clipEntryBody,
  readEntryDetail,
  type ArtifactEntryDetail,
  type ChecklistItem,
  type ChecklistState,
  type EntrySection,
  type EntrySectionFormat,
  type EntryStatus
} from "./detail.js";

export {
  ARTIFACT_EVENTS,
  type ArtifactEntry,
  type ReadyEvent,
  type SettledEvent
} from "./events.js";

export {
  artifactViewerHtml,
  artifactViewerResponse,
  type ViewerMeta
} from "./viewer.js";

export {
  documentMarkdown,
  transcriptMarkdown,
  type DocumentContents,
  type TranscriptContents
} from "./text.js";

export {
  TRANSCRIPT_PAGE,
  type TranscriptNote,
  type TranscriptPage
} from "./transcript.js";
