import { createCipheriv, createHmac } from "node:crypto";
import * as h from "../docs-site/agent/v3/pairmybot.mjs";

type Identity = ReturnType<typeof h.generateIdentity>;

/**
 * A sender with valid keys but broken software: the tag is correct, the content is not.
 * "padding" encrypts one block without PKCS#7 padding, "utf8" encrypts bytes that are not UTF-8.
 */
export function forgeBroken(
  kind: "padding" | "utf8", identity: Identity, peer: { x25519: Buffer; mlkem768: Buffer }, meta: { conn: string; key: string; thread: string },
): string {
  const m = { ...meta, from: identity.fingerprint, to: h.fingerprint(peer.x25519, peer.mlkem768), ts: new Date().toISOString() };
  const aad = h.aadBytes(m);
  const { epk, kemCt, key: k } = h.hybridEncapsulate(identity, peer, aad);
  const iv = Buffer.alloc(16, 9);
  const cipher = createCipheriv("aes-256-cbc", k.subarray(32), iv);
  if (kind === "padding") cipher.setAutoPadding(false);
  const plain = kind === "padding" ? Buffer.alloc(16, 0) : Buffer.from([0xff, 0xfe, 0x41]);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const al = Buffer.alloc(8);
  al.writeBigUInt64BE(BigInt(aad.length * 8));
  const tag = createHmac("sha512", k.subarray(0, 32)).update(Buffer.concat([aad, iv, ct, al])).digest().subarray(0, 32);
  const b = (x: Buffer) => x.toString("base64url");
  return h.serializeEnvelope({ v: 2, alg: h.ALG, ...m, epk: b(epk), kem_ct: b(kemCt), iv: b(iv), ct: b(ct), tag: b(tag) });
}
