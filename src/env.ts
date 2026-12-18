/**
 * The Worker `env` slices core reads, declared structurally.
 *
 * A published package cannot reference the ambient `Env` that `wrangler types`
 * generates into a consumer's `worker-configuration.d.ts` — that interface only
 * exists inside the app. So core never names `Env`. Every function that needs a
 * binding either takes it as a parameter, or takes an object satisfying one of
 * the slices below, and a consumer's generated `Env` satisfies them structurally
 * with no cast.
 *
 * The two secrets are the zero-trust contract and are the only names core
 * insists on; everything else is passed in. Even these are only a *default*:
 * `createA2AWorker`'s `secrets` option reads them from wherever a consumer keeps
 * them, so a Worker whose bindings are already named something else does not
 * have to rename them.
 *
 * That is *all* it does. The secrets are read once per request and belong to the
 * deployment, not to an agent: several agents share one Worker as tenants of one
 * origin, and they share this one signing identity with it. What separates them
 * is the tenant claim on the gate token, not a key apiece. See
 * {@link file://./worker/index.ts}.
 *
 * A slice here is something core cannot run without, and every one of them is
 * required. There is no optional slice: a binding core reads on a path a
 * deployment cannot disable is part of what an agent *is*, and modelling it as
 * `T | undefined` buys an if-branch at every call site to describe a deployment
 * that is simply misconfigured.
 */

import type { ArtifactsBinding } from "./artifacts/binding.js";

/**
 * Workers AI, backing the chat loop (and whatever a plugin runs on it).
 *
 * It is also the way out to the other providers in AI Gateway's catalog, which
 * is why nothing in core takes a model credential: the `think` harness's
 * catalog model, in `@dynamicagents/agents-harnesses/think/model`, says how.
 */
export interface AiEnv {
  AI: Ai;
}

/**
 * The two secrets every Dynamic Agent must carry.
 *
 * - `A2A_SIGNING_KEY` — Ed25519 private JWK (JSON, **must** include `kid`). Signs
 *   the AgentCard and every push-notification callback JWT. Its public half is
 *   served at the agent's JWKS path and pinned by the gate on first
 *   registration (Trust-On-First-Use).
 * - `GATE_ORIGINS` — JSON array of origins allowed to call this agent. The
 *   allowlist a gate JWT's `jku` and `iss` are checked against; see
 *   {@link file://./a2a/verify.ts}.
 *
 * No shared secret ever crosses the boundary in either direction: the agent
 * verifies the gate with the gate's public JWKS, and the gate verifies
 * the agent with the agent's.
 *
 * ## What the allowlist decides, and what it does not
 *
 * It answers **who may call**, and nothing more: every origin on it satisfies it
 * equally, so it cannot also answer whom a caller may act as. That second
 * question is answered by construction rather than by configuration, in
 * {@link file://./a2a/caller-scope.ts verifiedCaller}: a caller's durable scope
 * is named by the verified issuing origin together with the instance key the
 * issuer claimed, so a listed gate naming another's caller key reaches its
 * own instance and never that caller's.
 *
 * The tenant claim is decided the same way, and the decision is that **a listed
 * origin may address every tenant this deployment mounts, and reaches only its
 * own instances of each.** Registration is one-directional (the gate pins
 * the agent's card key on first registration, not the reverse), so an agent
 * holds no record of which gate was registered for which tenant and
 * "on the allowlist" is the only caller-side authorization there is. A
 * deployment that needs a narrower boundary needs a per-origin tenant
 * authorization carried alongside this value, which nothing here reads yet.
 */
export interface A2ASecretsEnv {
  A2A_SIGNING_KEY: string;
  GATE_ORIGINS: string;
}

/**
 * Cloudflare Artifacts, where every artifact an agent writes is a repository.
 * **Required**: an agent's tools and approvals use it, so a missing binding is
 * a fault named at start, in
 * {@link file://./artifacts/binding.ts assertArtifactsBound}, rather than an
 * `if` at each site that writes.
 */
export interface ArtifactsEnv {
  ARTIFACTS: ArtifactsBinding;
  /** Signs and verifies an artifact link: see `A2ASecretsEnv`. */
  A2A_SIGNING_KEY: string;
}

/** The minimum an agent Worker must bind for core to function. */
export type CoreEnv = AiEnv & A2ASecretsEnv & ArtifactsEnv;

/**
 * Parse `GATE_ORIGINS`. Accepts a JSON array (the documented form) or a
 * single bare origin, so a misconfigured secret fails with a readable message
 * rather than as an empty allowlist that rejects every caller identically.
 */
export function parseGateOrigins(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("GATE_ORIGINS is empty");
  if (!trimmed.startsWith("[")) return [trimmed];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(
      `GATE_ORIGINS is not valid JSON: ${(err as Error).message}`
    );
  }
  if (!Array.isArray(parsed) || parsed.some((o) => typeof o !== "string")) {
    throw new Error("GATE_ORIGINS must be a JSON array of origin strings");
  }
  if (parsed.length === 0) throw new Error("GATE_ORIGINS is empty");
  return parsed as string[];
}
