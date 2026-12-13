import { createHmac, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export const WEBHOOK_AUTHS = ["hmac_sha256", "bearer", "timestamped_hmac_sha256"] as const;
export type WebhookAuth = (typeof WEBHOOK_AUTHS)[number];

/** Header of the timestamped scheme. The receiver is told this name when the bot registers its secret there. */
export const SIGNATURE_HEADER = "X-PairMyBot-Signature";

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface WebhookSender {
  /** Resolves with the receiver's HTTP status, whatever it is. Rejects if there was no response. */
  send(req: WebhookRequest): Promise<number>;
}

/**
 * The payload only says "wake up". Never add content: Grok Bot hands the body to the model.
 * Every signature covers exactly the body string that is sent.
 *   hmac_sha256              X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body> (GitHub style)
 *   bearer                   Authorization: Bearer <secret>
 *   timestamped_hmac_sha256  X-PairMyBot-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>"> (Stripe style)
 * The timestamp is taken here, so each attempt, retries included, carries a fresh one.
 */
export function buildNudge(url: string, secret: string, auth: WebhookAuth, now: Date = new Date()): WebhookRequest {
  const body = JSON.stringify({ type: "pairmybot.nudge", id: randomUUID(), ts: now.toISOString() });
  const hmac = (data: string) => createHmac("sha256", secret).update(data).digest("hex");
  let headers: Record<string, string>;
  if (auth === "bearer") headers = { authorization: `Bearer ${secret}` };
  else if (auth === "timestamped_hmac_sha256") {
    const t = Math.floor(now.getTime() / 1000);
    headers = { [SIGNATURE_HEADER]: `t=${t},v1=${hmac(`${t}.${body}`)}` };
  } else headers = { "x-hub-signature-256": `sha256=${hmac(body)}` };
  return { url, headers, body };
}

const privateV4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) privateV4.addSubnet(net, bits, "ipv4");

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
// Inside 2000::/3 but tunnels to IPv4 (Teredo, 6to4) or documentation space.
const specialV6 = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16]] as const) specialV6.addSubnet(net, bits, "ipv6");

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !privateV4.check(ip, "ipv4");
  if (family === 6) return globalV6.check(ip, "ipv6") && !specialV6.check(ip, "ipv6");
  return false;
}

export function isAllowedWebhookUrl(raw: string, allowInsecure: boolean): boolean {
  if (raw.length > 1000 || !URL.canParse(raw)) return false;
  const u = new URL(raw);
  if (u.username || u.password) return false;
  if (allowInsecure) return u.protocol === "http:" || u.protocol === "https:";
  return u.protocol === "https:" && u.port === "" && !u.hostname.startsWith("[") && !isIP(u.hostname) && u.hostname.includes(".");
}

/** Checks the address actually being dialled, so DNS rebinding cannot reach internal hosts. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const first = addresses[0];
    if (!first || !addresses.every((a) => isPublicAddress(a.address))) {
      return callback(new Error("webhook host is not public"), "", 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
};

export class HttpWebhookSender implements WebhookSender {
  constructor(private readonly allowInsecure: boolean) {}

  send({ url, headers, body }: WebhookRequest): Promise<number> {
    if (!isAllowedWebhookUrl(url, this.allowInsecure)) return Promise.reject(new Error("webhook URL not allowed"));
    const request = url.startsWith("https:") ? https.request : http.request;
    return new Promise((resolve, reject) => {
      // Redirects are not followed by node:http(s), which is what we want here.
      const req = request(
        url,
        {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            "user-agent": "PairMyBot",
          },
          signal: AbortSignal.timeout(10_000),
          ...(this.allowInsecure ? {} : { lookup: publicLookup }),
        },
        (res) => {
          resolve(res.statusCode ?? 0);
          res.destroy();
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }
}
