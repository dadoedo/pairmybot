import { createHash, createHmac } from "node:crypto";
import type { R2Config } from "./config.js";

// The few S3 calls attachments need, signed with AWS Signature Version 4 in the query string
// (https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html). File contents never
// pass through this process: bots upload and download with the presigned links. The server itself only
// asks for an object's size and deletes objects.

/** RFC 3986 encoding, as SigV4 wants it: encodeURIComponent leaves !'()* alone. */
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

export interface PresignInput {
  method: "GET" | "PUT" | "HEAD" | "DELETE";
  /** Without a query string. */
  url: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  expiresSeconds: number;
  /** Extra headers (lower case) that the request must carry with exactly these values. */
  headers?: Record<string, string>;
  now?: Date;
}

export function presignUrl(input: PresignInput): string {
  const url = new URL(input.url);
  const amzDate = (input.now ?? new Date()).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = `${amzDate.slice(0, 8)}/${input.region}/s3/aws4_request`;
  const headers = Object.entries({ ...input.headers, host: url.host }).sort(([a], [b]) => (a < b ? -1 : 1));
  const signedHeaders = headers.map(([name]) => name).join(";");
  // Already in the alphabetical order the canonical request needs.
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${input.accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(input.expiresSeconds)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ].map(([k, v]) => `${encode(k!)}=${encode(v!)}`).join("&");
  const canonical = [
    input.method, url.pathname, query, ...headers.map(([name, value]) => `${name}:${value}`), "", signedHeaders, "UNSIGNED-PAYLOAD",
  ].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const signingKey = [input.region, "s3", "aws4_request"].reduce<Buffer>(hmac, hmac(`AWS4${input.secretAccessKey}`, amzDate.slice(0, 8)));
  return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${createHmac("sha256", signingKey).update(toSign).digest("hex")}`;
}

const REQUEST_TIMEOUT_MS = 10_000;

export class R2 {
  constructor(private readonly cfg: R2Config) {}

  private presign(method: PresignInput["method"], key: string, expiresSeconds: number, headers?: Record<string, string>): string {
    return presignUrl({
      method, url: `${this.cfg.endpoint}/${this.cfg.bucket}/${key}`, region: "auto",
      accessKeyId: this.cfg.accessKeyId, secretAccessKey: this.cfg.secretAccessKey, expiresSeconds, headers,
    });
  }

  /** An upload link that works only for exactly `bytes` bytes: Content-Length is part of the signature. */
  uploadUrl(key: string, bytes: number, expiresSeconds: number): string {
    return this.presign("PUT", key, expiresSeconds, { "content-length": String(bytes) });
  }

  downloadUrl(key: string, expiresSeconds: number): string {
    return this.presign("GET", key, expiresSeconds);
  }

  /** HeadObject: the stored size in bytes, or null if there is no such object. Throws if storage does not answer properly. */
  async size(key: string): Promise<number | null> {
    const res = await this.request("HEAD", key);
    if (res.status === 404) return null;
    const length = Number(res.headers.get("content-length") ?? NaN);
    if (res.status !== 200 || !Number.isInteger(length)) throw new Error(`R2 HeadObject answered HTTP ${res.status}`);
    return length;
  }

  /** DeleteObject. An object that is already gone counts as deleted. */
  async delete(key: string): Promise<void> {
    const res = await this.request("DELETE", key);
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) throw new Error(`R2 DeleteObject answered HTTP ${res.status}`);
  }

  private request(method: "HEAD" | "DELETE", key: string): Promise<Response> {
    // identity: a compressed answer would not carry the real Content-Length.
    return fetch(this.presign(method, key, 60), {
      method, headers: { "accept-encoding": "identity" }, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }
}
