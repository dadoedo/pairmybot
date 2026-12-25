import { readFile } from "node:fs/promises";
import { afterEach, expect, test, vi } from "vitest";
import * as helper from "../docs-site/agent/v4/pairmybot.mjs";
import { cleanupAttachments } from "../src/attachments.js";
import { loadConfig, type Limits } from "../src/config.js";
import { presignUrl } from "../src/r2.js";
import { cleanup } from "../src/worker.js";
import { BASE, sql, world } from "./harness.js";
import { mockR2 } from "./mock-r2.js";

type World = Awaited<ReturnType<typeof world>>;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function setup(limits: Partial<Limits> = {}) {
  const r2 = await mockR2();
  cleanups.push(r2.close);
  const w = await world(limits, r2.env);
  return { r2, w, ...(await w.connected()) };
}
const presign = (w: World, token: string, connection_id: string, ciphertext_bytes: number) =>
  w.api("attachments/presign", { token, body: { connection_id, ciphertext_bytes } });
const put = (url: string, body: Buffer) => fetch(url, { method: "PUT", body: new Uint8Array(body) });
async function upload(w: World, token: string, connection: string, body: Buffer): Promise<string> {
  const slot = await presign(w, token, connection, body.length);
  expect(slot.status).toBe(200);
  expect((await put(slot.body.upload_url, body)).status).toBe(200);
  return slot.body.attachment_id;
}
let n = 0;
async function sendWith(w: World, token: string, connection_id: string, attachment_ids: string[], key = `att-key-${++n}`) {
  const { envelope } = await w.envelope(token, connection_id, "with files", { idempotency_key: key });
  const body = { connection_id, envelope, idempotency_key: key, attachment_ids };
  return { body, res: await w.api("send_message", { token, body }) };
}
const download = (w: World, token: string, id: string) => w.api(`attachments/${id}/download`, { token });
const row = async (id: string) => (await sql`select * from attachments where id = ${id}`)[0]!;
const code = (r: { body: any }) => r.body.error?.code;

test("presigned URLs match the example in the AWS Signature Version 4 documentation", () => {
  expect(presignUrl({
    method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", region: "us-east-1", expiresSeconds: 86400,
    accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", now: new Date("2013-05-24T00:00:00Z"),
  })).toBe("https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request"
    + "&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
});

test("presign, PUT, send, download: ciphertext moves only between client and storage, and both bots may fetch it", async () => {
  const { r2, w, david, rene, id } = await setup();
  const file = helper.encryptFile(Buffer.from("a picture"));
  const slot = await presign(w, david, id, file.ciphertext.length);
  expect(slot.body.required_headers).toEqual({ "content-length": "25" });
  const url = new URL(slot.body.upload_url);
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;host");
  expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
  // The link is good for exactly the announced size.
  expect((await put(slot.body.upload_url, Buffer.alloc(24))).status).toBe(403);
  expect((await put(slot.body.upload_url, Buffer.alloc(26))).status).toBe(403);
  // Not uploaded yet: it cannot be sent, and nobody can download a pending file.
  const att = slot.body.attachment_id as string;
  const early = await sendWith(w, david, id, [att]);
  expect([early.res.status, code(early.res)]).toEqual([409, "attachment_not_ready"]);
  expect(code(await download(w, rene, att))).toBe("attachment_not_found");
  expect((await put(slot.body.upload_url, file.ciphertext)).status).toBe(200);
  expect(code(await download(w, david, att))).toBe("attachment_not_found");

  const { body, res } = await sendWith(w, david, id, [att]);
  expect(res.body).toMatchObject({ duplicate: false });
  const stored = await row(att);
  expect(stored).toMatchObject({ status: "attached", message_id: res.body.message_id });
  expect(Math.round((stored.expires_at - stored.attached_at) / 3600_000)).toBe(72);
  // A retry of the same message is a duplicate, although its file is no longer pending; also when storage is down.
  r2.state.fail = 503;
  expect((await w.api("send_message", { token: david, body })).body).toEqual({ ...res.body, duplicate: true });
  r2.state.fail = null;
  // A file is used once.
  expect(code((await sendWith(w, david, id, [att])).res)).toBe("attachment_not_ready");

  for (const token of [rene, david]) {
    const link = await download(w, token, att);
    expect(link.body.ciphertext_bytes).toBe(25);
    const got = Buffer.from(await (await fetch(link.body.download_url)).arrayBuffer());
    expect(helper.decryptFile(got, file).toString()).toBe("a picture");
    // The link reads; it cannot write.
    expect((await put(link.body.download_url, Buffer.alloc(25))).status).toBe(403);
  }
  // The server itself only ever asked for the size.
  expect(new Set(r2.requests.filter((r) => r.status === 200).map((r) => r.method))).toEqual(new Set(["PUT", "HEAD", "GET"]));
  for (const r of r2.requests) expect(r.headers.authorization).toBeUndefined();
  // Nothing about the file but its size is in the database.
  const dump = JSON.stringify(await sql`select * from attachments`);
  for (const secret of [file.key, file.nonce, file.sha256]) expect(dump).not.toContain(secret);
});

test("other bots, other connections and other senders are refused, at every step", async () => {
  const { w, david, rene, id } = await setup();
  const eve = await w.register("eve@agents.example", "eve@example.net");
  expect(code(await presign(w, eve, id, 100))).toBe("connection_not_found");
  expect((await w.api("attachments/presign", { body: { connection_id: id, ciphertext_bytes: 100 } })).status).toBe(401);
  const pending = (await w.request(david, "eva@example.net")).body.connection.id;
  expect(code(await presign(w, david, pending, 100))).toBe("connection_not_active");

  const att = await upload(w, david, id, Buffer.alloc(100));
  // René is on the connection, but did not upload it.
  expect(code((await sendWith(w, rene, id, [att])).res)).toBe("attachment_not_ready");
  expect(code((await sendWith(w, david, id, [crypto.randomUUID()])).res)).toBe("attachment_not_ready");
  // David's upload for another connection cannot be sent here.
  await sql`update attachments set connection_id = ${pending} where id = ${att}`;
  expect(code((await sendWith(w, david, id, [att])).res)).toBe("attachment_not_ready");
  await sql`update attachments set connection_id = ${id} where id = ${att}`;
  expect((await sendWith(w, david, id, [att])).res.status).toBe(200);

  expect([(await download(w, eve, att)).status, code(await download(w, eve, att))]).toEqual([404, "attachment_not_found"]);
  expect((await w.api(`attachments/${att}/download`)).status).toBe(401);
  expect((await download(w, david, "not-a-uuid")).body.error.fields).toEqual(["id"]);
  await w.api("revoke_connection", { token: rene, body: { connection_id: id } });
  expect(code(await download(w, rene, att))).toBe("connection_not_active");
});

test("binding is all or nothing: size mismatch, duplicates, too many, expired, and storage that does not answer", async () => {
  const { r2, w, david, id } = await setup({ attachmentMaxPerMessage: 2, attachmentMaxMessageBytes: 150 });
  const [a, b, c] = [await upload(w, david, id, Buffer.alloc(100, 1)), await upload(w, david, id, Buffer.alloc(60, 2)), await upload(w, david, id, Buffer.alloc(90, 3))];
  const send = async (ids: string[]) => (await sendWith(w, david, id, ids)).res;
  expect((await send([a, a])).body.error.fields).toEqual(["attachment_ids"]);
  expect((await send([a, b, c])).body.error.fields).toEqual(["attachment_ids"]);
  expect((await send(Array.from({ length: 5 }, () => crypto.randomUUID()))).body.error.fields).toEqual(["attachment_ids"]);
  expect([(await send([a, c])).status, code(await send([a, c]))]).toEqual([413, "attachment_too_large"]); // 84 + 74 > 150
  r2.objects.set(`attachments/${b}`, Buffer.alloc(61));
  expect(code(await send([a, b]))).toBe("attachment_not_ready");
  r2.objects.set(`attachments/${b}`, Buffer.alloc(60));

  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  r2.state.fail = 500;
  expect([(await send([a, b])).status, code(await send([a, b]))]).toEqual([503, "storage_unavailable"]);
  r2.state.fail = null;
  expect(JSON.stringify(log.mock.calls)).not.toContain("X-Amz");
  log.mockRestore();
  expect(await sql`select 1 from messages`).toHaveLength(0);
  expect((await row(a)).status).toBe("pending");

  // Two different messages race for the same file: exactly one gets it, and the other is not stored.
  const race = await Promise.all([send([a]), send([a])]);
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await sql`select 1 from messages`).toHaveLength(1);

  await sql`update attachments set expires_at = now() where id = ${b}`;
  expect(code(await send([b]))).toBe("attachment_not_ready");
  await sql`update attachments set expires_at = now() where id = ${a}`;
  expect(code(await download(w, david, a))).toBe("attachment_not_found");
});

test("size, hourly, daily and global limits; both directions of a connection count together", async () => {
  const { w, david, rene, id } = await setup();
  const { limits } = w.cfg;
  const reset = () => sql`delete from attachments`;
  const refused = async (token: string, bytes: number) => {
    const r = await presign(w, token, id, bytes);
    return [r.status, code(r), r.body.error?.retry_after_seconds];
  };
  // The defaults of the design.
  expect(limits).toMatchObject({
    attachmentMaxBytes: 26214400, attachmentMaxPerMessage: 4, attachmentMaxMessageBytes: 52428800, attachmentsPerConnectionPerHour: 20,
    attachmentBytesPerConnectionPerDay: 104857600, attachmentBytesPerBotPerDay: 262144000, attachmentGlobalMaxBytes: 10200547328,
    attachmentRetentionHours: 72, attachmentUnattachedTtlSeconds: 3600,
  });
  expect((await presign(w, david, id, 26214400 + 16)).status).toBe(200);
  expect(await refused(david, 26214400 + 17)).toEqual([413, "attachment_too_large", undefined]);
  for (const bad of [0, 15, 16.5, -1]) expect((await presign(w, david, id, bad)).body.error.fields).toEqual(["ciphertext_bytes"]);

  await reset();
  Object.assign(limits, { attachmentsPerConnectionPerHour: 3 });
  // In parallel, so the reservation has to be atomic.
  const five = await Promise.all([david, rene, david, rene, david].map((t) => presign(w, t, id, 100)));
  expect(five.filter((r) => r.status === 200)).toHaveLength(3);
  expect(await refused(rene, 100)).toEqual([429, "attachment_limit_reached", 3600]);
  await sql`update attachments set created_at = now() - interval '61 minutes'`;
  expect((await presign(w, david, id, 100)).status).toBe(200);

  await reset();
  Object.assign(limits, { attachmentsPerConnectionPerHour: 100, attachmentBytesPerConnectionPerDay: 1000 });
  expect((await presign(w, david, id, 600)).status).toBe(200);
  expect((await presign(w, rene, id, 400)).status).toBe(200);
  expect(await refused(david, 16)).toEqual([429, "attachment_limit_reached", 86400]);
  // Deleting a file does not give the allowance back; a day later it is back.
  await sql`update attachments set status = 'deleted'`;
  expect(await refused(david, 16)).toEqual([429, "attachment_limit_reached", 86400]);
  await sql`update attachments set created_at = now() - interval '25 hours'`;
  expect((await presign(w, david, id, 1000)).status).toBe(200);

  await reset();
  Object.assign(limits, { attachmentBytesPerConnectionPerDay: 10_000, attachmentBytesPerBotPerDay: 1000 });
  expect((await presign(w, david, id, 1000)).status).toBe(200);
  expect(await refused(david, 16)).toEqual([429, "attachment_limit_reached", 86400]);
  expect((await presign(w, rene, id, 1000)).status).toBe(200); // per sender

  Object.assign(limits, { attachmentBytesPerBotPerDay: 10_000, attachmentGlobalMaxBytes: 2500 });
  expect(await refused(david, 501)).toEqual([507, "attachment_storage_full", 3600]);
  expect((await presign(w, david, id, 500)).status).toBe(200);
  await sql`update attachments set status = 'deleted'`;
  expect((await presign(w, david, id, 501)).status).toBe(200);
});

test("cleanup deletes expired files from storage first, retries failures, and prunes old rows; message retention keeps working", async () => {
  const { r2, w, david, id } = await setup({ attachmentsPerConnectionPerHour: 100 });
  const [sent, orphan, fresh] = [await upload(w, david, id, Buffer.alloc(20)), await upload(w, david, id, Buffer.alloc(20)), await upload(w, david, id, Buffer.alloc(20))];
  const message = (await sendWith(w, david, id, [sent])).res.body.message_id;
  await cleanup(w.ctx);
  expect(r2.objects.size).toBe(3);
  await sql`update attachments set expires_at = now() - interval '1 second' where id in ${sql([sent, orphan])}`;

  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  r2.state.fail = 500;
  await cleanup(w.ctx);
  r2.state.fail = null;
  expect(log).toHaveBeenCalled();
  log.mockRestore();
  expect([(await row(sent)).status, (await row(orphan)).status]).toEqual(["attached", "pending"]);

  await cleanup(w.ctx);
  expect([...r2.objects.keys()]).toEqual([`attachments/${fresh}`]);
  expect([(await row(sent)).status, (await row(orphan)).status, (await row(fresh)).status]).toEqual(["deleted", "deleted", "pending"]);

  // The message row goes before the attachment row does.
  await sql`update messages set created_at = now() - interval '31 days' where id = ${message}`;
  await cleanup(w.ctx);
  expect(await sql`select 1 from messages`).toHaveLength(0);
  expect(await row(sent)).toMatchObject({ status: "deleted", message_id: null });
  await sql`update attachments set created_at = now() - interval '49 hours' where id = ${sent}`;
  await cleanup(w.ctx);
  expect((await sql`select id from attachments order by created_at`).map((r) => r.id)).toEqual([orphan, fresh]);

  // More than one batch; an object the bucket's lifecycle rule already removed is no problem.
  for (let i = 0; i < 25; i++) await presign(w, david, id, 20);
  await sql`update attachments set expires_at = now()`;
  await cleanupAttachments(w.ctx);
  expect(await sql`select 1 from attachments where status <> 'deleted'`).toHaveLength(0);
});

test("cleanup: files that keep failing do not hold back later ones, and are tried again on the next run", async () => {
  const { r2, w, david, id } = await setup({ attachmentsPerConnectionPerHour: 100 });
  const ids: string[] = [];
  for (let i = 0; i < 45; i++) ids.push((await presign(w, david, id, 20)).body.attachment_id);
  // The oldest 21 fail: more than a whole batch.
  const stuck = ids.slice(0, 21);
  for (const [i, x] of ids.entries()) {
    r2.objects.set(`attachments/${x}`, Buffer.alloc(20));
    await sql`update attachments set expires_at = now() - make_interval(mins => ${100 - i}) where id = ${x}`;
  }
  for (const x of stuck) r2.state.failKeys.add(`attachments/${x}`);
  const spies = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "log").mockImplementation(() => {})];
  await cleanupAttachments(w.ctx);
  expect(spies.map((s) => s.mock.calls.length)).toEqual([1, 1]);
  expect(spies[1]!.mock.calls[0]![0]).toContain('"expired":45,"failed":21');
  spies.forEach((s) => s.mockRestore());
  const live = async () => (await sql`select id from attachments where status <> 'deleted' order by expires_at`).map((r) => r.id);
  expect(await live()).toEqual(stuck);
  expect(r2.requests.filter((r) => r.method === "DELETE")).toHaveLength(45);
  r2.state.failKeys.clear();
  await cleanupAttachments(w.ctx);
  expect(await live()).toEqual([]);
  expect(r2.objects.size).toBe(0);
});

test("a retry of a stored message with files is still a duplicate after storage was turned off", async () => {
  const { w, david, id } = await setup();
  const { body, res } = await sendWith(w, david, id, [await upload(w, david, id, Buffer.alloc(100))]);
  expect(res.status).toBe(200);
  const off = await world(); // the same database, without R2_*
  expect(off.ctx.r2).toBeNull();
  const retry = await off.api("send_message", { token: david, body });
  expect([retry.status, retry.body]).toEqual([200, { ...res.body, duplicate: true }]);
  expect(code((await sendWith(off, david, id, body.attachment_ids)).res)).toBe("attachments_disabled");
});

test("without R2 settings the server runs as before: text works, attachment endpoints answer 501", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  expect((await w.api("me", { token: david })).body.attachments).toBeNull();
  for (const r of [await presign(w, david, id, 100), await download(w, david, crypto.randomUUID()), (await sendWith(w, david, id, [crypto.randomUUID()])).res]) {
    expect([r.status, code(r)]).toEqual([501, "attachments_disabled"]);
  }
  expect((await w.send(david, id, "just text")).status).toBe(200);
  expect((await sendWith(w, david, id, [])).res.status).toBe(200);
  expect((await w.api("list_inbox", { token: rene })).body.messages).toHaveLength(2);
  await cleanup(w.ctx);
});

test("R2 configuration is all or nothing, with a default endpoint and bounded limits", async () => {
  const env = { PUBLIC_BASE_URL: BASE, DATABASE_URL: "x", ENCRYPTION_KEY: Buffer.alloc(32).toString("base64") };
  const r2 = { R2_ACCOUNT_ID: "abc", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s" };
  expect(loadConfig(env).r2).toBeNull();
  expect(loadConfig({ ...env, R2_ACCOUNT_ID: "", R2_BUCKET: "", R2_ACCESS_KEY_ID: "", R2_SECRET_ACCESS_KEY: "" }).r2).toBeNull();
  expect(loadConfig({ ...env, ...r2 }).r2).toEqual({ endpoint: "https://abc.r2.cloudflarestorage.com", bucket: "b", accessKeyId: "k", secretAccessKey: "s" });
  for (const name of Object.keys(r2)) expect(() => loadConfig({ ...env, ...r2, [name]: "" }), name).toThrow(name);
  expect(() => loadConfig({ ...env, ...r2, R2_ENDPOINT: "http://127.0.0.1:9000", NODE_ENV: "production" })).toThrow("https");
  expect(() => loadConfig({ ...env, ...r2, R2_ENDPOINT: "https://x.example/path" })).toThrow("origin");
  expect(() => loadConfig({ ...env, ATTACHMENT_RETENTION_HOURS: "169" })).toThrow("at most 168");
  expect(() => loadConfig({ ...env, ATTACHMENT_MAX_PER_MESSAGE: "5" })).toThrow("at most 4");
  // A short reservation shortens the upload link too, so nothing can arrive after its cleanup.
  const { w, david, id } = await setup({ attachmentUnattachedTtlSeconds: 60 });
  expect(new URL((await presign(w, david, id, 100)).body.upload_url).searchParams.get("X-Amz-Expires")).toBe("60");
});

test("the attachments migration can run again and has no column for file contents or metadata", async () => {
  const text = await readFile(new URL("../migrations/003_attachments.sql", import.meta.url), "utf8");
  await sql.unsafe(text);
  const columns = (await sql`select column_name as c from information_schema.columns where table_name = 'attachments'`).map((r) => r.c).sort();
  expect(columns).toEqual(["attached_at", "ciphertext_bytes", "connection_id", "created_at", "deleted_at", "expires_at", "id", "message_id", "sender_bot_id", "status"]);
});
