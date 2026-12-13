import { createHash, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto";

// The server never encrypts or decrypts. It checks that public keys are usable X25519 keys and that
// message bodies are well-formed envelopes for the right connection, sender, recipient, key and thread.
// The full format is in docs/e2e-format.md; the helper (docs-site/agent/v1/pairmybot.mjs) implements it.

export const ENVELOPE_FIELDS = ["v", "conn", "from", "to", "key", "ts", "thread", "salt", "iv", "ct", "tag"] as const;
export type Envelope = Record<Exclude<(typeof ENVELOPE_FIELDS)[number], "v">, string> & { v: 1 };

const B64U_KEY = /^[A-Za-z0-9_-]{43}$/;

const decode = (s: unknown, bytes?: number): Buffer | null => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const buf = Buffer.from(s, "base64url");
  return buf.toString("base64url") === s && (bytes === undefined || buf.length === bytes) ? buf : null;
};

/** SHA-256 of the raw 32-byte public key, first 128 bits, lowercase hex. Same as the helper's. */
export const keyFingerprint = (publicKey: string): string =>
  createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest().subarray(0, 16).toString("hex");

/** A raw X25519 public key, base64url without padding, that gives a non-zero shared secret. */
export function isValidPublicKey(publicKey: string): boolean {
  if (!B64U_KEY.test(publicKey) || !decode(publicKey, 32)) return false;
  try {
    const peer = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: publicKey }, format: "jwk" });
    const shared = diffieHellman({ privateKey: generateKeyPairSync("x25519").privateKey, publicKey: peer });
    return shared.some((b) => b !== 0);
  } catch {
    return false;
  }
}

export const keyInfo = (publicKey: string) => ({ public_key: publicKey, fingerprint: keyFingerprint(publicKey) });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FP = /^[0-9a-f]{32}$/;
const MSG_KEY = /^[A-Za-z0-9._:-]{8,100}$/;
const TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const serialize = (e: Record<string, unknown>) => JSON.stringify(Object.fromEntries(ENVELOPE_FIELDS.map((f) => [f, e[f]])));

/** Returns the envelope if `body` is a canonical v1 envelope, otherwise null. Plain text never parses. */
export function parseEnvelope(body: string): Envelope | null {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(body);
  } catch {
    return null;
  }
  if (!e || typeof e !== "object" || Array.isArray(e) || Object.keys(e).join() !== ENVELOPE_FIELDS.join()) return null;
  if (e.v !== 1 || serialize(e) !== body) return null;
  const ok = UUID.test(String(e.conn)) && FP.test(String(e.from)) && FP.test(String(e.to)) && e.from !== e.to
    && MSG_KEY.test(String(e.key)) && TS.test(String(e.ts)) && (e.thread === "new" || UUID.test(String(e.thread)))
    && decode(e.salt, 32) && decode(e.iv, 16) && decode(e.tag, 32);
  const ct = decode(e.ct);
  return ok && ct && ct.length > 0 && ct.length % 16 === 0 ? (e as Envelope) : null;
}
