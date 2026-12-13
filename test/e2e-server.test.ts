import { randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import * as helper from "../docs-site/agent/v1/pairmybot.mjs";
import { cleanup } from "../src/worker.js";
import { DAVID, DAVID_BOT, keyOf, RENE, RENE_BOT, sql, world } from "./harness.js";

const b64 = (b: Buffer) => b.toString("base64url");
const newKey = () => b64(helper.rawPublicKey(helper.generatePrivateKey()));

test("set_key: only valid keys, idempotent, a different key needs replace, and replacing closes every connection", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  const pending = (await w.request(david, "eva@example.net")).body.connection.id;
  const current = (await w.api("me", { token: david })).body.key;
  expect(current.fingerprint).toMatch(/^[0-9a-f]{32}$/);

  expect((await w.api("set_key", { token: david, body: { public_key: "not-a-key" } })).body.error.fields).toEqual(["public_key"]);
  expect((await w.api("set_key", { token: david, body: { public_key: b64(Buffer.alloc(32)) } })).body.error.fields).toEqual(["public_key"]);
  expect((await w.api("set_key", { token: david, body: { public_key: current.public_key } })).body).toEqual({ key: current, replaced: false, closed_connections: 0 });

  const replacement = newKey();
  expect((await w.api("set_key", { token: david, body: { public_key: replacement } })).body.error.code).toBe("key_exists");
  expect(await w.status(david, id)).toBe("active");
  const replaced = await w.api("set_key", { token: david, body: { public_key: replacement, replace: true } });
  expect(replaced.body).toMatchObject({ replaced: true, closed_connections: 2, key: { public_key: replacement } });
  expect(await w.status(david, id)).toBe("revoked");
  expect(await w.status(david, pending)).toBe("cancelled");
  expect(await w.status(rene, id)).toBe("revoked");
  // The closed connection keeps the keys it had.
  const [row] = await sql`select requester_public_key from connections where id = ${id}`;
  expect(row!.requester_public_key).toBe(current.public_key);
});

test("activation copies both keys onto the connection; they are frozen there and reported per side", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  const [d, r] = [(await w.api("me", { token: david })).body.key, (await w.api("me", { token: rene })).body.key];
  const view = async (token: string) => (await w.api("list_connections", { token })).body.connections.find((c: { id: string }) => c.id === id);
  expect((await view(david)).keys).toEqual({ own: d, peer: r });
  expect((await view(rene)).keys).toEqual({ own: r, peer: d });
  expect(d.public_key).toBe(b64(helper.rawPublicKey(keyOf(david)!)));
  await expect(sql`update connections set target_public_key = ${newKey()} where id = ${id}`).rejects.toThrow("immutable");
  await expect(sql`update connections set requester_public_key = null where id = ${id}`).rejects.toThrow("immutable");
  // Pending connections carry no keys.
  const pending = (await w.request(david, "eva@example.net")).body.connection;
  expect(pending.keys).toBeNull();
});

test("bots without a key cannot request, claim or be picked, and are told to run the helper's init", async () => {
  const w = await world();
  const keyless = await w.register(DAVID_BOT, DAVID, "assistant", { key: false });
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
  expect((await send(good.envelope, "other-key-1")).body.error.code).toBe("invalid_envelope"); // key not bound
  const thread = (await send(good.envelope, good.key)).body.thread_id;
  const inThread = await w.envelope(david, id, "reply", { idempotency_key: "good-0002", thread_id: thread });
  expect((await send(inThread.envelope, inThread.key)).body.error.code).toBe("invalid_envelope"); // thread not bound
  expect((await send(inThread.envelope, inThread.key, { thread_id: thread })).status).toBe(200);

  // Encrypted for the wrong recipient, or by a key that is not on this connection.
  const stranger = helper.generatePrivateKey();
  const wrongTo = helper.seal({ privateKey: keyOf(david)!, peerPublicKey: helper.rawPublicKey(stranger), conn: id, key: "wrong-0001", thread: "new", text: "x" });
  const wrongFrom = helper.seal({ privateKey: stranger, peerPublicKey: helper.rawPublicKey(keyOf(rene)!), conn: id, key: "wrong-0002", thread: "new", text: "x" });
  const otherConn = helper.seal({ privateKey: keyOf(david)!, peerPublicKey: helper.rawPublicKey(keyOf(rene)!), conn: crypto.randomUUID(), key: "wrong-0003", thread: "new", text: "x" });
  for (const [env, key] of [[wrongTo, "wrong-0001"], [wrongFrom, "wrong-0002"], [otherConn, "wrong-0003"]] as const) {
    expect((await send(env, key)).body.error.code, key).toBe("invalid_envelope");
  }

  // Too large: a well-formed envelope over the 24 KiB limit. The request body limit still applies above that.
  const e = JSON.parse(good.envelope);
  const huge = helper.serializeEnvelope({ ...e, key: "huge-0001", ct: b64(randomBytes(18_432)) });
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
  expect(rows).toEqual([{ id: sent.body.message_id, body: "", blanked: true }, { id: unread, body: expect.stringContaining('"v":1'), blanked: false }]);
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
    const fresh = newKey();
    // David's bot replaces its key while René approves: the approval locks the connection, then the bots.
    const [approved, replaced] = await Promise.all([
      w.page(w.link(RENE), { action: "approve", bot: reneBot!.id }),
      w.api("set_key", { token: david, body: { public_key: fresh, replace: true } }),
    ]);
    expect([approved.status, replaced.status], `round ${i}`).toEqual([200, 200]);
    const [c] = await sql`select status, requester_public_key from connections where id = ${id}`;
    // Whichever ran first, the replacement closes the connection: it never stays active on the old key.
    expect(["revoked", "cancelled"], `round ${i}`).toContain(c!.status);
    expect(c!.requester_public_key === null || c!.requester_public_key !== fresh).toBe(true);
  }
});
