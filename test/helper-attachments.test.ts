import { spawn } from "node:child_process";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, test } from "vitest";
import * as v3 from "../docs-site/agent/v3/pairmybot.mjs";
import * as h from "../docs-site/agent/v4/pairmybot.mjs";
import { DAVID, DAVID_BOT, RENE, RENE_BOT, sql, world } from "./harness.js";
import { mockR2 } from "./mock-r2.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const helperPath = (version: string) => fileURLToPath(new URL(`../docs-site/agent/${version}/pairmybot.mjs`, import.meta.url));

function run(version: string, home: string, bot: string, args: string[], stdin = ""): Promise<{ code: number | null; out: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helperPath(version), "--bot", bot, ...args], { env: { ...process.env, PAIRMYBOT_HOME: home } });
    let raw = "";
    child.stdout.on("data", (d) => (raw += d));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        resolve({ code, out: JSON.parse(raw), raw });
      } catch {
        reject(new Error(`helper printed non-JSON: ${raw}`));
      }
    });
    child.stdin.end(stdin);
  });
}

/** David and René connected, each with a real helper process against a real HTTP server; the helper version is per call. */
async function pair(opts: { r2?: boolean } = {}) {
  const r2 = await mockR2();
  cleanups.push(r2.close);
  const w = await world({}, opts.r2 === false ? {} : r2.env);
  const server = serve({ fetch: w.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = await mkdtemp(join(tmpdir(), "pairmybot-files-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const [dh, rh, work] = [join(home, "d"), join(home, "r"), join(home, "work")];
  await mkdir(work);
  const setup = async (dir: string, bot: string, token: string) => {
    await mkdir(join(dir, bot), { recursive: true });
    await writeFile(join(dir, bot, "token"), token);
    expect((await run("v4", dir, bot, ["init", "--base-url", base])).code).toBe(0);
  };
  const david = await w.register(DAVID_BOT, DAVID, "assistant", { key: false });
  const rene = await w.register(RENE_BOT, RENE, "helper", { key: false });
  await Promise.all([setup(dh, "assistant", david), setup(rh, "helper", rene)]);
  await sql`update bots set owner_confirmed_at = now() where agent_email = ${RENE_BOT}`;
  const id = (await w.request(david, RENE)).body.connection.id as string;
  await w.page(w.link(DAVID), { action: "approve" });
  const [bot] = await sql`select id from bots where agent_email = ${RENE_BOT}`;
  await w.page(w.link(RENE), { action: "approve", bot: bot!.id });
  const file = async (name: string, data: string | Buffer) => {
    await writeFile(join(work, name), data);
    return join(work, name);
  };
  return {
    r2, w, id, david, rene, work, file, dbot: join(dh, "assistant"), rbot: join(rh, "helper"),
    D: (args: string[], stdin?: string, version = "v4") => run(version, dh, "assistant", args, stdin),
    R: (args: string[], stdin?: string, version = "v4") => run(version, rh, "helper", args, stdin),
  };
}

describe("file format", () => {
  test("round trip, standard AES-256-GCM, a fresh key every time, and every change is rejected", () => {
    const plain = randomBytes(100_000);
    const { ciphertext, ...a } = h.encryptFile(plain);
    expect(a).toMatchObject({ size: 100_000, ciphertext_size: 100_016, sha256: createHash("sha256").update(ciphertext).digest("hex") });
    expect(h.decryptFile(ciphertext, a).equals(plain)).toBe(true);
    // As docs/e2e-format.md describes it, without the helper.
    const d = createDecipheriv("aes-256-gcm", Buffer.from(a.key, "base64url"), Buffer.from(a.nonce, "base64url"));
    d.setAuthTag(ciphertext.subarray(-16));
    expect(Buffer.concat([d.update(ciphertext.subarray(0, -16)), d.final()]).equals(plain)).toBe(true);
    const again = h.encryptFile(plain);
    expect([again.key, again.nonce]).not.toEqual([a.key, a.nonce]);
    const empty = h.encryptFile(Buffer.alloc(0));
    expect(h.decryptFile(empty.ciphertext, empty)).toHaveLength(0);

    const flipped = Buffer.from(ciphertext);
    flipped[500]! ^= 1;
    const tampered = expect.objectContaining({ code: "attachment_tampered" });
    const attempt = (c: Buffer, x: object) => { try { return h.decryptFile(c, { ...a, ...x }); } catch (e) { return e; } };
    expect(attempt(flipped, {})).toEqual(tampered);
    // Even if the hash was made to match, the tag is checked.
    expect(attempt(flipped, { sha256: createHash("sha256").update(flipped).digest("hex") })).toEqual(tampered);
    expect(attempt(ciphertext, { sha256: "0".repeat(64) })).toEqual(tampered);
    expect(attempt(ciphertext.subarray(1), {})).toEqual(tampered);
    expect(attempt(ciphertext, { key: again.key })).toEqual(tampered);
  });

  const [alice, bob] = [h.generateIdentity(), h.generateIdentity()];
  const conn = "6f1c2a3b-4d5e-4f60-8a1b-2c3d4e5f6a7b";
  const entry = (extra: object = {}) => {
    const { ciphertext: _, ...a } = h.encryptFile(Buffer.from("x"));
    return { id: crypto.randomUUID(), name: "a.txt", mime: "text/plain", ...a, ...extra };
  };
  const seal = (text: string, attachments?: object[]) => h.seal({ identity: alice, peer: bob, conn, key: "file-0001", thread: "new", text, attachments: attachments as never });
  const opts = { identity: bob, peer: alice, conn, thread: "new", newThreadOk: true };

  test("the file list travels in the envelope; a text-only envelope is what version 3 made", () => {
    const list = [entry(), entry({ name: "b.txt" })];
    expect(h.open(seal("hello", list), opts)).toMatchObject({ text: "hello", attachments: list });
    expect(h.open(seal("", list), opts)).toMatchObject({ text: "", attachments: list });
    expect(h.open(seal("hello"), opts)).toEqual({ text: "hello", ts: expect.any(String), key: "file-0001" });
    const input = { identity: alice, peer: bob, conn, key: "same-0001", thread: "new", text: "same", ts: "2026-12-22T10:00:00.000Z" };
    const fixed = { ephemeral: h.generateIdentity().x25519PrivateKey, kemRandom: Buffer.alloc(32, 4), iv: Buffer.alloc(16, 2) };
    expect(h.seal(input, fixed)).toBe(v3.seal(input, fixed));
    // A sender cannot smuggle a list in as text.
    expect(() => seal("x\0{}")).toThrow("invalid characters");
    expect(() => seal("")).toThrow("empty");
    // The largest message still fits the server's default limit.
    const big = Array.from({ length: 4 }, () => entry({ name: "\u{1F600}".repeat(50), mime: `application/${"x".repeat(115)}` }));
    expect(Buffer.byteLength(seal("x".repeat(16384), big))).toBeLessThan(32768);
  });

  test("a malformed file list is reported without losing the text", () => {
    const forge = (json: string) => {
      // seal checks its input, so a broken sender is made by replacing the JSON of an equally long list.
      const real = JSON.parse;
      try {
        JSON.parse = ((s: string, ...r: []) => (s.startsWith('{"note"') ? real(json) : real(s, ...r))) as typeof JSON.parse;
        return h.open(seal("text stays", [entry()]), opts);
      } finally {
        JSON.parse = real;
      }
    };
    const bad = [
      {}, { attachments: [] }, { attachments: "x" }, { attachments: [null] }, { attachments: Array.from({ length: 5 }, () => entry()) },
      ...[{ id: "../../etc/passwd" }, { name: 5 }, { mime: "text/html\nx" }, { size: -1 }, { size: 2 }, { size: 1e12, ciphertext_size: 1e12 + 16 }, { key: "short" }, { nonce: "" }, { sha256: "zz" }].map((x) => ({ attachments: [entry(x)] })),
    ];
    for (const b of bad) expect(forge(JSON.stringify(b)), JSON.stringify(b)).toMatchObject({ text: "text stays", attachments_error: expect.stringContaining("bad_attachments") });
    const twice = entry();
    expect(forge(JSON.stringify({ attachments: [twice, twice] })).attachments).toBeUndefined();
    expect(forge(JSON.stringify({ attachments: [entry()] })).attachments).toHaveLength(1);
  });

  test.each([
    ["photo.jpg", "photo.jpg"],
    ["Zmluva č. 5 (final).pdf", "Zmluva č. 5 (final).pdf"],
    ["../../etc/passwd", "passwd"],
    ["..\\..\\windows\\system.ini", "system.ini"],
    ["/abs/path/x.txt", "x.txt"],
    ["..", "file"], [".", "file"], ["", "file"], ["a/", "file"], ["...///...", "file"],
    [".bashrc", "bashrc"], ["..hidden", "hidden"], ["-rf", "_rf"], [".-x", "_x"],
    ["a\0b\n\r\x1b[31m.txt", "ab_31m.txt"],
    ["invoice\u202Efdp.exe", "invoicefdp.exe"],
    ["..\u200B/..\u200B/x", "x"],
    ["$(touch pwned)`id`;'\"|&<>.txt", "_(touch pwned)_id________.txt"],
    ["CON", "_CON"], ["nul.txt", "_nul.txt"], ["trailing. . ", "trailing"],
  ])("safeFileName(%j) is %j", (raw, safe) => {
    expect(h.safeFileName(raw)).toBe(safe);
  });

  test("long names are cut at 200 bytes and keep their extension", () => {
    const name = h.safeFileName(`${"č".repeat(500)}.jpeg`);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
    expect(name).toMatch(/^č+\.jpeg$/);
  });
});

test("send and download over HTTP: two files arrive intact, private, and never replace existing ones", { timeout: 60_000 }, async () => {
  const p = await pair();
  const photo = randomBytes(3_000_000);
  const files = [await p.file("photo CANARY-name.jpg", photo), await p.file("notes.md", "CANARY-content")];
  const send = ["send", "--connection", p.id, "--key", "files-0001", "--file", files[0]!, "--file", files[1]!];
  const sent = await p.D(send, "two files\n");
  expect(sent.out).toMatchObject({ sent: true, duplicate: false, files: [{ name: "photo CANARY-name.jpg", size: 3_000_000 }, { name: "notes.md", size: 14 }] });
  const uploads = p.r2.requests.filter((r) => r.method === "PUT").length;
  // A retry resends the saved message and uploads nothing; the same KEY with other files is refused.
  expect((await p.D(send, "two files")).out).toMatchObject({ message_id: sent.out.message_id, duplicate: true });
  expect(p.r2.requests.filter((r) => r.method === "PUT")).toHaveLength(uploads);
  expect((await p.D(send.slice(0, -2), "two files")).out.error.code).toBe("key_reused");

  const inbox = await p.R(["inbox"]);
  const [m] = inbox.out.messages;
  expect(m).toMatchObject({ text: "two files", attachments: [{ name: "photo CANARY-name.jpg", mime: "image/jpeg", size: 3_000_000 }, { name: "notes.md", mime: "text/markdown", size: 14 }] });
  // The keys are kept for the download, and not shown to the assistant.
  const saved = JSON.parse(await readFile(join(p.rbot, "attachments", `${m.id}.json`), "utf8")).attachments;
  expect((await stat(join(p.rbot, "attachments", `${m.id}.json`))).mode & 0o777).toBe(0o600);
  for (const a of saved) for (const secret of [a.key, a.nonce, a.sha256]) expect(inbox.raw).not.toContain(secret);
  expect(await readdir(p.rbot)).not.toContain("downloads"); // nothing is fetched unasked

  // Also after the message was acknowledged and blanked.
  await p.w.api("ack_messages", { token: p.rene, body: inbox.out.ack });
  await sql`update messages set body = '', body_blanked_at = now()`;
  const got = await p.R(["download", "--message", m.id]);
  expect(got.out).toMatchObject({ ok: true, files: [{ name: "photo CANARY-name.jpg" }, { name: "notes.md" }] });
  const [path] = got.out.files.map((f: { path: string }) => f.path);
  expect(path).toBe(join(p.rbot, "downloads", m.id, "photo CANARY-name.jpg"));
  expect((await readFile(path)).equals(photo)).toBe(true);
  expect((await stat(path)).mode & 0o777).toBe(0o600);

  // --attachment and --out; a taken name, or a link planted there, is never written through.
  const out = join(p.work, "out");
  await mkdir(out);
  const victim = await p.file("victim", "untouched");
  await symlink(victim, join(out, "notes.md"));
  const one = await p.R(["download", "--message", m.id, "--attachment", m.attachments[1].id, "--out", out]);
  expect(one.out.files).toMatchObject([{ path: join(out, "notes (1).md") }]);
  expect(await readFile(join(out, "notes (1).md"), "utf8")).toBe("CANARY-content");
  expect(await readFile(victim, "utf8")).toBe("untouched");
  expect((await p.R(["download", "--message", m.id, "--attachment", crypto.randomUUID()])).out.error.code).toBe("no_attachments");

  // Storage got only ciphertext and no token; the database knows nothing about the files.
  const stored = Buffer.concat([...p.r2.objects.values()]);
  expect(stored.includes("CANARY") || stored.includes(photo.subarray(0, 32))).toBe(false);
  for (const r of p.r2.requests) expect(JSON.stringify(r.headers)).not.toContain("pmb_");
  const dump = JSON.stringify([await sql`select * from attachments`, await sql`select * from messages`]);
  for (const secret of ["CANARY", "image/jpeg", ...saved.flatMap((a: { key: string; sha256: string }) => [a.key, a.sha256])]) expect(dump).not.toContain(secret);
});

test("changed, missing or expired files are reported and never saved; the others still arrive", { timeout: 60_000 }, async () => {
  const p = await pair();
  const paths = await Promise.all(["1", "2", "3", "4"].map((x) => p.file(`${x}.txt`, `file ${x}`)));
  expect((await p.D(["send", "--connection", p.id, "--key", "bad-00001", ...paths.flatMap((x) => ["--file", x])])).out.sent).toBe(true); // no text at all
  const [m] = (await p.R(["inbox"])).out.messages;
  expect(m.text).toBe("");
  const key = (i: number) => `attachments/${m.attachments[i].id}`;
  const changed = Buffer.from(p.r2.objects.get(key(0))!);
  changed[0]! ^= 1;
  p.r2.objects.set(key(0), changed);
  p.r2.objects.set(key(1), Buffer.concat([p.r2.objects.get(key(1))!, Buffer.alloc(1_000_000)]));
  await sql`update attachments set expires_at = now() where id = ${m.attachments[2].id}`;
  const got = (await p.R(["download", "--message", m.id])).out;
  expect(got.ok).toBe(false);
  expect(got.files.map((f: { error?: string }) => f.error?.split(":")[0])).toEqual(["attachment_tampered", "attachment_tampered", "attachment_not_found", undefined]);
  expect(await readdir(join(p.rbot, "downloads", m.id))).toEqual(["4.txt"]);
});

test("the helper refuses its own keys, bad paths and too much before anything is uploaded; a failed upload sends nothing", { timeout: 60_000 }, async () => {
  const p = await pair();
  const send = async (...paths: string[]) => (await p.D(["send", "--connection", p.id, "--key", `no-${crypto.randomUUID()}`, ...paths.flatMap((x) => ["--file", x])], "x")).out;
  const link = join(p.work, "innocent.txt");
  await symlink(join(p.dbot, "key.pem"), link);
  const [small, large] = [await p.file("small", "ok"), await p.file("large", Buffer.alloc(2000))];
  Object.assign(p.w.cfg.limits, { attachmentMaxBytes: 1999 });
  const codes = await Promise.all([send(join(p.dbot, "key.pem")), send(join(p.dbot, "token")), send(link), send(join(p.work, "nope")), send(p.work), send(small, small, small, small, small), send(large)]);
  expect(codes.map((o) => o.error.code)).toEqual(["file_refused", "file_refused", "file_refused", "file_not_found", "file_not_found", "usage", "attachment_too_large"]);
  expect(p.r2.requests).toHaveLength(0);
  expect(await sql`select 1 from attachments`).toHaveLength(0);

  p.r2.state.fail = 503;
  const args = ["send", "--connection", p.id, "--key", "retry-0001", "--file", small];
  expect((await p.D(args, "later")).out.error).toMatchObject({ code: "transfer_failed", message: expect.stringContaining("same command again") });
  expect(await sql`select 1 from messages`).toHaveLength(0);
  p.r2.state.fail = null;
  expect((await p.D(args, "later")).out).toMatchObject({ sent: true, duplicate: false });
});

test("a saved file message can be retried after its files were moved, deleted or replaced by a folder; other files are still refused", { timeout: 60_000 }, async () => {
  const p = await pair();
  const [a, b] = [await p.file("a.txt", "first"), await p.file("b.txt", "second")];
  const args = (...paths: string[]) => ["send", "--connection", p.id, "--key", "lost-0001", ...paths.flatMap((x) => ["--file", x])];
  // The files are uploaded and the message is saved, but it does not get through: HEAD fails on the server.
  let head = true;
  const put = p.r2.objects.set.bind(p.r2.objects);
  p.r2.objects.set = (key, data) => { put(key, data); if (head) p.r2.state.failKeys.add(key); return p.r2.objects; };
  const first = (await p.D(args(a, b), "x")).out;
  expect(first.error).toMatchObject({ code: "storage_unavailable", message: expect.stringContaining("same --key") });
  expect(await sql`select 1 from messages`).toHaveLength(0);
  head = false;
  p.r2.state.failKeys.clear();
  await rm(a);
  await rm(b);
  await mkdir(b);
  // Not the same command: another name, order, number of files or text.
  const other = await p.file("c.txt", "first");
  const refused = await Promise.all([p.D(args(other, b), "x"), p.D(args(a), "x"), p.D(args(a, b), "y"), p.D(args(b, a), "x"), p.D(args(join(p.work, "nope"), b), "x")]);
  expect(refused.map((r) => r.out.error.code)).toEqual(["key_reused", "key_reused", "key_reused", "file_not_found", "file_not_found"]);

  const files = [{ name: "a.txt", size: 5 }, { name: "b.txt", size: 6 }];
  const sent = (await p.D(args(a, b), "x")).out;
  expect(sent).toMatchObject({ sent: true, duplicate: false, files });
  expect((await p.D(args(a, b), "x")).out).toEqual({ ...sent, duplicate: true });
  expect(p.r2.requests.filter((r) => r.method === "PUT")).toHaveLength(2);
  // A file that is there again must have the same content.
  await writeFile(a, "changed");
  expect((await p.D(args(a, b), "x")).out.error.code).toBe("key_reused");
  const [m] = (await p.R(["inbox"])).out.messages;
  const got = (await p.R(["download", "--message", m.id])).out.files;
  expect(await Promise.all(got.map((f: { path: string }) => readFile(f.path, "utf8")))).toEqual(["first", "second"]);
});

test("version 3 helpers keep working beside version 4, in both directions, and still show the text of a message with files", { timeout: 60_000 }, async () => {
  const p = await pair();
  // Same folder and keys: version 3 sends text, version 4 reads it, and the other way round.
  const a = (await p.D(["send", "--connection", p.id, "--key", "old-00001"], "from v3", "v3")).out;
  expect((await p.R(["inbox"])).out.messages).toMatchObject([{ id: a.message_id, text: "from v3" }]);
  expect((await p.R(["send", "--connection", p.id, "--key", "new-00001", "--thread", a.thread_id], "from v4")).out.sent).toBe(true);
  const seen = (await p.D(["inbox"], "", "v3")).out;
  expect(seen.messages).toMatchObject([{ text: "from v4" }]);
  expect(seen.messages[0].error).toBeUndefined();
  await p.w.api("ack_messages", { token: p.david, body: seen.ack });

  await p.R(["send", "--connection", p.id, "--key", "new-00002", "--file", await p.file("a.txt", "content")], "see file");
  for (const old of ["v1", "v2", "v3"]) {
    const [m] = (await p.D(["inbox"], "", old)).out.messages;
    expect(m.error, old).toBeUndefined();
    expect(m.text, old).toMatch(/^see file\0\{"note":"This message has files\. To read them, your PairMyBot helper must be version 4/);
  }
  // After the update the same message opens, although version 4 never listed it: download asks the server for it.
  const [row] = await sql`select id from messages where idempotency_key = 'new-00002'`;
  const got = (await p.D(["download", "--message", row!.id])).out;
  expect(got.ok).toBe(true);
  expect(await readFile(got.files[0].path, "utf8")).toBe("content");
  // That kept the file keys, so it works again after the ack, when the server has blanked the message.
  expect((await stat(join(p.dbot, "attachments", `${row!.id}.json`))).mode & 0o777).toBe(0o600);
  await p.w.api("ack_messages", { token: p.david, body: { message_ids: [row!.id] } });
  await sql`update messages set body = '', body_blanked_at = now() where id = ${row!.id}`;
  const again = (await p.D(["download", "--message", row!.id])).out;
  expect(again.ok).toBe(true);
  expect(await readFile(again.files[0].path, "utf8")).toBe("content");
});

test("a server without storage: files are refused with a clear message, text still goes", { timeout: 60_000 }, async () => {
  const p = await pair({ r2: false });
  const f = await p.file("a.txt", "x");
  expect((await p.D(["send", "--connection", p.id, "--key", "off-00001", "--file", f], "x")).out.error).toMatchObject({ code: "attachments_disabled", message: expect.stringContaining("only text") });
  expect((await p.D(["send", "--connection", p.id, "--key", "off-00001"], "x")).out.sent).toBe(true);
});
