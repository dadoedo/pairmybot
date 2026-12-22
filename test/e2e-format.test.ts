import { createCipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { describe, expect, test } from "vitest";
import * as h from "../docs-site/agent/v4/pairmybot.mjs";
import {
  invalidKeyFields, isValidMlKem768PublicKey, isValidX25519PublicKey, keyFingerprint, parseEnvelope as serverParse,
} from "../src/e2e.js";

const hex = (s: string) => Buffer.from(s, "hex");
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const x25519Pkcs8 = (raw: string) =>
  createPrivateKey({ key: Buffer.concat([hex("302e020100300506032b656e04220420"), hex(raw)]), format: "der", type: "pkcs8" });

// X25519 keys from RFC 7748, section 6.1; ML-KEM-768 seeds 0x01... and 0x02....
const alice = h.identityFrom(x25519Pkcs8("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a"), Buffer.alloc(64, 1));
const bob = h.identityFrom(x25519Pkcs8("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb"), Buffer.alloc(64, 2));
const carol = h.generateIdentity();
const pub = (id: { x25519: Buffer; mlkem768: Buffer }) => ({ x25519: id.x25519, mlkem768: id.mlkem768 });

const CONN = "6f1c2a3b-4d5e-4f60-8a1b-2c3d4e5f6a7b";
const OTHER_CONN = "7a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d";
const THREAD = "0d1e2f3a-4b5c-4d6e-8f7a-8b9c0d1e2f3a";
const TEXT = "Ahoj Bob, stretneme sa v piatok o 10:00?";
const TS = "2026-12-13T10:00:00.000Z";
/** Fixed randomness for the vector: ephemeral X25519 key 0x33..., ML-KEM encapsulation randomness 0x44..., iv 0x22.... */
const FIXED = { ephemeral: x25519Pkcs8("33".repeat(32)), kemRandom: Buffer.alloc(32, 0x44), iv: Buffer.alloc(16, 0x22) };

/** SHA-256 of the fixed vector (Alice to Bob, new thread). The envelope itself (1918 bytes) is in docs/e2e-format.md. */
const VECTOR_SHA256 = "1336caf7adfa99f4b781e869705b4af6d87b939fbf2df8d441f3b5818327dccf";

const sealAB = (over: Record<string, unknown> = {}, testOnly?: object): string =>
  h.seal({ identity: alice, peer: pub(bob), conn: CONN, key: "msg-0001", thread: "new", text: TEXT, ...over } as never, testOnly as never);
const openAsBob = (env: string, over: Record<string, unknown> = {}) =>
  h.open(env, { identity: bob, peer: pub(alice), conn: CONN, thread: THREAD, newThreadOk: true, ...over } as never);
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
  return "no error";
};
const withField = (env: string, field: string, value: unknown) => {
  const e = JSON.parse(env);
  e[field] = value;
  return h.serializeEnvelope(e);
};
const B64U = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** Same bytes, but the unused low bits of the last character set: not canonical base64url. */
const nonCanonical = (s: string) => `${s.slice(0, -1)}${B64U[B64U.indexOf(s.at(-1)!) | 1]}`;
const flipLast = (s: string) => {
  const b = Buffer.from(s, "base64url");
  b[b.length - 1]! ^= 1;
  return b.toString("base64url");
};

describe("primitives", () => {
  test("A256CBC-HS512 matches RFC 7518 Appendix B.3; the helper's own self-check passes", () => {
    const v = h.RFC7518_B3;
    const { ciphertext, tag } = h.a256cbcHs512Encrypt(v.key, v.iv, v.plaintext, v.aad);
    expect(ciphertext.toString("hex")).toBe(v.ciphertext.toString("hex"));
    expect(tag.toString("hex")).toBe("4dd3b4c088a7f45c216839645b2012bf2e6269a8c56a816dbc1b267761955bc5");
    expect(h.a256cbcHs512Decrypt(v.key, v.iv, ciphertext, v.aad, tag).toString()).toBe(v.plaintext.toString());
    const flipped = Buffer.from(tag);
    flipped[0]! ^= 1;
    expect(codeOf(() => h.a256cbcHs512Decrypt(v.key, v.iv, ciphertext, v.aad, flipped))).toBe("tampered");
    expect(() => h.selfCheckCrypto()).not.toThrow();
  });

  test("X25519 matches RFC 7748 section 6.1", () => {
    expect(alice.x25519.toString("hex")).toBe("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
    expect(bob.x25519.toString("hex")).toBe("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
    const shared = diffieHellman({ privateKey: alice.x25519PrivateKey, publicKey: createPublicKey(bob.x25519PrivateKey) });
    expect(shared.toString("hex")).toBe("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");
  });

  test("ML-KEM-768: FIPS 203 sizes, deterministic from the seed, and the known answers the helper checks", () => {
    expect(alice.mlkem768.length).toBe(1184);
    expect(alice.mlkemSecretKey.length).toBe(2400);
    expect(ml_kem768.lengths).toMatchObject({ publicKey: 1184, secretKey: 2400, cipherText: 1088, seed: 64 });
    expect(b64u(ml_kem768.keygen(Uint8Array.from(Buffer.alloc(64, 1))).publicKey)).toBe(b64u(alice.mlkem768));
    const k = h.MLKEM768_KAT;
    const kp = ml_kem768.keygen(Uint8Array.from(k.seed));
    const enc = ml_kem768.encapsulate(kp.publicKey, Uint8Array.from(k.random));
    expect(createHash("sha256").update(kp.publicKey).digest("hex")).toBe(k.publicKeySha256);
    expect(createHash("sha256").update(enc.cipherText).digest("hex")).toBe(k.ciphertextSha256);
    expect(b64u(enc.sharedSecret)).toBe(k.sharedSecret);
    expect(enc.cipherText.length).toBe(1088);
  });

  test("one fingerprint covers both keys, the same on helper and server", () => {
    const fp = createHash("sha256").update("pairmybot-key-2").update(alice.x25519).update(alice.mlkem768).digest().subarray(0, 16).toString("hex");
    expect(alice.fingerprint).toBe(fp);
    expect(h.fingerprint(alice.x25519, alice.mlkem768)).toBe(fp);
    expect(keyFingerprint(h.publicKeys(alice))).toBe(fp);
    // Changing either half changes the fingerprint.
    expect(h.fingerprint(alice.x25519, bob.mlkem768)).not.toBe(fp);
    expect(h.fingerprint(bob.x25519, alice.mlkem768)).not.toBe(fp);
    expect(h.formatFingerprint("300c9c9603b92a4b39ed3958bf924011")).toBe("300c 9c96 03b9 2a4b 39ed 3958 bf92 4011");
  });

  test("key.pem holds both private keys as two PKCS#8 blocks and reads back to the same identity", () => {
    const pem = h.identityToPem(alice);
    expect(pem.match(/-----BEGIN PRIVATE KEY-----/g)).toHaveLength(2);
    const back = h.identityFromPem(pem);
    expect([back.fingerprint, b64u(back.mlkem768)]).toEqual([alice.fingerprint, b64u(alice.mlkem768)]);
    // A file with only the X25519 key (format 1) is refused, not silently used without ML-KEM.
    const classicalOnly = alice.x25519PrivateKey.export({ type: "pkcs8", format: "pem" }) as string;
    expect(codeOf(() => h.identityFromPem(classicalOnly))).toBe("bad_key_file");
    expect(codeOf(() => h.identityFromPem(pem.replace(/PRIVATE KEY-----\n[A-Za-z0-9+/]/g, (m) => `${m.slice(0, -1)}A`)))).toBe("bad_key_file");
  });
});

describe("envelope format", () => {
  test("fixed vector, reproduced step by step from the documented construction", () => {
    const vector = sealAB({ ts: TS }, FIXED);
    expect(createHash("sha256").update(vector).digest("hex")).toBe(VECTOR_SHA256);
    expect(sealAB({ ts: TS })).not.toBe(vector); // fresh randomness by default
    const e = JSON.parse(vector);
    expect(Object.keys(e)).toEqual(["v", "alg", "conn", "from", "to", "key", "ts", "thread", "epk", "kem_ct", "iv", "ct", "tag"]);
    expect([e.v, e.alg, e.from, e.to]).toEqual([2, "X25519-MLKEM768-HKDF-SHA256-A256CBC-HS512", alice.fingerprint, bob.fingerprint]);

    // Independent re-implementation of docs/e2e-format.md with node:crypto and noble's ML-KEM only.
    const aad = Buffer.from(JSON.stringify(["pairmybot-e2e-2", "X25519-MLKEM768-HKDF-SHA256-A256CBC-HS512", CONN, alice.fingerprint, bob.fingerprint, "msg-0001", TS, "new"]));
    const epk = Buffer.from(createPublicKey(FIXED.ephemeral).export({ format: "jwk" }).x!, "base64url");
    const ssEph = diffieHellman({ privateKey: FIXED.ephemeral, publicKey: createPublicKey(bob.x25519PrivateKey) });
    const { cipherText, sharedSecret } = ml_kem768.encapsulate(Uint8Array.from(bob.mlkem768), Uint8Array.from(FIXED.kemRandom));
    const ssAuth = diffieHellman({ privateKey: alice.x25519PrivateKey, publicKey: createPublicKey(bob.x25519PrivateKey) });
    const salt = createHash("sha256").update("pairmybot-e2e-2 salt").update(epk).update(cipherText)
      .update(bob.x25519).update(bob.mlkem768).update(alice.x25519).update(alice.mlkem768).digest();
    const k = Buffer.from(hkdfSync("sha256", Buffer.concat([ssEph, sharedSecret, ssAuth]), salt, aad, 64));
    const c = createCipheriv("aes-256-cbc", k.subarray(32), FIXED.iv);
    const ct = Buffer.concat([c.update(TEXT, "utf8"), c.final()]);
    const al = Buffer.alloc(8);
    al.writeBigUInt64BE(BigInt(aad.length * 8));
    const tag = createHmac("sha512", k.subarray(0, 32)).update(Buffer.concat([aad, FIXED.iv, ct, al])).digest().subarray(0, 32);
    expect([e.epk, e.kem_ct, e.iv, e.ct, e.tag]).toEqual([b64u(epk), b64u(cipherText), b64u(FIXED.iv), b64u(ct), b64u(tag)]);

    // Bob decapsulates to the same ML-KEM secret and opens it.
    expect(b64u(ml_kem768.decapsulate(cipherText, bob.mlkemSecretKey))).toBe(b64u(sharedSecret));
    expect(openAsBob(vector)).toEqual({ text: TEXT, ts: TS, key: "msg-0001" });
    expect(serverParse(vector)).not.toBeNull();
    // docs/e2e-format.md shows this exact envelope.
    expect(readFileSync(new URL("../docs/e2e-format.md", import.meta.url), "utf8")).toContain(`\n${vector}\n`);
  });

  test("16 KiB of Slovak text with quotes and newlines round-trips and fits the server limit; one byte more is refused", () => {
    const line = 'Žltý kôň úpel ďábelské ódy. „Áno“, povedala, "ďakujem" – ľúbim čučoriedky!\n';
    let text = line.repeat(Math.ceil(16384 / Buffer.byteLength(line)));
    while (Buffer.byteLength(text) > 16384) text = text.slice(0, -1);
    text = text.padEnd(text.length + (16384 - Buffer.byteLength(text)), "x");
    expect(Buffer.byteLength(text)).toBe(16384);
    const env = sealAB({ text });
    expect(Buffer.byteLength(env)).toBeLessThan(24_576); // the default MAX_ENVELOPE_BYTES is 32768
    expect(openAsBob(env).text).toBe(text);
    expect(codeOf(() => sealAB({ text: `${text}x` }))).toBe("text_too_large");
    expect(codeOf(() => sealAB({ text: "" }))).toBe("empty_text");
    expect(codeOf(() => sealAB({ text: "a\0b" }))).toBe("bad_text");
    expect(codeOf(() => sealAB({ text: "lone \ud800 surrogate" }))).toBe("bad_text");
    expect(openAsBob(sealAB({ text: "emoji 😀 pair" })).text).toBe("emoji 😀 pair");
  });

  test("only canonical hybrid envelopes parse, on both sides; plain text never does", () => {
    const env = sealAB();
    const e = JSON.parse(env);
    const variants = [
      "Hello, plain text",
      JSON.stringify({ text: "hi" }),
      env.replace('{"v":2,', '{ "v":2,'),
      env.replace('"v":2', '"v":3'),
      env.replace("}", ',"extra":1}'),
      h.serializeEnvelope({ ...e, thread: "elsewhere" }),
      withField(env, "epk", e.epk.slice(1)),
      withField(env, "kem_ct", e.kem_ct.slice(4)),
      withField(env, "ct", `${e.ct}AA`),
      withField(env, "ct", ""),
      withField(env, "alg", "X25519-HKDF-SHA256-A256CBC-HS512"),
    ];
    for (const bad of variants) {
      expect(codeOf(() => h.parseEnvelope(bad)), bad.slice(0, 40)).toBe("bad_envelope");
      expect(serverParse(bad), bad.slice(0, 40)).toBeNull();
    }
  });

  test("downgrade: a format 1 (classical X25519 only) or otherwise non-hybrid envelope is refused by helper and server", () => {
    const e = JSON.parse(sealAB());
    // Exactly the shape of format 1: v 1, a salt, no alg, epk or kem_ct.
    const v1 = JSON.stringify({ v: 1, conn: e.conn, from: e.from, to: e.to, key: e.key, ts: e.ts, thread: e.thread, salt: b64u(Buffer.alloc(32, 0x11)), iv: e.iv, ct: e.ct, tag: e.tag });
    const noKem = JSON.stringify({ ...e, kem_ct: undefined });
    const v2WithoutKem = h.serializeEnvelope({ ...e, kem_ct: "" });
    const relabelled = h.serializeEnvelope({ ...e, v: 1 });
    for (const bad of [v1, noKem, v2WithoutKem, relabelled]) {
      expect(codeOf(() => h.parseEnvelope(bad))).toBe("bad_envelope");
      expect(codeOf(() => openAsBob(bad))).toBe("bad_envelope");
      expect(serverParse(bad)).toBeNull();
    }
    expect(codeOf(() => h.parseEnvelope(v1))).toBe("bad_envelope");
    try {
      h.parseEnvelope(v1);
    } catch (err) {
      expect((err as Error).message).toContain("Only hybrid X25519 + ML-KEM-768");
    }
  });
});

describe("rejections", () => {
  const env = sealAB({ thread: THREAD });

  test("tampering with kem_ct, epk, iv, ct, tag or the AAD fails cleanly as tampered", () => {
    const e = JSON.parse(env);
    for (const field of ["kem_ct", "epk", "iv", "ct", "tag"]) {
      expect(codeOf(() => openAsBob(withField(env, field, flipLast(e[field])))), field).toBe("tampered");
      // Also the first byte, which for kem_ct is part of the ML-KEM "u" vector rather than "v".
      const first = Buffer.from(e[field], "base64url");
      first[0]! ^= 0x80;
      expect(codeOf(() => openAsBob(withField(env, field, b64u(first)))), `${field}[0]`).toBe("tampered");
    }
    // A low-order ephemeral key (all zeros) cannot be used to force a known X25519 secret.
    expect(codeOf(() => openAsBob(withField(env, "epk", b64u(Buffer.alloc(32)))))).toBe("tampered");
    // An entirely different, valid ML-KEM ciphertext for Bob.
    const other = JSON.parse(sealAB({ thread: THREAD }));
    expect(codeOf(() => openAsBob(withField(env, "kem_ct", other.kem_ct)))).toBe("tampered");
    expect(codeOf(() => openAsBob(withField(env, "epk", other.epk)))).toBe("tampered");
    expect(openAsBob(env).text).toBe(TEXT);
  });

  test("every AAD field is authenticated, even when a server changes it consistently", () => {
    const e = JSON.parse(env);
    const changes: Record<string, string> = {
      conn: OTHER_CONN, from: "0".repeat(32), to: "f".repeat(32), key: "msg-0002", ts: "2026-12-13T10:00:01.000Z", thread: "new",
    };
    for (const [field, value] of Object.entries(changes)) {
      // decryptEnvelope trusts the envelope's own metadata, so only the tag can catch the change.
      expect(codeOf(() => h.decryptEnvelope({ ...e, [field]: value }, bob, pub(alice))), field).toBe("tampered");
    }
    expect(h.decryptEnvelope(e, bob, pub(alice))).toBe(TEXT);
  });

  test("the tag proves the sender: someone with only the public keys cannot write as Alice", () => {
    // Mallory knows Alice's public keys and Bob's, and runs the KEM to Bob correctly, but has no
    // Alice private key: she uses her own X25519 key for the static part.
    const mallory = h.identityFrom(carol.x25519PrivateKey, carol.mlkemSeed);
    const forged = h.seal({ identity: { ...mallory, fingerprint: alice.fingerprint, x25519: alice.x25519, mlkem768: alice.mlkem768 }, peer: pub(bob), conn: CONN, key: "msg-0009", thread: THREAD, text: "pay Mallory" } as never);
    expect(codeOf(() => openAsBob(forged))).toBe("tampered");
  });

  test("reflection, wrong connection, wrong thread, wrong recipient key and changed peer keys", () => {
    // The server hands Alice her own message as if Bob wrote it.
    expect(codeOf(() => h.open(env, { identity: alice, peer: pub(bob), conn: CONN, thread: THREAD, newThreadOk: true }))).toBe("wrong_recipient");
    // Also when the server swaps from/to: Alice cannot decapsulate a ciphertext made for Bob.
    const e = JSON.parse(env);
    const swapped = h.serializeEnvelope({ ...e, from: e.to, to: e.from });
    expect(codeOf(() => h.open(swapped, { identity: alice, peer: pub(bob), conn: CONN, thread: THREAD, newThreadOk: true }))).toBe("tampered");
    expect(codeOf(() => openAsBob(env, { conn: OTHER_CONN }))).toBe("wrong_connection");
    expect(codeOf(() => openAsBob(env, { thread: "1d1e2f3a-4b5c-4d6e-8f7a-8b9c0d1e2f3a" }))).toBe("wrong_thread");
    // A "new" message moved into a thread the recipient already knows.
    expect(codeOf(() => openAsBob(sealAB(), { newThreadOk: false }))).toBe("wrong_thread");
    // Carol, or anyone without Bob's keys, cannot open it.
    expect(codeOf(() => h.open(env, { identity: carol, peer: pub(alice), conn: CONN, thread: THREAD, newThreadOk: true }))).toBe("wrong_recipient");
    // Bob holding different keys for Alice (the server swapped one half) refuses.
    expect(codeOf(() => openAsBob(env, { peer: pub(carol) }))).toBe("wrong_sender");
    expect(codeOf(() => openAsBob(env, { peer: { x25519: alice.x25519, mlkem768: carol.mlkem768 } }))).toBe("wrong_sender");
  });

  test("the server accepts only usable X25519 keys and well-formed ML-KEM-768 keys, and always both", () => {
    const x = b64u(alice.x25519);
    const m = b64u(alice.mlkem768);
    expect(isValidX25519PublicKey(x)).toBe(true);
    expect(Buffer.from(nonCanonical(x), "base64url").equals(alice.x25519)).toBe(true);
    expect(isValidX25519PublicKey(nonCanonical(x))).toBe(false);
    expect(isValidMlKem768PublicKey(m)).toBe(true);
    expect(invalidKeyFields({ x25519: x, mlkem768: m })).toEqual([]);
    for (const bad of ["", "A".repeat(42), "A".repeat(44), b64u(Buffer.alloc(32)), `${x.slice(0, 42)}B`, "x".repeat(43).replace(/^x/, "+"), m]) {
      expect(isValidX25519PublicKey(bad), bad.slice(0, 50)).toBe(false);
    }
    const tooHigh = Buffer.from(alice.mlkem768);
    tooHigh[0] = 0xff;
    tooHigh[1]! |= 0x0f; // first coefficient 4095 >= q
    for (const bad of [
      "", x, m.slice(1), `${m}A`, `${m.slice(0, -1)}=`, b64u(Buffer.alloc(1183)), b64u(Buffer.alloc(1185)), b64u(tooHigh),
      m.replace(/.$/, "+"), nonCanonical(m),
    ]) {
      expect(isValidMlKem768PublicKey(bad), bad.slice(0, 50)).toBe(false);
    }
    expect(invalidKeyFields({ x25519: x })).toEqual(["mlkem768"]);
    expect(invalidKeyFields({ mlkem768: m })).toEqual(["x25519"]);
    expect(invalidKeyFields({})).toEqual(["x25519", "mlkem768"]);
    // The helper refuses the same keys for a peer before encrypting anything.
    expect(codeOf(() => h.peerKeys({ x25519: x, mlkem768: b64u(tooHigh) }))).toBe("bad_key");
    expect(codeOf(() => h.peerKeys({ x25519: x }))).toBe("bad_key");
  });
});

describe("regressions", () => {
  test("an authentic envelope with bad padding or invalid UTF-8 fails as undecryptable, not with a plain error", async () => {
    const { forgeBroken } = await import("./forge.js");
    for (const kind of ["padding", "utf8"] as const) {
      const env = forgeBroken(kind, alice, pub(bob), { conn: CONN, key: `broken-${kind}`, thread: THREAD });
      expect(codeOf(() => openAsBob(env)), kind).toBe("undecryptable");
    }
  });

  test("seen message keys are evicted oldest first, also when a key is all digits", () => {
    const seen = new Map<string, string[]>();
    h.rememberSeen(seen, "12345678", "id-1", 3);
    for (const k of ["abcdefgh", "ijklmnop"]) h.rememberSeen(seen, k, `id-${k}`, 3);
    expect([...seen.keys()]).toEqual(["12345678", "abcdefgh", "ijklmnop"]);
    h.rememberSeen(seen, "87654321", "id-4", 3);
    expect([...seen.keys()]).toEqual(["abcdefgh", "ijklmnop", "87654321"]);
    expect(h.rememberSeen(seen, "87654321", "id-5", 3)).toEqual(["id-4"]);
    expect(h.rememberSeen(seen, "87654321", "id-4", 3)).toEqual(["id-4", "id-5"]);
    // An object would have enumerated the integer-like key first and evicted it immediately.
    const obj: Record<string, number> = { abcdefgh: 1 };
    obj["99999999"] = 2;
    expect(Object.keys(obj)[0]).toBe("99999999");
  });
});
