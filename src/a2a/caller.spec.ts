import { describe, it, expect } from "vitest";
import { IDENTITY_CLAIM, readIdentityClaim } from "@dynamicagents/g2a-protocol";
import { callerContext } from "./caller.js";

/**
 * What the model is told about its caller, and what it is not.
 *
 * This is a rendering of a protocol fact rather than prompt copy, so its text
 * is core's and a consumer that disagrees with it is a bug rather than a
 * personality ({@link file://./caller.ts callerContext} holds the reasoning).
 * Pinning the exact string is therefore the point: a deployment overriding
 * `TaskHost.callerContext` is a decision, and a field quietly appearing in
 * every agent's context block is not.
 */

describe("callerContext", () => {
  it("names the instance and its kind", () => {
    expect(
      callerContext({
        key: "remote:analytics",
        name: "Analytics",
        kind: "remote"
      })
    ).toBe("\n\nCalling agent instance: Analytics (remote).");
  });

  it("falls back to the key when the claim carried no name", () => {
    // Every field is optional on the verifier's side, so the block is built
    // from whatever arrived rather than from a shape it assumes.
    expect(callerContext({ key: "remote:analytics" })).toBe(
      "\n\nCalling agent instance: remote:analytics."
    );
  });

  it("says the gatekeeper named nobody when the claim was empty", () => {
    expect(callerContext({})).toBe(
      "\n\nCalling agent instance: unknown (the gatekeeper did not include an agent identity)."
    );
  });

  it("renders nothing for a field it does not read", () => {
    // A gatekeeper mints the claim and nothing negotiates its shape, so one can
    // carry a field core has no name for. `workspaceId` is such a field: an
    // issuer that partitions by one can still put it on the wire. Decoded the
    // way a verified token's claim is decoded, it reaches here intact and
    // changes no part of the block, because what a verifier cannot interpret
    // describes how some issuer is organized internally rather than anything
    // about this call.
    const named = {
      key: "remote:analytics",
      name: "Analytics",
      kind: "remote"
    };
    const withUnreadField = readIdentityClaim({
      [IDENTITY_CLAIM]: { ...named, workspaceId: 1 }
    });

    expect(withUnreadField).toHaveProperty("workspaceId", 1);
    expect(callerContext(withUnreadField)).toBe(callerContext(named));
    expect(callerContext(withUnreadField)).not.toContain("workspace");
  });
});
