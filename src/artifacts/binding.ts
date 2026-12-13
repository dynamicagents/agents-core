/**
 * How core reaches Cloudflare Artifacts, where every artifact is a git
 * repository of its own.
 *
 * **The binding is required.** An agent's tools write artifacts and its
 * approvals mark them, so a deployment without it is misconfigured rather than
 * configured differently, and {@link assertArtifactsBound} says so at start,
 * with the lines it is missing, rather than at the first tool call.
 */

import type { ArtifactsEnv } from "../env.js";

/** The name the binding is read from. */
export const ARTIFACTS_BINDING = "ARTIFACTS";

/** One version of an artifact, as the binding's `log` lists it. */
export interface ArtifactsCommit {
  hash: string;
  message: string;
  /** Seconds since the epoch, git's own unit. */
  committedAt: number;
}

/**
 * The repository handle: the part of workerd's `ArtifactsRepo` core calls.
 * Structural, so a consumer's generated runtime types need not carry the
 * binding's own declarations for core's to compile against them.
 */
export interface ArtifactsRepoHandle {
  createToken(
    scope?: "write" | "read",
    ttl?: number
  ): Promise<{ plaintext: string }>;
  revokeToken(tokenOrId: string): Promise<boolean>;
  /** Only `remote` is read: the binding hands it out at creation and here. */
  info(): Promise<{ remote: string }>;
  readFile(args: { ref: string; path: string }): Promise<Blob | null>;
  log(options?: {
    ref?: string;
    limit?: number;
    offset?: number;
  }): Promise<ArtifactsCommit[]>;
  [Symbol.dispose]?(): void;
}

/** The binding: the part of workerd's `Artifacts` core calls. */
export interface ArtifactsBinding {
  create(
    name: string,
    options?: { description?: string }
  ): Promise<{ remote: string; token: string }>;
  get(name: string): Promise<ArtifactsRepoHandle>;
  delete(name: string): Promise<boolean>;
}

/**
 * Thrown when `ARTIFACTS` is not bound: the wiring fault, named with its fix.
 */
export class ArtifactsNotBoundError extends Error {
  constructor() {
    super(
      `${ARTIFACTS_BINDING} is not bound. @dynamicagents/agents-core keeps every ` +
        "artifact an agent writes in Cloudflare Artifacts, so the binding is " +
        "required. In wrangler.jsonc, add " +
        `"artifacts": [{ "binding": "${ARTIFACTS_BINDING}", "namespace": "default" }]. ` +
        "A Worker that exported an Artifacts Durable Object from core deletes the " +
        'class with a migration tag carrying { "deleted_classes": ["Artifacts"] }. Serve ' +
        "the links from your fetch handler: `return (await " +
        "handleArtifactRoute(request, env)) ?? yourRouter(request, env);`."
    );
    this.name = "ArtifactsNotBoundError";
  }
}

/**
 * The binding, or {@link ArtifactsNotBoundError}. Checked at start
 * (`StepAgent.onStart`) and again where it is used: `ArtifactsEnv` describes
 * what a consumer declared, and a `wrangler.jsonc` that never grew the binding
 * still typechecks against an `Env` that claims it.
 */
export function assertArtifactsBound(env: ArtifactsEnv): ArtifactsBinding {
  const binding = env.ARTIFACTS as Partial<ArtifactsBinding> | undefined;
  if (
    typeof binding?.create !== "function" ||
    typeof binding.get !== "function"
  ) {
    throw new ArtifactsNotBoundError();
  }
  return binding as ArtifactsBinding;
}
