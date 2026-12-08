import type { GateIdentity } from "./verify.js";

/**
 * The `caller` context block's text: the verified calling agent instance at the
 * gate, from the gate identity JWT.
 *
 * Core ships this and not a soul, and the line between them is the point: a soul
 * is prompt copy expressing who an agent *is*, which nobody else can write for
 * you. This is a **rendering of a protocol fact** — who the gate proved it was
 * — and that fact has one correct rendering. Two agents disagreeing about how to
 * describe their caller would be a bug, not a personality.
 *
 * **Advisory context only.** This is the calling *agent instance*, not the human
 * on the other end of it, so an agent's soul must never let the model read it as
 * "who you're talking to" — point the model at whatever speaker wrapper the
 * gate applies instead.
 *
 * **Only the fields named here are rendered.** The identity claim is whatever
 * the issuer minted, and nothing negotiates its shape, so it can carry fields
 * this does not read ({@link file://./verify.ts GateIdentity} declares
 * every field optional for the same reason). A field core cannot interpret is
 * not something to tell the model about: it describes how some gate is
 * organized internally, which no verifier can act on. A deployment that does
 * know what one means overrides `TaskHost.callerContext`.
 */
export function callerContext(identity: GateIdentity): string {
  const label = identity.name ?? identity.key;
  if (!label) {
    return "\n\nCalling agent instance: unknown (the gate did not include an agent identity).";
  }
  const withKind = identity.kind ? `${label} (${identity.kind})` : label;
  return `\n\nCalling agent instance: ${withKind}.`;
}
