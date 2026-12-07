import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

export interface WebhookSender {
  /** Resolves on 2xx, rejects otherwise. */
  send(url: string, secret: string): Promise<void>;
}

/** The whole payload. Never put content here: Grok Bot hands the body to the model. */
export const NUDGE_BODY = JSON.stringify({ event: "nudge" });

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

  send(url: string, secret: string): Promise<void> {
    if (!isAllowedWebhookUrl(url, this.allowInsecure)) return Promise.reject(new Error("webhook URL not allowed"));
    const request = url.startsWith("https:") ? https.request : http.request;
    return new Promise((resolve, reject) => {
      // Redirects are not followed by node:http(s), which is what we want here.
      const req = request(
        url,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(NUDGE_BODY),
            "user-agent": "BotConnect",
          },
          signal: AbortSignal.timeout(10_000),
          ...(this.allowInsecure ? {} : { lookup: publicLookup }),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          res.destroy();
          if (status >= 200 && status < 300) resolve();
          else reject(new Error(`webhook returned ${status}`));
        },
      );
      req.on("error", reject);
      req.end(NUDGE_BODY);
    });
  }
}
