import {
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  SignJWT,
  type JWK
} from "jose";
import { A2A_JWS_ALG } from "@dynamicagents/g2a-protocol";
import { parsePrivateJwk, publicCardJwks } from "../a2a/card.js";
import type { HarnessAddress } from "../contract/harness.js";
import { ARTIFACT_FILES, type ArtifactFormat } from "./repo.js";

/**
 * The token in an `/a/<token>` link: what it opens, signed with the agent's
 * `A2A_SIGNING_KEY`, so the route needs no table to know what a link may read.
 *
 * **It cannot pass for a caller token, nor one for it.** The same key signs
 * the caller tokens a gate verifies, and those carry `jku`, `aud` and `iss`,
 * which a gate requires. A link token carries none of them and its own `typ`,
 * and {@link verifyLink} refuses a token without that `typ` or with a `jku`.
 *
 * **Its payload is readable by whoever holds the link.** It names a repository,
 * or an identity, a session's hashed name and a run: less than the page the
 * link opens, which is why it is signed and not encrypted.
 *
 * Rotating the key ends every link signed with the old one.
 */

/** The header `typ` that marks a link token. */
export const LINK_TYP = "da-link+jwt";

/** What a link opens. */
export type LinkClaims =
  | { kind: "artifact"; repo: string; format: ArtifactFormat }
  | {
      kind: "transcript";
      /** The identity whose session ran it. */
      agent: HarnessAddress;
      /** The session's name, which its identity maps to its context. */
      session: string;
      runId: string;
      /** The last event before the run's first. */
      from: number;
    };

type Key = Awaited<ReturnType<typeof importJWK>>;

/** Keyed by the raw secret, so a rotated key replaces the entry. */
let cached: { raw: string; sign: Key; verify: Key } | undefined;

async function keysFor(raw: string): Promise<{ sign: Key; verify: Key }> {
  if (cached?.raw === raw) return cached;
  const jwk: JWK & { kid: string } = parsePrivateJwk(raw);
  const publicJwk = publicCardJwks(jwk).keys[0]!;
  cached = {
    raw,
    sign: await importJWK(jwk, A2A_JWS_ALG),
    verify: await importJWK(publicJwk, A2A_JWS_ALG)
  };
  return cached;
}

/** Sign a link to what `claims` names, valid until `expiresAt` (epoch ms). */
export async function signLink(
  signingKey: string,
  claims: LinkClaims,
  expiresAt: number
): Promise<string> {
  const { sign } = await keysFor(signingKey);
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: A2A_JWS_ALG, typ: LINK_TYP })
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt / 1000))
    .sign(sign);
}

/** What a link token opens, or `null` for one this agent did not sign. */
export async function verifyLink(
  signingKey: string,
  token: string
): Promise<LinkClaims | null> {
  try {
    const header = decodeProtectedHeader(token);
    if (header.typ !== LINK_TYP || header.jku !== undefined) return null;
    const { verify } = await keysFor(signingKey);
    const { payload } = await jwtVerify(token, verify, {
      algorithms: [A2A_JWS_ALG],
      typ: LINK_TYP,
      requiredClaims: ["exp"]
    });
    return claimsOf(payload);
  } catch {
    return null;
  }
}

function claimsOf(payload: Record<string, unknown>): LinkClaims | null {
  if (
    payload.kind === "artifact" &&
    typeof payload.repo === "string" &&
    typeof payload.format === "string" &&
    Object.hasOwn(ARTIFACT_FILES, payload.format)
  ) {
    return {
      kind: "artifact",
      repo: payload.repo,
      format: payload.format as ArtifactFormat
    };
  }
  const agent = payload.agent as Partial<HarnessAddress> | undefined;
  if (
    payload.kind === "transcript" &&
    typeof agent?.binding === "string" &&
    typeof agent.name === "string" &&
    typeof payload.session === "string" &&
    typeof payload.runId === "string" &&
    typeof payload.from === "number"
  ) {
    return {
      kind: "transcript",
      agent: { binding: agent.binding, name: agent.name },
      session: payload.session,
      runId: payload.runId,
      from: payload.from
    };
  }
  return null;
}
