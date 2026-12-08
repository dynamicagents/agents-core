/**
 * `@dynamicagents/agents-core/testing/fixtures` — the **realm-neutral** slice of the
 * harness: fixed keys, origins, and task/message builders.
 *
 * Its own subpath because a consumer's `vitest.config.ts` needs it and runs in
 * **Node**. The `/testing` barrel is the workerd half, which the realm rule in
 * `AGENTS.md` lets reach `cloudflare:test`, so a config cannot count on loading
 * it. Nothing here imports anything realm-bound, so it is safe from a config, a
 * spec, or a plain Node script.
 *
 * Seeding the required secrets from these values is the intended use:
 *
 * ```ts
 * // vitest.config.ts
 * import { GATE_ORIGIN, TEST_AGENT_PRIVATE_JWK } from "@dynamicagents/agents-core/testing/fixtures";
 *
 * process.env.A2A_SIGNING_KEY ??= JSON.stringify(TEST_AGENT_PRIVATE_JWK);
 * process.env.GATE_ORIGINS ??= JSON.stringify([GATE_ORIGIN]);
 * ```
 */
import { type JWK } from "jose";
import { Role, type Message, type Task, type TaskState } from "@a2a-js/sdk";
import { A2A_JWS_ALG, jwksUrl } from "@dynamicagents/g2a-protocol";

/** The gate origin used in all tests. Must match vitest.config.ts and the MockAgent setup. */
export const GATE_ORIGIN = "https://gate.test";

/** Agent origin matching `url.origin` for requests to `http://localhost`. */
export const AGENT_ORIGIN = "http://localhost";

/** Fixed Ed25519 private JWK used as A2A_SIGNING_KEY in tests. */
export const TEST_AGENT_PRIVATE_JWK: JWK & { kid: string } = {
  crv: "Ed25519",
  d: "sbR9EgZV1zUY-K6ENkvSLY8c8Q9kJ9NnxsXc4GVx_1g",
  x: "1dXrUHeE89GBnZbd7MjzJK-3Xvu7khZCK9ZrQauZQ6s",
  kty: "OKP",
  kid: "test-agent-key-1"
};

/** Fixed Ed25519 private JWK for signing gate JWTs in tests. */
export const TEST_GATE_PRIVATE_JWK: JWK & { kid: string } = {
  crv: "Ed25519",
  d: "OVKcn3LDH-qybNIdUbr7T9wbmlxNk2maU4_nILbaLKY",
  x: "jYiAbquXL6db7RihLvp2nsp1ShAolDI0tGOjuwsZVnI",
  kty: "OKP",
  kid: "test-gk-key-1"
};

/**
 * A **second** gate origin, with a key of its own.
 *
 * Its reason for existing is the case a single gate cannot express: a
 * deployment that lists more than one origin, where a token can be entirely
 * honest about who signed it and still claim another gate's caller. A
 * spec mints as this one by naming it when it makes a token
 * ({@link file://./auth.ts makeGateToken}), and allowlists both origins in
 * `GATE_ORIGINS`.
 */
export const SECOND_GATE_ORIGIN = "https://gate-two.test";

/** Fixed Ed25519 private JWK for {@link SECOND_GATE_ORIGIN}. */
export const TEST_SECOND_GATE_PRIVATE_JWK: JWK & { kid: string } = {
  crv: "Ed25519",
  d: "hIJfTncdTzEbTWKB7tC4uUYF1Enpqoc5yZSEjK-jjvA",
  x: "LiY0Ld6VtMrQfkbfwYCCtNZ8l43IOA36LLrsJj45gz4",
  kty: "OKP",
  kid: "test-gk-key-2"
};

/**
 * The caller every token names unless a spec says otherwise.
 *
 * `key` is a routing name and half of the Durable Object name the edge serves
 * this caller under, so a spec that reaches that object directly composes the
 * other half rather than using this value alone. The harness publishes the whole
 * name as `AgentHarness.callerScope`.
 */
export const TEST_CALLER_IDENTITY = {
  key: "custom:1:test-agent",
  name: "Test Agent",
  kind: "custom"
};

/**
 * One gate as a spec addresses it: the origin it issues from and the key
 * it signs with.
 *
 * The two travel together because a token is only verifiable when they agree:
 * `jku` is derived from the origin, `iss` is the origin, and the signature is
 * the key's. Splitting them across two options is how a spec ends up minting a
 * token no deployment would accept, or asserting a rejection that would have
 * happened anyway.
 */
export interface TestGate {
  origin: string;
  privateJwk: JWK & { kid: string };
}

/** The gate every token is minted as unless a spec says otherwise. */
export const TEST_GATE: TestGate = {
  origin: GATE_ORIGIN,
  privateJwk: TEST_GATE_PRIVATE_JWK
};

/** The other listed gate. See {@link SECOND_GATE_ORIGIN}. */
export const TEST_SECOND_GATE: TestGate = {
  origin: SECOND_GATE_ORIGIN,
  privateJwk: TEST_SECOND_GATE_PRIVATE_JWK
};

/** Every gate a spec can mint as, for a stub serving all their JWKS. */
export const TEST_GATES: readonly TestGate[] = [TEST_GATE, TEST_SECOND_GATE];

/**
 * Public JWKS a gate would serve at its `jku` (its private key minus `d`),
 * defaulting to {@link TEST_GATE}'s.
 */
export function gatePublicJwks(gate: TestGate = TEST_GATE): string {
  const { d: _d, ...pub } = gate.privateJwk;
  return JSON.stringify({ keys: [{ ...pub, use: "sig", alg: A2A_JWS_ALG }] });
}

/**
 * The JWKS answer for whichever fixture gate this URL belongs to, and
 * `null` for a URL that is none of theirs, so a caller can fall through to the
 * rest of its stub.
 *
 * Every fixture gate is served rather than the one a spec mints as:
 * verification fetches the `jku` of whoever signed, so a spec about a deployment
 * listing two origins needs both answered, and one left out fails as a 401 about
 * nothing the spec is testing. The path is {@link jwksUrl}'s, which is the
 * package that owns it; a stub spelling it itself stops matching the day it
 * moves. {@link file://./harness.ts interceptGate} is this with the push
 * callback and the model around it.
 */
export function gateJwksResponse(url: string): Response | null {
  const gate = TEST_GATES.find((gk) => url === jwksUrl(gk.origin));
  if (!gate) return null;
  return new Response(gatePublicJwks(gate), {
    headers: { "content-type": "application/json" }
  });
}

/**
 * Build an A2A v1.0 `TaskStatus` for tests. The generated protobuf types require
 * every field to be present (`message` included, holding `undefined` when there
 * is none), so this keeps the specs from spelling that out each time.
 */
export function testStatus(
  state: TaskState,
  message?: Message
): NonNullable<Task["status"]> {
  return { state, message, timestamp: new Date().toISOString() };
}

/** An agent-role `Message` carrying a single v1.0 text part. */
export function testAgentMessage(
  messageId: string,
  text: string,
  contextId = "",
  taskId = ""
): Message {
  return {
    messageId,
    contextId,
    taskId,
    role: Role.ROLE_AGENT,
    parts: [
      {
        content: { $case: "text", value: text },
        metadata: undefined,
        filename: "",
        mediaType: "text/plain"
      }
    ],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: []
  };
}

/** A complete v1.0 `Task` in the given state. */
export function testTask(
  id: string,
  contextId: string,
  state: TaskState,
  message?: Message
): Task {
  return {
    id,
    contextId,
    status: testStatus(state, message),
    artifacts: [],
    history: [],
    metadata: undefined
  };
}
