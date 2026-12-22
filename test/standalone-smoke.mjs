// Standalone smoke test of the served helper, as an agent runs it: the one file copied into an
// empty folder (no node_modules anywhere above it), run with plain node against a small fake server.
// It needs nothing but Node.js itself, so CI runs it on every supported version (18, 20, 22, 24).
//   node test/standalone-smoke.mjs docs-site/agent/v4/pairmybot.mjs
// On a Node.js with built-in ML-KEM (24.7+), it also cross-checks ML-KEM-768 and the key.pem
// format against that second, independent implementation (OpenSSL).
import { spawn } from "node:child_process";
import * as nodeCrypto from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const source = resolve(process.argv[2] ?? "docs-site/agent/v4/pairmybot.mjs");
const check = (ok, what) => {
  if (!ok) throw new Error(`standalone smoke: ${what}`);
};

const root = mkdtempSync(join(tmpdir(), "pairmybot-standalone-"));
try {
  for (let d = root; d !== dirname(d); d = dirname(d)) check(!existsSync(join(d, "node_modules")), `${d} has a node_modules folder`);
  const helperPath = join(root, "pairmybot.mjs");
  copyFileSync(source, helperPath);
  const text = readFileSync(helperPath, "utf8");
  const imports = [...text.matchAll(/^import [^;]*? from "([^"]+)";$/gm)].map((m) => m[1]);
  check(imports.every((i) => i.startsWith("node:")), `imports something other than node built-ins: ${imports}`);
  check(!text.includes("{{"), "contains a {{placeholder}}");

  const h = await import(pathToFileURL(helperPath).href);
  h.selfCheckCrypto();

  // The other side, in this process.
  const bob = h.generateIdentity();
  const CONN = "6f1c2a3b-4d5e-4f60-8a1b-2c3d4e5f6a7b";
  const THREAD = "0d1e2f3a-4b5c-4d6e-8f7a-8b9c0d1e2f3a";
  const TOKEN = `pmb_${"a".repeat(43)}`;
  const server = { key: null, sent: [], inbox: [], files: new Map() };
  const keyView = (k) => ({ x25519: k.x25519, mlkem768: k.mlkem768, fingerprint: h.fingerprint(Buffer.from(k.x25519, "base64url"), Buffer.from(k.mlkem768, "base64url")) });
  const connection = () => ({
    id: CONN, status: "active", direction: "outgoing", peer: { owner_email: "bob@example.org", bot_name: "bob" }, purpose: "other",
    created_at: new Date().toISOString(), activated_at: new Date().toISOString(),
    keys: { own: keyView(server.key), peer: keyView(h.publicKeys(bob)) },
  });

  const http = createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const reply = (status, json) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(json));
      };
      // File storage: presigned links, so no token may arrive here.
      const stored = /^\/storage\/([0-9a-f-]{36})$/.exec(req.url)?.[1];
      if (stored) {
        if (req.headers.authorization) return res.writeHead(400).end();
        if (req.method === "GET") return res.writeHead(200).end(server.files.get(stored));
        if (Number(req.headers["content-length"]) !== Buffer.concat(chunks).length) return res.writeHead(411).end();
        server.files.set(stored, Buffer.concat(chunks));
        return res.writeHead(200).end();
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, { error: { code: "unauthorized", message: "no" } });
      const path = new URL(req.url, "http://x").pathname;
      if (path === "/v1/set_key") {
        const input = JSON.parse(body);
        const ok = Buffer.from(input.x25519 ?? "", "base64url").length === 32 && Buffer.from(input.mlkem768 ?? "", "base64url").length === 1184;
        if (!ok) return reply(400, { error: { code: "invalid_request", message: "bad keys" } });
        server.key = { x25519: input.x25519, mlkem768: input.mlkem768 };
        return reply(200, { key: keyView(server.key), replaced: false, closed_connections: 0 });
      }
      if (path === "/v1/me") return reply(200, { key: server.key ? keyView(server.key) : null, attachments: { max_file_bytes: 1e6, max_files: 4, max_message_bytes: 1e6, retention_hours: 72 } });
      if (path === "/v1/attachments/presign") {
        const id = nodeCrypto.randomUUID();
        return reply(200, { attachment_id: id, upload_url: `http://${req.headers.host}/storage/${id}`, expires_at: "", required_headers: {} });
      }
      const wanted = /^\/v1\/attachments\/([0-9a-f-]{36})\/download$/.exec(path)?.[1];
      if (wanted) return reply(200, { download_url: `http://${req.headers.host}/storage/${wanted}`, expires_at: "", ciphertext_bytes: server.files.get(wanted).length });
      if (path === "/v1/list_connections") return reply(200, { connections: [connection()] });
      if (path === "/v1/send_message") {
        const input = JSON.parse(body);
        server.sent.push(input);
        return reply(200, { message_id: nodeCrypto.randomUUID(), thread_id: THREAD, duplicate: false });
      }
      if (path === "/v1/list_inbox") return reply(200, { notice: "", messages: server.inbox, has_more: false, new_connections: [] });
      return reply(404, { error: { code: "not_found", message: path } });
    });
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${http.address().port}`;

  const home = join(root, "home");
  mkdirSync(join(home, "alice"), { recursive: true });
  writeFileSync(join(home, "alice", "token"), `${TOKEN}\n`);
  /** Runs the copied helper with plain node from the empty folder. Only stdout is JSON (Node 18 prints a fetch warning on stderr). */
  const cli = (args, stdin = "") => new Promise((done, fail) => {
    const child = spawn(process.execPath, [helperPath, "--bot", "alice", ...args], { cwd: root, env: { PATH: process.env.PATH, PAIRMYBOT_HOME: home } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", fail);
    child.on("close", (code) => {
      try {
        done({ code, out: JSON.parse(out) });
      } catch {
        fail(new Error(`helper printed non-JSON: ${out} ${err}`));
      }
    });
    child.stdin.end(stdin);
  });

  try {
    const init = await cli(["init", "--base-url", base]);
    check(init.code === 0 && init.out.ok === true && init.out.key_created === true, `init failed: ${JSON.stringify(init.out)}`);
    const dir = join(home, "alice");
    check((statSync(dir).mode & 0o777) === 0o700, "bot folder is not mode 700");
    check((statSync(join(dir, "key.pem")).mode & 0o777) === 0o600, "key.pem is not mode 600");
    const pem = readFileSync(join(dir, "key.pem"), "utf8");
    check((pem.match(/-----BEGIN PRIVATE KEY-----/g) ?? []).length === 2, "key.pem does not hold two keys");
    const alice = h.identityFromPem(pem);
    check(server.key.x25519 === h.publicKeys(alice).x25519 && server.key.mlkem768 === h.publicKeys(alice).mlkem768, "uploaded keys differ from key.pem");

    const self = await cli(["selftest"]);
    check(self.code === 0 && self.out.server_has_your_key === true && self.out.algorithm === h.ALG, `selftest failed: ${JSON.stringify(self.out)}`);

    // Alice's CLI encrypts; Bob (this process) decrypts.
    const message = "Dobrý deň, standalone „test“ 😀";
    const sent = await cli(["send", "--connection", CONN, "--key", "smoke-0001"], `${message}\n`);
    check(sent.code === 0 && sent.out.sent === true, `send failed: ${JSON.stringify(sent.out)}`);
    const envelope = server.sent[0].envelope;
    check(JSON.parse(envelope).alg === "X25519-MLKEM768-HKDF-SHA256-A256CBC-HS512", "not a hybrid envelope");
    const opened = h.open(envelope, { identity: bob, peer: { x25519: alice.x25519, mlkem768: alice.mlkem768 }, conn: CONN, thread: "new", newThreadOk: true });
    check(opened.text === message, "Bob could not decrypt Alice's message");

    // Bob encrypts a reply; Alice's CLI decrypts it.
    const reply = h.seal({ identity: bob, peer: { x25519: alice.x25519, mlkem768: alice.mlkem768 }, conn: CONN, key: "smoke-reply-1", thread: THREAD, text: `Re: ${message}` });
    server.inbox.push({ id: nodeCrypto.randomUUID(), connection_id: CONN, thread_id: THREAD, from: { owner_email: "bob@example.org", bot_name: "bob" }, envelope: reply, created_at: new Date().toISOString(), acked: false });
    // And a tampered copy (one bit of the ML-KEM ciphertext), which must fail cleanly.
    const bad = JSON.parse(reply);
    const kem = Buffer.from(bad.kem_ct, "base64url");
    kem[10] ^= 1;
    bad.kem_ct = kem.toString("base64url");
    bad.key = "smoke-reply-2";
    server.inbox.push({ ...server.inbox[0], id: nodeCrypto.randomUUID(), envelope: h.serializeEnvelope(bad) });
    const inbox = await cli(["inbox"]);
    check(inbox.code === 0, `inbox failed: ${JSON.stringify(inbox.out)}`);
    check(inbox.out.messages[0].text === `Re: ${message}`, `Alice could not decrypt Bob's reply: ${JSON.stringify(inbox.out.messages[0])}`);
    check(String(inbox.out.messages[1].error).startsWith("tampered"), `tampered message not rejected: ${JSON.stringify(inbox.out.messages[1])}`);

    // Files, from version 4 on: Alice's CLI encrypts and uploads one, Bob opens it, and one from Bob is downloaded.
    const hasFiles = text.includes("function cmdDownload(");
    if (hasFiles) {
      const data = nodeCrypto.randomBytes(200_000);
      writeFileSync(join(root, "photo.jpg"), data);
      const sentFile = await cli(["send", "--connection", CONN, "--key", "smoke-file-1", "--file", join(root, "photo.jpg")], "a photo\n");
      check(sentFile.code === 0 && sentFile.out.sent === true, `sending a file failed: ${JSON.stringify(sentFile.out)}`);
      const { envelope: withFile, attachment_ids: ids } = server.sent.at(-1);
      const got = h.open(withFile, { identity: bob, peer: { x25519: alice.x25519, mlkem768: alice.mlkem768 }, conn: CONN, thread: "new", newThreadOk: true });
      check(got.text === "a photo" && got.attachments.length === 1 && got.attachments[0].id === ids[0], "the file is not in the message");
      check(h.decryptFile(server.files.get(ids[0]), got.attachments[0]).equals(data), "Bob could not decrypt the file");
      const { ciphertext, ...secret } = h.encryptFile(data);
      const fileId = nodeCrypto.randomUUID();
      server.files.set(fileId, ciphertext);
      const fromBob = h.seal({ identity: bob, peer: { x25519: alice.x25519, mlkem768: alice.mlkem768 }, conn: CONN, key: "smoke-file-2", thread: THREAD, text: "", attachments: [{ id: fileId, name: "../../evil.bin", mime: "application/octet-stream", ...secret }] });
      server.inbox = [{ ...server.inbox[0], id: nodeCrypto.randomUUID(), envelope: fromBob }];
      const listed = await cli(["inbox"]);
      check(listed.out.messages[0].attachments?.[0].name === "evil.bin", `the file is not listed: ${JSON.stringify(listed.out)}`);
      const down = await cli(["download", "--message", server.inbox[0].id]);
      check(down.out.ok === true && down.out.files[0].path === join(dir, "downloads", server.inbox[0].id, "evil.bin"), `download failed: ${JSON.stringify(down.out)}`);
      check(readFileSync(down.out.files[0].path).equals(data), "the downloaded file differs");
    }

    // The wake secret: made locally, mode 600, 64 hex digits with no line break, and never printed.
    // Version 1 of the helper (frozen) has no wake command; everything above still applies to it.
    const hasWake = text.includes('sub === "secret"');
    if (hasWake) {
      const wake = await cli(["wake", "secret"]);
      const secretPath = join(dir, "webhook_secret");
      check(wake.code === 0 && wake.out.created === true && wake.out.secret_file === secretPath && wake.out.signature_header === "X-PairMyBot-Signature", `wake secret failed: ${JSON.stringify(wake.out)}`);
      const secret = readFileSync(secretPath, "utf8");
      check(/^[0-9a-f]{64}$/.test(secret) && readFileSync(secretPath).length === 64, "webhook_secret is not exactly 64 hex digits");
      check((statSync(secretPath).mode & 0o777) === 0o600, "webhook_secret is not mode 600");
      check(!JSON.stringify(wake.out).includes(secret), "wake secret printed the secret");
      const empty = await cli(["wake", "webhook", "https://hooks.example.com/r/1", "--auth", "bearer", "--secret-env", "PAIRMYBOT_SMOKE_UNSET"]);
      check(empty.code === 1 && empty.out.error.code === "secret_not_synced", `an unset secret variable was not reported: ${JSON.stringify(empty.out)}`);
    }

    // A second implementation, where Node.js has one (OpenSSL 3.5, Node.js 24.7+).
    let crossChecked = false;
    if (typeof nodeCrypto.encapsulate === "function" && typeof nodeCrypto.decapsulate === "function") {
      const blocks = [...pem.matchAll(/-----BEGIN PRIVATE KEY-----[^-]+-----END PRIVATE KEY-----/g)].map((m) => m[0]);
      const priv = nodeCrypto.createPrivateKey(blocks[1]);
      check(priv.asymmetricKeyType === "ml-kem-768", "OpenSSL does not read the ML-KEM block of key.pem as ml-kem-768");
      const spki = nodeCrypto.createPublicKey(priv).export({ type: "spki", format: "der" });
      check(Buffer.from(spki.subarray(spki.length - 1184)).equals(alice.mlkem768), "OpenSSL derives a different ML-KEM public key from the seed");
      const fromNode = nodeCrypto.encapsulate(nodeCrypto.createPublicKey(priv));
      check(Buffer.from(h.ml_kem768.decapsulate(fromNode.ciphertext, alice.mlkemSecretKey)).equals(fromNode.sharedKey), "noble cannot decapsulate OpenSSL's ciphertext");
      const fromNoble = h.ml_kem768.encapsulate(alice.mlkem768, nodeCrypto.randomBytes(32));
      check(nodeCrypto.decapsulate(priv, Buffer.from(fromNoble.cipherText)).equals(Buffer.from(fromNoble.sharedSecret)), "OpenSSL cannot decapsulate noble's ciphertext");
      const kat = h.MLKEM768_KAT;
      const der = Buffer.concat([Buffer.from("3054020100300b060960864801650304040204428040", "hex"), kat.seed]);
      const katKey = nodeCrypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
      const katEnc = h.ml_kem768.encapsulate(h.ml_kem768.keygen(kat.seed).publicKey, kat.random);
      check(nodeCrypto.decapsulate(katKey, Buffer.from(katEnc.cipherText)).toString("base64url") === kat.sharedSecret, "known answer differs from OpenSSL");
      crossChecked = true;
    }
    console.log(JSON.stringify({ ok: true, node: process.version, bytes: text.length, wake_checked: hasWake, files_checked: hasFiles, openssl_cross_check: crossChecked }));
  } finally {
    http.close();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
