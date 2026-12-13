import { createCipheriv, createHmac, createPublicKey, diffieHellman, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import * as h from "../docs-site/agent/v1/pairmybot.mjs";

/**
 * A sender with a valid key but broken software: the tag is correct, the content is not.
 * "padding" encrypts one block without PKCS#7 padding, "utf8" encrypts bytes that are not UTF-8.
 */
export function forgeBroken(
  kind: "padding" | "utf8", privateKey: KeyObject, peerRaw: Buffer, meta: { conn: string; key: string; thread: string },
): string {
  const m = { ...meta, from: h.fingerprint(h.rawPublicKey(privateKey)), to: h.fingerprint(peerRaw), ts: new Date().toISOString() };
  const aad = h.aadBytes(m);
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const peer = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: peerRaw.toString("base64url") }, format: "jwk" });
  const k = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey, publicKey: peer }), salt, aad, 64));
  const cipher = createCipheriv("aes-256-cbc", k.subarray(32), iv);
  if (kind === "padding") cipher.setAutoPadding(false);
  const plain = kind === "padding" ? Buffer.alloc(16, 0) : Buffer.from([0xff, 0xfe, 0x41]);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const al = Buffer.alloc(8);
  al.writeBigUInt64BE(BigInt(aad.length * 8));
  const tag = createHmac("sha512", k.subarray(0, 32)).update(Buffer.concat([aad, iv, ct, al])).digest().subarray(0, 32);
  const b = (x: Buffer) => x.toString("base64url");
  return h.serializeEnvelope({ v: 1, ...m, salt: b(salt), iv: b(iv), ct: b(ct), tag: b(tag) });
}
