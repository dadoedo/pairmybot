import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export const R2_KEYS = { accessKeyId: "test-access-key", secretAccessKey: "test-secret-key/with+chars" };
export const BUCKET = "test-bucket";

const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const hex = (data: string) => createHash("sha256").update(data).digest("hex");

/**
 * A stand-in for R2 that trusts nothing: it verifies the SigV4 query signature from the raw request,
 * on its own and without the server's code, as well as expiry and that every signed header arrived.
 */
export async function mockR2() {
  const objects = new Map<string, Buffer>();
  const requests: { method: string; key: string; status: number; headers: http.IncomingHttpHeaders }[] = [];
  /** When fail is set, every request is answered with that status; failKeys always get a 500. */
  const state = { fail: null as number | null, failKeys: new Set<string>() };

  const verify = (req: http.IncomingMessage): boolean => {
    const [path, rawQuery = ""] = req.url!.split("?") as [string, string?];
    const pairs = rawQuery.split("&").map((p) => p.split("=") as [string, string]);
    const q = Object.fromEntries(pairs.map(([k, v]) => [k, decodeURIComponent(v)]));
    const [access, date, region, service, end] = (q["X-Amz-Credential"] ?? "").split("/");
    const t = q["X-Amz-Date"] ?? "";
    const signedAt = Date.parse(t.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (access !== R2_KEYS.accessKeyId || region !== "auto" || service !== "s3" || end !== "aws4_request" || !t.startsWith(date!)) return false;
    if (!(Date.now() < signedAt + Number(q["X-Amz-Expires"]) * 1000)) return false;
    const names = q["X-Amz-SignedHeaders"]!.split(";");
    if (!names.includes("host") || names.some((n) => req.headers[n] === undefined)) return false;
    const canonicalQuery = pairs.filter(([k]) => k !== "X-Amz-Signature").map(([k, v]) => `${k}=${v}`).sort().join("&");
    const canonical = [req.method, path, canonicalQuery, ...names.map((n) => `${n}:${String(req.headers[n]).trim()}`), "", names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
    const key = hmac(hmac(hmac(hmac(`AWS4${R2_KEYS.secretAccessKey}`, date!), "auto"), "s3"), "aws4_request");
    const expected = hmac(key, `AWS4-HMAC-SHA256\n${t}\n${date}/auto/s3/aws4_request\n${hex(canonical)}`);
    const given = Buffer.from(q["X-Amz-Signature"] ?? "", "hex");
    return given.length === 32 && timingSafeEqual(expected, given);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const key = new URL(req.url!, "http://x").pathname.slice(BUCKET.length + 2);
      const reply = (status: number, body?: Buffer, headers: http.OutgoingHttpHeaders = {}) => {
        requests.push({ method: req.method!, key, status, headers: req.headers });
        res.writeHead(status, headers).end(body);
      };
      if (state.fail) return reply(state.fail);
      if (state.failKeys.has(key)) return reply(500);
      if (!req.url!.startsWith(`/${BUCKET}/`) || !verify(req)) return reply(403);
      const object = objects.get(key);
      if (req.method === "PUT") {
        objects.set(key, Buffer.concat(chunks));
        return reply(200);
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return reply(204);
      }
      if (!object) return reply(404);
      return reply(200, req.method === "HEAD" ? undefined : object, { "content-length": object.length });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    objects, requests, state,
    env: { R2_ACCOUNT_ID: "acc", R2_BUCKET: BUCKET, R2_ACCESS_KEY_ID: R2_KEYS.accessKeyId, R2_SECRET_ACCESS_KEY: R2_KEYS.secretAccessKey, R2_ENDPOINT: endpoint },
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}
