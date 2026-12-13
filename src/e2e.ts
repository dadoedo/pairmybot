import { createHash, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto";

// The server never encrypts or decrypts. It checks that a bot's two public keys (X25519 and
// ML-KEM-768) are usable, and that message bodies are well-formed hybrid envelopes for the right
// connection, sender, recipient, key and thread. There is no classical-only or older format.
// The full format is in docs/e2e-format.md; the helper (clients/pairmybot.src.mjs) implements it.

export const ALG = "X25519-MLKEM768-HKDF-SHA256-A256CBC-HS512";
export const ENVELOPE_FIELDS = ["v", "alg", "conn", "from", "to", "key", "ts", "thread", "epk", "kem_ct", "iv", "ct", "tag"] as const;
export type Envelope = Record<Exclude<(typeof ENVELOPE_FIELDS)[number], "v">, string> & { v: 2 };

/** Raw sizes in bytes, and their length as unpadded base64url. */
export const X25519_BYTES = 32;
export const MLKEM768_PUBLIC_KEY_BYTES = 1184;
export const MLKEM768_CIPHERTEXT_BYTES = 1088;
export const B64U_X25519 = /^[A-Za-z0-9_-]{43}$/;
export const B64U_MLKEM768 = /^[A-Za-z0-9_-]{1579}$/;

/** Both public keys of a bot, base64url without padding. */
export interface HybridKey { x25519: string; mlkem768: string }

const decode = (s: unknown, bytes?: number): Buffer | null => {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const buf = Buffer.from(s, "base64url");
  return buf.toString("base64url") === s && (bytes === undefined || buf.length === bytes) ? buf : null;
};

/** SHA-256 over "pairmybot-key-2" and both raw public keys, first 128 bits, lowercase hex. Same as the helper's. */
export const keyFingerprint = (key: HybridKey): string =>
  createHash("sha256").update("pairmybot-key-2").update(Buffer.from(key.x25519, "base64url")).update(Buffer.from(key.mlkem768, "base64url"))
    .digest().subarray(0, 16).toString("hex");

/** A raw X25519 public key, base64url without padding, that gives a non-zero shared secret. */
export function isValidX25519PublicKey(publicKey: unknown): boolean {
  if (typeof publicKey !== "string" || !B64U_X25519.test(publicKey) || !decode(publicKey, X25519_BYTES)) return false;
  try {
    const peer = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: publicKey }, format: "jwk" });
    const shared = diffieHellman({ privateKey: generateKeyPairSync("x25519").privateKey, publicKey: peer });
    return shared.some((b) => b !== 0);
  } catch {
    return false;
  }
}

/**
 * A raw ML-KEM-768 encapsulation key, base64url without padding, exactly 1184 bytes, that passes the
 * FIPS 203 (7.2) modulus check: its 768 packed 12-bit coefficients are all below q = 3329.
 */
export function isValidMlKem768PublicKey(publicKey: unknown): boolean {
  if (typeof publicKey !== "string" || !B64U_MLKEM768.test(publicKey)) return false;
  const raw = decode(publicKey, MLKEM768_PUBLIC_KEY_BYTES);
  if (!raw) return false;
  for (let i = 0; i < 1152; i += 3) {
    if ((raw[i]! | ((raw[i + 1]! & 0x0f) << 8)) >= 3329 || ((raw[i + 1]! >> 4) | (raw[i + 2]! << 4)) >= 3329) return false;
  }
  return true;
}

/** Which of the two keys, if any, is missing or malformed. */
export const invalidKeyFields = (key: Partial<HybridKey>): ("x25519" | "mlkem768")[] => [
  ...(isValidX25519PublicKey(key.x25519) ? [] : ["x25519" as const]),
  ...(isValidMlKem768PublicKey(key.mlkem768) ? [] : ["mlkem768" as const]),
];

/** Both keys from a row, or null unless both are set: half a hybrid key is never used. */
export const hybridKey = (x25519: string | null, mlkem768: string | null): HybridKey | null =>
  x25519 && mlkem768 ? { x25519, mlkem768 } : null;

export const keyInfo = (key: HybridKey) => ({ x25519: key.x25519, mlkem768: key.mlkem768, fingerprint: keyFingerprint(key) });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FP = /^[0-9a-f]{32}$/;
const MSG_KEY = /^[A-Za-z0-9._:-]{8,100}$/;
const TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const serialize = (e: Record<string, unknown>) => JSON.stringify(Object.fromEntries(ENVELOPE_FIELDS.map((f) => [f, e[f]])));

/**
 * Returns the envelope if `body` is a canonical version 2 hybrid envelope, otherwise null. Plain
 * text, format 1 (classical X25519 only) and any other version or algorithm never parse.
 */
export function parseEnvelope(body: string): Envelope | null {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(body);
  } catch {
    return null;
  }
  if (!e || typeof e !== "object" || Array.isArray(e) || Object.keys(e).join() !== ENVELOPE_FIELDS.join()) return null;
  if (e.v !== 2 || e.alg !== ALG || serialize(e) !== body) return null;
  const ok = UUID.test(String(e.conn)) && FP.test(String(e.from)) && FP.test(String(e.to)) && e.from !== e.to
    && MSG_KEY.test(String(e.key)) && TS.test(String(e.ts)) && (e.thread === "new" || UUID.test(String(e.thread)))
    && decode(e.epk, X25519_BYTES) && decode(e.kem_ct, MLKEM768_CIPHERTEXT_BYTES) && decode(e.iv, 16) && decode(e.tag, 32);
  const ct = decode(e.ct);
  return ok && ct && ct.length > 0 && ct.length % 16 === 0 ? (e as Envelope) : null;
}
