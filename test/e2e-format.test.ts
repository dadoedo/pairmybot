import { createCipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, type KeyObject } from "node:crypto";
import { describe, expect, test } from "vitest";
import * as h from "../docs-site/agent/v1/pairmybot.mjs";
import { isValidPublicKey, keyFingerprint, parseEnvelope as serverParse } from "../src/e2e.js";

const hex = (s: string) => Buffer.from(s, "hex");
const pkcs8 = (raw: string) =>
  createPrivateKey({ key: Buffer.concat([hex("302e020100300506032b656e04220420"), hex(raw)]), format: "der", type: "pkcs8" });

// RFC 7748, section 6.1.
const alice = pkcs8("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
const bob = pkcs8("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb");
const carol = h.generatePrivateKey();
const pub = (k: KeyObject) => h.rawPublicKey(k);

const CONN = "6f1c2a3b-4d5e-4f60-8a1b-2c3d4e5f6a7b";
const OTHER_CONN = "7a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d";
const THREAD = "0d1e2f3a-4b5c-4d6e-8f7a-8b9c0d1e2f3a";
const TEXT = "Ahoj Bob, stretneme sa v piatok o 10:00?";

/** Fixed vector for the whole format: Alice to Bob, new thread, salt 0x11..., iv 0x22.... */
const VECTOR = '{"v":1,"conn":"6f1c2a3b-4d5e-4f60-8a1b-2c3d4e5f6a7b","from":"300c9c9603b92a4b39ed3958bf924011","to":"f35e5616160a30bf3c6e79fa73c576d4","key":"msg-0001","ts":"2026-12-13T10:00:00.000Z","thread":"new","salt":"ERERERERERERERERERERERERERERERERERERERERERE","iv":"IiIiIiIiIiIiIiIiIiIiIg","ct":"05h2eB-_ouq1J15ZqecIb2rj09Pup_4aA9TD1iWuznh6LcWoGD2gdM8LVU_dXC6j","tag":"oPV4IDH9nEPEqvXG920H_Ty_IiRU455AmSPZhaxpHAg"}';

const sealAB = (over: Record<string, unknown> = {}): string =>
  h.seal({ privateKey: alice, peerPublicKey: pub(bob), conn: CONN, key: "msg-0001", thread: "new", text: TEXT, ...over } as never);
const openAsBob = (env: string, over: Record<string, unknown> = {}) =>
  h.open(env, { privateKey: bob, peerPublicKey: pub(alice), conn: CONN, thread: THREAD, newThreadOk: true, ...over } as never);
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
  return "no error";
};
const withField = (env: string, field: string, value: string) => {
  const e = JSON.parse(env);
  e[field] = value;
  return h.serializeEnvelope(e);
};

describe("primitives", () => {
  test("A256CBC-HS512 matches RFC 7518 Appendix B.3", () => {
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

  test("X25519 matches RFC 7748 section 6.1; fingerprints are the first 128 bits of SHA-256", () => {
    expect(pub(alice).toString("hex")).toBe("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
    expect(pub(bob).toString("hex")).toBe("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
    const shared = diffieHellman({ privateKey: alice, publicKey: createPublicKey(bob) });
    expect(shared.toString("hex")).toBe("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");
    expect(h.fingerprint(pub(alice))).toBe("300c9c9603b92a4b39ed3958bf924011");
    expect(keyFingerprint(pub(alice).toString("base64url"))).toBe(h.fingerprint(pub(alice)));
    expect(h.formatFingerprint("300c9c9603b92a4b39ed3958bf924011")).toBe("300c 9c96 03b9 2a4b 39ed 3958 bf92 4011");
  });
});

describe("envelope format", () => {
  test("fixed vector, reproduced step by step from the documented construction", () => {
    const fixed = { salt: Buffer.alloc(32, 0x11), iv: Buffer.alloc(16, 0x22) };
    expect(sealAB({ ts: "2026-12-13T10:00:00.000Z" })).not.toBe(VECTOR); // random nonces by default
    expect(h.seal({ privateKey: alice, peerPublicKey: pub(bob), conn: CONN, key: "msg-0001", thread: "new", text: TEXT, ts: "2026-12-13T10:00:00.000Z" }, fixed)).toBe(VECTOR);

    // Independent re-implementation of docs/e2e-format.md with node:crypto only.
    const aad = Buffer.from(JSON.stringify(["pairmybot-e2e-1", CONN, "300c9c9603b92a4b39ed3958bf924011", "f35e5616160a30bf3c6e79fa73c576d4", "msg-0001", "2026-12-13T10:00:00.000Z", "new"]));
    const shared = diffieHellman({ privateKey: alice, publicKey: createPublicKey(bob) });
    const k = Buffer.from(hkdfSync("sha256", shared, fixed.salt, aad, 64));
    const c = createCipheriv("aes-256-cbc", k.subarray(32), fixed.iv);
    const ct = Buffer.concat([c.update(TEXT, "utf8"), c.final()]);
    const al = Buffer.alloc(8);
    al.writeBigUInt64BE(BigInt(aad.length * 8));
    const tag = createHmac("sha512", k.subarray(0, 32)).update(Buffer.concat([aad, fixed.iv, ct, al])).digest().subarray(0, 32);
    const e = JSON.parse(VECTOR);
    expect([e.ct, e.tag]).toEqual([ct.toString("base64url"), tag.toString("base64url")]);

    expect(openAsBob(VECTOR)).toEqual({ text: TEXT, ts: "2026-12-13T10:00:00.000Z", key: "msg-0001" });
    expect(serverParse(VECTOR)).not.toBeNull();
  });

  test("16 KiB of Slovak text with quotes and newlines round-trips and fits the server limit; one byte more is refused", () => {
    const line = 'Žltý kôň úpel ďábelské ódy. „Áno“, povedala, "ďakujem" – ľúbim čučoriedky!\n';
    let text = line.repeat(Math.ceil(16384 / Buffer.byteLength(line)));
    while (Buffer.byteLength(text) > 16384) text = text.slice(0, -1);
    text = text.padEnd(text.length + (16384 - Buffer.byteLength(text)), "x");
    expect(Buffer.byteLength(text)).toBe(16384);
    const env = sealAB({ text });
    expect(Buffer.byteLength(env)).toBeLessThan(24576);
    expect(openAsBob(env).text).toBe(text);
    expect(codeOf(() => sealAB({ text: `${text}x` }))).toBe("text_too_large");
    expect(codeOf(() => sealAB({ text: "" }))).toBe("empty_text");
    expect(codeOf(() => sealAB({ text: "a\0b" }))).toBe("bad_text");
  });

  test("only canonical envelopes parse, on both sides; plain text never does", () => {
    const env = sealAB();
    const variants = [
      "Hello, plain text",
      JSON.stringify({ text: "hi" }),
      env.replace('{"v":1,', '{ "v":1,'),
      env.replace('"v":1', '"v":2'),
      env.replace("}", ',"extra":1}'),
      h.serializeEnvelope({ ...JSON.parse(env), thread: "elsewhere" }),
      withField(env, "salt", JSON.parse(env).salt.slice(1)),
      withField(env, "ct", `${JSON.parse(env).ct}AA`),
      JSON.stringify({ ...JSON.parse(env), v: 1, conn: JSON.parse(env).conn }).replace('"conn"', '"conn" '),
    ];
    for (const bad of variants) {
      expect(codeOf(() => h.parseEnvelope(bad)), bad.slice(0, 40)).toBe("bad_envelope");
      expect(serverParse(bad), bad.slice(0, 40)).toBeNull();
    }
  });
});

describe("rejections", () => {
  const env = sealAB({ thread: THREAD });

  test("tampered ciphertext, tag, iv or salt", () => {
    const e = JSON.parse(env);
    const flip = (s: string) => {
      const b = Buffer.from(s, "base64url");
      b[b.length - 1]! ^= 1;
      return b.toString("base64url");
    };
    for (const field of ["ct", "tag", "iv", "salt"]) expect(codeOf(() => openAsBob(withField(env, field, flip(e[field])))), field).toBe("tampered");
  });

  test("every bound metadata field is authenticated, even when a server changes it consistently", () => {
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

  test("reflection, wrong connection, wrong thread, wrong recipient key and a changed peer key", () => {
    // The server hands Alice her own message as if Bob wrote it.
    expect(codeOf(() => h.open(env, { privateKey: alice, peerPublicKey: pub(bob), conn: CONN, thread: THREAD, newThreadOk: true }))).toBe("wrong_recipient");
    // Also when the server swaps from/to: the AAD then no longer matches the key derivation.
    const e = JSON.parse(env);
    const swapped = h.serializeEnvelope({ ...e, from: e.to, to: e.from });
    expect(codeOf(() => h.open(swapped, { privateKey: alice, peerPublicKey: pub(bob), conn: CONN, thread: THREAD, newThreadOk: true }))).toBe("tampered");
    expect(codeOf(() => openAsBob(env, { conn: OTHER_CONN }))).toBe("wrong_connection");
    expect(codeOf(() => openAsBob(env, { thread: "1d1e2f3a-4b5c-4d6e-8f7a-8b9c0d1e2f3a" }))).toBe("wrong_thread");
    // A "new" message moved into a thread the recipient already knows.
    expect(codeOf(() => openAsBob(sealAB(), { newThreadOk: false }))).toBe("wrong_thread");
    // Carol, or anyone without Bob's key, cannot open it.
    expect(codeOf(() => h.open(env, { privateKey: carol, peerPublicKey: pub(alice), conn: CONN, thread: THREAD, newThreadOk: true }))).toBe("wrong_recipient");
    // Bob holding a different key for Alice (server swapped it) refuses.
    expect(codeOf(() => openAsBob(env, { peerPublicKey: pub(carol) }))).toBe("wrong_sender");
  });

  test("the server accepts only usable X25519 public keys", () => {
    expect(isValidPublicKey(pub(alice).toString("base64url"))).toBe(true);
    for (const bad of ["", "A".repeat(42), "A".repeat(44), Buffer.alloc(32).toString("base64url"), `${pub(alice).toString("base64url").slice(0, 42)}B`, "x".repeat(43).replace(/^x/, "+")]) {
      expect(isValidPublicKey(bad), bad).toBe(false);
    }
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
