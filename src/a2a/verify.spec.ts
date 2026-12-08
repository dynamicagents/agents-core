import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { importJWK, SignJWT } from "jose";
import {
  GateAuthError,
  IDENTITY_CLAIM,
  bearerToken,
  normalizeGateOrigins,
  verifyGateToken
} from "./verify.js";
import { makeGateToken } from "../testing/auth.js";
import {
  AGENT_ORIGIN,
  GATE_ORIGIN,
  SECOND_GATE_ORIGIN,
  TEST_CALLER_IDENTITY,
  TEST_GATE_PRIVATE_JWK,
  TEST_SECOND_GATE,
  gateJwksResponse
} from "../testing/fixtures.js";

/**
 * The rejection matrix for the zero-trust contract.
 *
 * `verify.ts` calls itself a guardian: its four checks — `jku` present → origin
 * allowlist → `iss` origin equals `jku` origin → `jwtVerify` pinned to EdDSA —
 * arrived byte-identical from two independently-evolved predecessor agents, and
 * they are the entire reason an agent can trust a caller it has no shared secret
 * with. Every one of them is asserted below, negatively. A change that makes any
 * check optional, or adds a local-development bypass, has to delete a test here
 * to land — which is the point.
 */

const JWKS_URL = `${GATE_ORIGIN}/.well-known/jwks.json`;
const ALLOWED = [GATE_ORIGIN];

/**
 * What a gate mints for an agent at the default RPC path: the agent's
 * **endpoint**, not its origin. Every token here carries it — including the ones
 * built by hand to test some *other* rejection, so that each of those still
 * fails for the reason it names rather than tripping the audience check first.
 */
const AGENT_AUDIENCE = `${AGENT_ORIGIN}/a2a`;

/**
 * `createRemoteJWKSet` fetches the gate's public keys over the network. Serve
 * them from a stub so the specs are hermetic — and so `jwksFetches` can prove the
 * allowlist check happens *before* the fetch, not after.
 */
let jwksFetches: string[] = [];

beforeAll(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    jwksFetches.push(url);
    // Both fixture gates, so a token honest about being the *other*
    // listed origin's verifies here as it would in a deployment listing both.
    const jwks = gateJwksResponse(url);
    if (jwks) return jwks;
    return new Response("not found", { status: 404 });
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("verifyGateToken", () => {
  it("accepts a well-formed gate token and returns the caller identity", async () => {
    const token = await makeGateToken();

    const { payload, identity } = await verifyGateToken(token, {
      allowedOrigins: ALLOWED,
      audience: AGENT_AUDIENCE
    });

    expect(payload.iss).toBe(GATE_ORIGIN);
    expect(payload.aud).toBe(AGENT_AUDIENCE);
    // `key` is the only field anything downstream depends on.
    expect(identity.key).toBe("custom:1:test-agent");
    // The claim comes back as the issuer minted it, field for field: nothing
    // here fills a missing one in or drops one it was given.
    expect(identity).toEqual(TEST_CALLER_IDENTITY);
  });

  it("returns a claim carrying a field core does not read, unchanged", async () => {
    // A verifier gets whatever the issuer put in the claim, and nothing
    // negotiates its shape, so an issuer core has never heard of can mint a
    // field core has no name for. Passing it through is right; acting on it is
    // not, and `callerContext` is where that half is pinned
    // ({@link file://./caller.spec.ts}).
    const token = await makeGateToken({
      identity: { ...TEST_CALLER_IDENTITY, workspaceId: 1 }
    });

    const { identity } = await verifyGateToken(token, {
      allowedOrigins: ALLOWED,
      audience: AGENT_AUDIENCE
    });

    expect(identity).toEqual({ ...TEST_CALLER_IDENTITY, workspaceId: 1 });
  });

  it("returns the origin it verified against, which no claim can move", async () => {
    // The issuer is the one half of a caller's identity the issuer does not
    // write, and routing binds a scope to it, so it has to come from the checks
    // above rather than from the payload. The identity claim is whatever the
    // gate minted, so it can carry a field of that name; nothing reads it,
    // and this is what holds that open.
    const token = await makeGateToken({
      identity: {
        key: "custom:1:test-agent",
        issuer: SECOND_GATE_ORIGIN
      }
    });

    const { issuer, payload } = await verifyGateToken(token, {
      allowedOrigins: [GATE_ORIGIN, SECOND_GATE_ORIGIN],
      audience: AGENT_AUDIENCE
    });

    expect(issuer).toBe(GATE_ORIGIN);
    expect(payload.iss).toBe(GATE_ORIGIN);
  });

  it("returns the second listed origin for a token that origin signed", async () => {
    // The other direction: the returned issuer tracks who signed, not which
    // origin happens to be first on the allowlist.
    const token = await makeGateToken({
      gate: TEST_SECOND_GATE
    });

    const { issuer } = await verifyGateToken(token, {
      allowedOrigins: [GATE_ORIGIN, SECOND_GATE_ORIGIN],
      audience: AGENT_AUDIENCE
    });

    expect(issuer).toBe(SECOND_GATE_ORIGIN);
  });

  it("rejects a token with no jku header (RFC 7515 §4.1.2)", async () => {
    const privateKey = await importJWK(TEST_GATE_PRIVATE_JWK, "EdDSA");
    const token = await new SignJWT({ [IDENTITY_CLAIM]: { key: "k" } })
      // No `jku` — the agent has nowhere to fetch keys from, and must not
      // fall back to a configured default.
      .setProtectedHeader({
        alg: "EdDSA",
        kid: TEST_GATE_PRIVATE_JWK.kid
      })
      .setIssuer(GATE_ORIGIN)
      .setAudience(AGENT_AUDIENCE)
      .setExpirationTime("5m")
      .sign(privateKey);

    await expect(
      verifyGateToken(token, {
        allowedOrigins: ALLOWED,
        audience: AGENT_AUDIENCE
      })
    ).rejects.toThrow(/missing jku/i);
  });

  it("rejects a jku origin outside the allowlist without fetching it", async () => {
    // The key-injection attack: a valid signature over attacker-chosen keys.
    // Allowing an unlisted origin here would make the whole scheme decorative.
    const token = await makeGateToken();
    jwksFetches = [];

    await expect(
      verifyGateToken(token, {
        allowedOrigins: ["https://not-the-gate.test"],
        audience: AGENT_AUDIENCE
      })
    ).rejects.toThrow(/not in the allowed gate origins/i);

    // Order matters as much as the check: validate, *then* fetch.
    expect(jwksFetches).toEqual([]);
  });

  it("rejects when iss origin does not match jku origin", async () => {
    // Both origins are allowlisted, so this is the check that stops one listed
    // gate from minting tokens that appear to come from another.
    const token = await makeGateToken({ issuer: "https://evil.test" });

    await expect(
      verifyGateToken(token, {
        allowedOrigins: [GATE_ORIGIN, "https://evil.test"],
        audience: AGENT_AUDIENCE
      })
    ).rejects.toThrow(/does not match iss origin/i);
  });

  it("rejects a token signed with something other than EdDSA", async () => {
    const token = await new SignJWT({ [IDENTITY_CLAIM]: { key: "k" } })
      .setProtectedHeader({
        alg: "HS256",
        kid: TEST_GATE_PRIVATE_JWK.kid,
        jku: JWKS_URL
      })
      .setIssuer(GATE_ORIGIN)
      .setAudience(AGENT_AUDIENCE)
      .setExpirationTime("5m")
      .sign(new Uint8Array(32));

    await expect(
      verifyGateToken(token, {
        allowedOrigins: ALLOWED,
        audience: AGENT_AUDIENCE
      })
    ).rejects.toThrow(GateAuthError);
  });

  it("rejects an expired token", async () => {
    const token = await makeGateToken({ expiresIn: "-1m" });

    await expect(
      verifyGateToken(token, {
        allowedOrigins: ALLOWED,
        audience: AGENT_AUDIENCE
      })
    ).rejects.toThrow(GateAuthError);
  });

  it("rejects a token whose signature has been tampered with", async () => {
    const token = await makeGateToken();
    const [header, body, sig] = token.split(".");
    const flipped = sig[0] === "A" ? `B${sig.slice(1)}` : `A${sig.slice(1)}`;

    await expect(
      verifyGateToken(`${header}.${body}.${flipped}`, {
        allowedOrigins: ALLOWED,
        audience: AGENT_AUDIENCE
      })
    ).rejects.toThrow(GateAuthError);
  });

  it("rejects a token minted for a different audience", async () => {
    const token = await makeGateToken({
      audience: "https://elsewhere.test"
    });

    await expect(
      verifyGateToken(token, {
        allowedOrigins: ALLOWED,
        audience: AGENT_AUDIENCE
      })
    ).rejects.toThrow(GateAuthError);
  });

  it("reads the identity from a configured non-default claim", async () => {
    // The claim is configurable for deployments not behind slack-gate;
    // the *checks* above are not.
    const claim = "https://example.test/identity";
    const token = await makeGateToken({
      identityClaim: claim,
      identity: { key: "custom:9:other" }
    });

    const { identity } = await verifyGateToken(token, {
      allowedOrigins: ALLOWED,
      audience: AGENT_AUDIENCE,
      identityClaim: claim
    });

    expect(identity.key).toBe("custom:9:other");
  });

  it("yields an empty identity when the claim is absent, rather than throwing", async () => {
    // Downstream rejects a caller with no `key`; verification itself stays a
    // pure signature/origin question.
    const token = await makeGateToken({
      identityClaim: "https://example.test/somewhere-else"
    });

    const { identity } = await verifyGateToken(token, {
      allowedOrigins: ALLOWED,
      audience: AGENT_AUDIENCE
    });

    expect(identity).toEqual({});
  });
});

describe("normalizeGateOrigins", () => {
  it("accepts a bare hostname, an http URL, and a trailing slash alike", () => {
    expect(
      normalizeGateOrigins([
        "gate.test",
        "http://gate.test",
        "https://gate.test/"
      ])
    ).toEqual([GATE_ORIGIN, GATE_ORIGIN, GATE_ORIGIN]);
  });

  it("keeps the allowlist exact rather than matching by suffix", () => {
    // `evil-gate.test` must never satisfy an allowlist entry of
    // `gate.test`; normalization is to an origin, not to a pattern.
    const [normalized] = normalizeGateOrigins(["gate.test"]);
    expect(normalized).not.toBe("https://evil-gate.test");
    expect(normalizeGateOrigins(["evil-gate.test"])).toEqual([
      "https://evil-gate.test"
    ]);
  });

  it("rejects an empty or unparseable origin loudly", () => {
    expect(() => normalizeGateOrigins([""])).toThrow(GateAuthError);
    expect(() => normalizeGateOrigins(["   "])).toThrow(GateAuthError);
  });
});

describe("bearerToken", () => {
  it("extracts a Bearer token case-insensitively", () => {
    const req = (auth: string) =>
      new Request("https://agent.test", { headers: { authorization: auth } });

    expect(bearerToken(req("Bearer abc.def.ghi"))).toBe("abc.def.ghi");
    expect(bearerToken(req("bearer abc.def.ghi"))).toBe("abc.def.ghi");
  });

  it("returns null when the header is missing or not a Bearer scheme", () => {
    expect(bearerToken(new Request("https://agent.test"))).toBeNull();
    expect(
      bearerToken(
        new Request("https://agent.test", {
          headers: { authorization: "Basic dXNlcjpwYXNz" }
        })
      )
    ).toBeNull();
  });
});
