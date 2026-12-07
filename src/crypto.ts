import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomInt } from "node:crypto";

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
export const randomToken = (): string => randomBytes(32).toString("base64url");

// No 0/O/1/I, so codes survive being read aloud or retyped. 32^8 = 40 bits.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function randomCode(): string {
  const chars = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** Codes are short, so they are stored as a keyed hash rather than a plain one. */
export function hashCode(key: Buffer, code: string): string {
  const hmacKey = Buffer.from(hkdfSync("sha256", key, "", "botconnect-code-hash", 32));
  return createHmac("sha256", hmacKey).update(code.toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex");
}

export function encrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

export function decrypt(key: Buffer, enc: string): string {
  const buf = Buffer.from(enc, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}

const FIRST = ["amber", "blue", "bright", "calm", "copper", "coral", "green", "happy", "ivory", "lucky", "misty", "quiet", "red", "silver", "sunny", "violet"];
const SECOND = ["apple", "badger", "bridge", "castle", "cedar", "falcon", "garden", "harbor", "island", "lantern", "maple", "otter", "piano", "river", "tiger", "window"];

/** Shown by the bot in chat and to its owner in the consent email, so the human can match the two. */
export const randomPhrase = (): string =>
  `${FIRST[randomInt(FIRST.length)]} ${SECOND[randomInt(SECOND.length)]} ${randomInt(10, 100)}`;
