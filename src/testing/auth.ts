import { importJWK, SignJWT } from "jose";
import {
  A2A_JWS_ALG,
  A2A_RPC_PATH,
  IDENTITY_CLAIM,
  TENANT_CLAIM,
  endpointUrl,
  jwksUrl
} from "@dynamicagents/g2a-protocol";
import {
  TEST_CALLER_IDENTITY,
  TEST_GATE,
  AGENT_ORIGIN,
  type TestGate
} from "./fixtures.js";

export interface GateTokenOptions {
  /**
   * Who the token is for. Defaults to an agent at the default RPC path
   * (`${AGENT_ORIGIN}${A2A_RPC_PATH}`), which is what a gate mints: the
   * agent's **endpoint**, not its origin.
   *
   * Pass this explicitly when a spec mounts an agent somewhere else — an agent
   * at `/support/a2a` expects that string and refuses this default, which is
   * the whole point of scoping the audience to the endpoint.
   */
  audience?: string;
  /**
   * Which gate mints it: the origin the `jku` and `iss` are derived from,
   * and the key the signature is made with. Defaults to the fixtures'
   * `TEST_GATE`; pass their `TEST_SECOND_GATE`
   * ({@link file://./fixtures.ts}) for a token that is honest about being the
   * other listed origin's.
   *
   * Set together, deliberately. The origin, the `jku` derived from it and the
   * signing key agree in anything a real gate sends, and a verifier
   * refuses a token where they do not, so a spec that could move them apart one
   * at a time would be minting tokens whose rejection says nothing about the
   * case it meant to test. {@link issuer} is the one exception, for the specs
   * that exercise exactly that disagreement.
   */
  gate?: TestGate;
  /**
   * Override `iss` alone, leaving `jku` and the signature as the gate's.
   * The mismatch an honest token never has, for the check that catches it.
   */
  issuer?: string;
  /** Relative string ("5m"), absolute epoch seconds, or Date. Past values expire the token. */
  expiresIn?: string | number | Date;
  identity?: Record<string, unknown>;
  /** Claim the identity is carried in. Defaults to core's `IDENTITY_CLAIM`. */
  identityClaim?: string;
  /**
   * Which agent on the target origin this token authorizes, defaulting to
   * `"main"`.
   *
   * The tenants of one deployment share an endpoint and therefore an audience,
   * so this claim is the only thing distinguishing them. Set it to a *different*
   * tenant than the request addresses to exercise the replay case; set it to
   * `""` to mint a token carrying no tenant at all, which is rejected.
   */
  tenant?: string;
  /** Claim the tenant is carried in. Defaults to core's `TENANT_CLAIM`. */
  tenantClaim?: string;
}

/** The tenant `makeGateToken` authorizes unless a spec says otherwise. */
export const TEST_TENANT = "main";

/** Sign a short-lived EdDSA gate JWT using the test gate key. */
export async function makeGateToken(
  options: GateTokenOptions = {}
): Promise<string> {
  const gate = options.gate ?? TEST_GATE;
  const privateKey = await importJWK(gate.privateJwk, A2A_JWS_ALG);
  const tenant = options.tenant ?? TEST_TENANT;
  return (
    new SignJWT({
      [options.identityClaim ?? IDENTITY_CLAIM]:
        options.identity ?? TEST_CALLER_IDENTITY,
      // An empty tenant omits the claim entirely rather than signing `""` — that
      // is the "gate too old to scope its tokens" case, and it must be
      // rejected rather than treated as a wildcard.
      ...(tenant ? { [options.tenantClaim ?? TENANT_CLAIM]: tenant } : {})
    })
      // Composed from `@dynamicagents/g2a-protocol`, the same package the real
      // gate mints with. A fixture that agrees with the verifier but not with
      // the issuer is worse than no fixture: the suite goes green on tokens
      // nothing in production would ever send.
      .setProtectedHeader({
        alg: A2A_JWS_ALG,
        kid: gate.privateJwk.kid,
        jku: jwksUrl(gate.origin)
      })
      .setIssuer(options.issuer ?? gate.origin)
      .setAudience(options.audience ?? endpointUrl(AGENT_ORIGIN, A2A_RPC_PATH))
      .setExpirationTime(options.expiresIn ?? "5m")
      .sign(privateKey)
  );
}
