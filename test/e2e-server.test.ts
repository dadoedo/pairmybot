import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import * as helper from "../docs-site/agent/v1/pairmybot.mjs";
import { cleanup } from "../src/worker.js";
import { DAVID, DAVID_BOT, keyOf, rawKeys, RENE, RENE_BOT, sql, world } from "./harness.js";

const b64 = (b: Buffer) => b.toString("base64url");
const newKeys = () => helper.publicKeys(helper.generateIdentity());

test("set_key: both keys required and checked, idempotent, different keys need replace, and replacing closes every connection", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  const pending = (await w.request(david, "eva@example.net")).body.connection.id;
  const current = (await w.api("me", { token: david })).body.key;
  expect(current.fingerprint).toMatch(/^[0-9a-f]{32}$/);
  expect(Buffer.from(current.x25519, "base64url")).toHaveLength(32);
  expect(Buffer.from(current.mlkem768, "base64url")).toHaveLength(1184);

  const fields = async (body: object) => (await w.api("set_key", { token: david, body })).body.error?.fields;
  const fresh = newKeys();
  const highCoefficient = Buffer.from(fresh.mlkem768, "base64url");
  highCoefficient[0] = 0xff;
  highCoefficient[1]! |= 0x0f;
  // Downgrade attempts: the classical-only request of format 1, or a missing / malformed ML-KEM key.
  expect(await fields({ public_key: fresh.x25519 })).toEqual(expect.arrayContaining(["x25519", "mlkem768"]));
  expect(await fields({ x25519: fresh.x25519 })).toEqual(["mlkem768"]);
  expect(await fields({ mlkem768: fresh.mlkem768 })).toEqual(["x25519"]);
  expect(await fields({ x25519: fresh.x25519, mlkem768: null })).toEqual(["mlkem768"]);
  expect(await fields({ x25519: fresh.x25519, mlkem768: "" })).toEqual(["mlkem768"]);
  expect(await fields({ x25519: fresh.x25519, mlkem768: fresh.mlkem768.slice(1) })).toEqual(["mlkem768"]); // 1183 bytes
  expect(await fields({ x25519: fresh.x25519, mlkem768: b64(Buffer.alloc(1185)) })).toEqual(["mlkem768"]);
  expect(await fields({ x25519: fresh.x25519, mlkem768: b64(Buffer.alloc(1183)) })).toEqual(["mlkem768"]);
  expect(await fields({ x25519: fresh.x25519, mlkem768: `${fresh.mlkem768.slice(0, -1)}=` })).toEqual(["mlkem768"]);
  expect(await fields({ x25519: fresh.x25519, mlkem768: b64(highCoefficient) })).toEqual(["mlkem768"]); // FIPS 203 modulus check
  expect(await fields({ x25519: fresh.x25519, mlkem768: fresh.x25519 })).toEqual(["mlkem768"]);
  expect(await fields({ x25519: "not-a-key", mlkem768: fresh.mlkem768 })).toEqual(["x25519"]);
  expect(await fields({ x25519: b64(Buffer.alloc(32)), mlkem768: fresh.mlkem768 })).toEqual(["x25519"]);
  expect(await fields({ x25519: fresh.x25519, mlkem768: fresh.mlkem768, extra: 1 })).toEqual(["body"]);
  // Nothing was stored by any of these.
  expect((await w.api("me", { token: david })).body.key).toEqual(current);

  const same = { x25519: current.x25519, mlkem768: current.mlkem768 };
  expect((await w.api("set_key", { token: david, body: same })).body).toEqual({ key: current, replaced: false, closed_connections: 0 });
  // Changing only one half is a different key, too.
  expect((await w.api("set_key", { token: david, body: { ...same, mlkem768: fresh.mlkem768 } })).body.error.code).toBe("key_exists");
  expect((await w.api("set_key", { token: david, body: fresh })).body.error.code).toBe("key_exists");
  expect(await w.status(david, id)).toBe("active");
  const replaced = await w.api("set_key", { token: david, body: { ...fresh, replace: true } });
  expect(replaced.body).toMatchObject({ replaced: true, closed_connections: 2, key: fresh });
  expect(await w.status(david, id)).toBe("revoked");
  expect(await w.status(david, pending)).toBe("cancelled");
  expect(await w.status(rene, id)).toBe("revoked");
  // The closed connection keeps the keys it had.
  const [row] = await sql`select requester_x25519_public_key as x, requester_mlkem768_public_key as m from connections where id = ${id}`;
  expect(row).toEqual({ x: current.x25519, m: current.mlkem768 });
});

test("the database refuses half a hybrid key, on bots and on active connections", async () => {
  const w = await world();
  const { david, id } = await w.connected();
  await expect(sql`update bots set mlkem768_public_key = null where agent_email = ${DAVID_BOT}`).rejects.toThrow("check");
  await expect(sql`update bots set x25519_public_key = null where agent_email = ${DAVID_BOT}`).rejects.toThrow("check");
  await expect(sql`update bots set mlkem768_public_key = 'short' where agent_email = ${DAVID_BOT}`).rejects.toThrow("check");
  expect((await w.api("me", { token: david })).body.key).not.toBeNull();
  await expect(sql`insert into connections (requester_bot_id, requester_account_id, target_email, purpose, pairing_phrase, status, expires_at,
      requester_x25519_public_key, target_x25519_public_key)
    select requester_bot_id, requester_account_id, 'x@example.net', purpose, pairing_phrase, 'active', expires_at,
      requester_x25519_public_key, target_x25519_public_key from connections where id = ${id}`).rejects.toThrow("check");
});

test("activation copies both keys onto the connection; they are frozen there and reported per side", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  const [d, r] = [(await w.api("me", { token: david })).body.key, (await w.api("me", { token: rene })).body.key];
  const view = async (token: string) => (await w.api("list_connections", { token })).body.connections.find((c: { id: string }) => c.id === id);
  expect((await view(david)).keys).toEqual({ own: d, peer: r });
  expect((await view(rene)).keys).toEqual({ own: r, peer: d });
  expect(d).toEqual({ ...helper.publicKeys(keyOf(david)!), fingerprint: keyOf(david)!.fingerprint });
  for (const column of ["requester_x25519_public_key", "requester_mlkem768_public_key", "target_x25519_public_key", "target_mlkem768_public_key"]) {
    const value = column.includes("x25519") ? newKeys().x25519 : newKeys().mlkem768;
    await expect(sql`update connections set ${sql(column)} = ${value} where id = ${id}`, column).rejects.toThrow("immutable");
    await expect(sql`update connections set ${sql(column)} = null where id = ${id}`, column).rejects.toThrow("immutable");
  }
  // Pending connections carry no keys.
  const pending = (await w.request(david, "eva@example.net")).body.connection;
  expect(pending.keys).toBeNull();
});

test("bots without keys cannot request, claim or be picked, and are told to run the helper's init", async () => {
  const w = await world();
  const keyless = await w.register(DAVID_BOT, DAVID, "assistant", { key: false });
  // A classical-only or wrong-length upload is refused and leaves the bot without keys, so it still cannot pair.
  const half = newKeys();
  expect((await w.api("set_key", { token: keyless, body: { x25519: half.x25519 } })).body.error.fields).toEqual(["mlkem768"]);
  expect((await w.api("set_key", { token: keyless, body: { x25519: half.x25519, mlkem768: half.mlkem768.slice(0, 1578) } })).body.error.fields).toEqual(["mlkem768"]);
  expect((await w.api("me", { token: keyless })).body.key).toBeNull();
  const refused = await w.request(keyless, RENE);
  expect(refused.body.error.code).toBe("key_required");
  expect(refused.body.error.message).toContain("init");
  expect(w.mailsTo(DAVID)).toHaveLength(0);

  // René has a confirmed bot that has not finished its setup.
  const reneOld = await w.register(RENE_BOT, RENE, "helper", { key: false });
  const max = await w.register("max@agents.example", "max@example.net");
  await w.request(max, RENE);
  await w.page(w.link("max@example.net"), { action: "approve" });
  const viaCode = w.claimCode((await w.page(w.link(RENE), { action: "approve", bot: "new" })).text);
  expect((await w.api("claim_invite", { token: reneOld, body: { code: viaCode } })).body.error.code).toBe("key_required");
  expect((await w.api("set_key", { token: reneOld, body: { x25519: half.x25519, mlkem768: b64(Buffer.alloc(1184 + 3)) } })).status).toBe(400);
  expect((await w.api("claim_invite", { token: reneOld, body: { code: viaCode } })).body.error.code).toBe("key_required");
  await w.setKey(reneOld);
  expect((await w.api("claim_invite", { token: reneOld, body: { code: viaCode } })).body.connection.status).toBe("active");
  expect((await w.api("me", { token: reneOld })).body.bot.owner_verified).toBe(true);

  // Now confirmed: a second, keyless bot of René's is listed as not ready and cannot be picked.
  const reneNew = await w.register("rene+2@agents.example", RENE, "second", { key: false });
  await sql`update bots set owner_confirmed_at = now() where agent_email = 'rene+2@agents.example'`;
  const eva = await w.register("eva@agents.example", "eva@example.net");
  await w.request(eva, RENE);
  await w.page(w.link("eva@example.net"), { action: "approve" });
  const page = await w.page(w.link(RENE));
  expect(page.text).toContain("Not listed because their PairMyBot setup is not finished: second");
  expect(page.text).not.toContain("rene+2@agents.example");
  const [second] = await sql`select id from bots where agent_email = 'rene+2@agents.example'`;
  expect((await w.page(w.link(RENE), { action: "approve", bot: second!.id })).status).toBe(400);
  expect((await w.api("list_connections", { token: reneNew, query: { status: "active" } })).body.connections).toHaveLength(0);
});

test("the server stores only envelopes that match the connection, sender, recipient, key and thread", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  const send = (envelope: string, key: string, extra: object = {}) =>
    w.api("send_message", { token: david, body: { connection_id: id, envelope, idempotency_key: key, ...extra } });

  expect((await send("Hello Rene, plain text", "plain-0001")).body.error.code).toBe("invalid_envelope");
  expect((await send(JSON.stringify({ text: "hi" }), "plain-0002")).body.error.code).toBe("invalid_envelope");

  const good = await w.envelope(david, id, "hi", { idempotency_key: "good-0001" });
  const e0 = (x: { envelope: string }) => JSON.parse(x.envelope);
  expect((await send(good.envelope, "other-key-1")).body.error.code).toBe("invalid_envelope"); // key not bound
  const thread = (await send(good.envelope, good.key)).body.thread_id;
  const inThread = await w.envelope(david, id, "reply", { idempotency_key: "good-0002", thread_id: thread });
  expect((await send(inThread.envelope, inThread.key)).body.error.code).toBe("invalid_envelope"); // thread not bound
  expect((await send(inThread.envelope, inThread.key, { thread_id: thread })).status).toBe(200);

  // Encrypted for the wrong recipient, or by keys that are not on this connection.
  const stranger = helper.generateIdentity();
  const reneKeys = rawKeys((await w.api("me", { token: rene })).body.key);
  const wrongTo = helper.seal({ identity: keyOf(david)!, peer: stranger, conn: id, key: "wrong-0001", thread: "new", text: "x" });
  const wrongFrom = helper.seal({ identity: stranger, peer: reneKeys, conn: id, key: "wrong-0002", thread: "new", text: "x" });
  const otherConn = helper.seal({ identity: keyOf(david)!, peer: reneKeys, conn: crypto.randomUUID(), key: "wrong-0003", thread: "new", text: "x" });
  // Rene's X25519 key with someone else's ML-KEM key: a different fingerprint, so a different recipient.
  const halfKey = helper.seal({ identity: keyOf(david)!, peer: { x25519: reneKeys.x25519, mlkem768: stranger.mlkem768 }, conn: id, key: "wrong-0004", thread: "new", text: "x" });
  for (const [env, key] of [[wrongTo, "wrong-0001"], [wrongFrom, "wrong-0002"], [otherConn, "wrong-0003"], [halfKey, "wrong-0004"]] as const) {
    expect((await send(env, key)).body.error.code, key).toBe("invalid_envelope");
  }

  // Downgrade: a format 1 envelope (classical X25519 only, with a salt instead of epk and kem_ct) is refused.
  const v1 = JSON.stringify({ v: 1, conn: id, from: e0(good).from, to: e0(good).to, key: "v1-00001", ts: e0(good).ts, thread: "new",
    salt: b64(randomBytes(32)), iv: e0(good).iv, ct: e0(good).ct, tag: e0(good).tag });
  expect((await send(v1, "v1-00001")).body.error.code).toBe("invalid_envelope");
  const wrongAlg = helper.serializeEnvelope({ ...e0(good), key: "alg-0001", alg: "X25519-HKDF-SHA256-A256CBC-HS512" });
  expect((await send(wrongAlg, "alg-0001")).body.error.code).toBe("invalid_envelope");

  // Too large: a well-formed envelope over the 28 KiB limit. The request body limit still applies above that.
  const e = JSON.parse(good.envelope);
  const huge = helper.serializeEnvelope({ ...e, key: "huge-0001", ct: b64(randomBytes(21_504)) });
  expect((await send(huge, "huge-0001")).body.error.code).toBe("message_too_large");
  expect((await send("x".repeat(200_000), "huge-0002")).body.error.code).toBe("payload_too_large");
  expect(await sql`select count(*)::int as n from messages`).toEqual([{ n: 2 }]);
});

test("bodies are blanked 24 hours after the ack, rows stay; a retry of a blanked message is still a duplicate", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  const read = await w.envelope(david, id, "read soon", { idempotency_key: "blank-0001" });
  const sent = await w.sendEnvelope(david, id, read.envelope, read.key);
  const unread = (await w.send(david, id, "never read")).body.message_id;
  await w.api("ack_messages", { token: rene, body: { message_ids: [sent.body.message_id] } });

  const hour = 3600_000;
  await cleanup(w.ctx, new Date(Date.now() + 23 * hour));
  expect((await w.api("get_message", { token: rene, query: { message_id: sent.body.message_id } })).body.message.envelope).toBe(read.envelope);

  await cleanup(w.ctx, new Date(Date.now() + 25 * hour));
  const rows = await sql`select id, body, body_blanked_at is not null as blanked from messages order by seq`;
  expect(rows).toEqual([{ id: sent.body.message_id, body: "", blanked: true }, { id: unread, body: expect.stringContaining('"v":2,"alg":"X25519-MLKEM768-HKDF-SHA256-A256CBC-HS512"'), blanked: false }]);
  expect((await w.api("get_message", { token: rene, query: { message_id: sent.body.message_id } })).body.message.envelope).toBeNull();

  // The helper resends the same bytes after a crash: recognised by hash, not a conflict.
  expect((await w.sendEnvelope(david, id, read.envelope, read.key)).body).toEqual({ message_id: sent.body.message_id, thread_id: sent.body.thread_id, duplicate: true });
  expect((await w.send(david, id, "something else", { idempotency_key: read.key })).body.error.code).toBe("idempotency_conflict");
  // The blanked row still counts towards the rate limits.
  expect(await sql`select count(*)::int as n from messages where connection_id = ${id}`).toEqual([{ n: 2 }]);
});

test("set_key replace racing with activation never deadlocks and never leaves an active connection with the old key", { timeout: 60_000 }, async () => {
  const w = await world({ invitesPerOwnerPerDay: 50, invitesPerRecipientPerDay: 50 });
  const david = await w.register(DAVID_BOT, DAVID);
  await w.register(RENE_BOT, RENE, "helper");
  await sql`update bots set owner_confirmed_at = now() where agent_email = ${RENE_BOT}`;
  const [reneBot] = await sql`select id from bots where agent_email = ${RENE_BOT}`;
  for (let i = 0; i < 8; i++) {
    const id = (await w.request(david, RENE)).body.connection.id as string;
    await w.page(w.link(DAVID), { action: "approve" });
    const fresh = newKeys();
    // David's bot replaces its keys while René approves: the approval locks the connection, then the bots.
    const [approved, replaced] = await Promise.all([
      w.page(w.link(RENE), { action: "approve", bot: reneBot!.id }),
      w.api("set_key", { token: david, body: { ...fresh, replace: true } }),
    ]);
    expect([approved.status, replaced.status], `round ${i}`).toEqual([200, 200]);
    const [c] = await sql`select status, requester_x25519_public_key as x, requester_mlkem768_public_key as m from connections where id = ${id}`;
    // Whichever ran first, the replacement closes the connection: it never stays active on the old keys.
    expect(["revoked", "cancelled"], `round ${i}`).toContain(c!.status);
    expect(c!.x === null || (c!.x !== fresh.x25519 && c!.m !== fresh.mlkem768)).toBe(true);
  }
});
